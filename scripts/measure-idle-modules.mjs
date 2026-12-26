#!/usr/bin/env node
// Idle module-graph memory probe for 9router.
//
// For each entry module, spawns a FRESH node child (so modules from one probe
// never leak into another), resolves the `@/` alias to `src/`, imports the entry
// and reports: modules loaded (file: URLs under the repo), heapUsed and rss after
// a forced GC. Results are written as JSON + a Markdown table to --out.
//
// Usage (from repo root):
//   node scripts/measure-idle-modules.mjs --out <dir> [--runs 3] [--label before]
//   node scripts/measure-idle-modules.mjs --child <entry>      (internal)
//
// Needs: `npm install` at repo root (node_modules present). Node >= 22.15 (module.registerHooks).
// Run it on a quiet machine; numbers are per fresh process, so compare the same
// label/runs before and after a change on the same host and Node version.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Idle-relevant entry points. Order: small to large.
export const ENTRIES = [
  "open-sse/providers/index.js",
  "open-sse/executors/index.js",
  "open-sse/translator/index.js",
  "open-sse/handlers/chatCore.js",
  "open-sse/index.js",
  "src/sse/services/backgroundTokenRefresh.js",
  "src/sse/handlers/chat.js",
];

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

// ---------- child: load one entry and report ----------
async function child(entry) {
  const { registerHooks } = await import("node:module");
  const loaded = new Set();
  // third-party package -> repo files that first pulled it in (for attribution)
  const importers = {};
  const repoHref = pathToFileURL(REPO).href;
  const resolveInner = (specifier, context, nextResolve) => {
      // Mirror jsconfig.json paths: "@/*" -> src/*, "open-sse" -> open-sse/.
      // Bundlers also accept extensionless specifiers; retry with .js / /index.js.
      const tryExt = (target) => {
        try {
          return nextResolve(target, context);
        } catch {
          for (const suffix of [".js", "/index.js"]) {
            try {
              return nextResolve(target + suffix, context);
            } catch {}
          }
          return nextResolve(target, context); // surface the original error
        }
      };
      if (specifier.startsWith("@/")) {
        return tryExt(pathToFileURL(join(REPO, "src", specifier.slice(2))).href);
      }
      if (specifier === "open-sse" || specifier.startsWith("open-sse/")) {
        const rel = specifier === "open-sse" ? "index.js" : specifier.slice("open-sse/".length);
        return tryExt(pathToFileURL(join(REPO, "open-sse", rel)).href);
      }
      // node-machine-id ships CJS whose named export webpack interops but Node's
      // cjs-module-lexer cannot see; bridge it so the probe measures the real graph.
      if (specifier === "node-machine-id") {
        const real = pathToFileURL(join(REPO, "node_modules", "node-machine-id", "dist", "index.js")).href;
        const shim = `import m from ${JSON.stringify(real)}; export const machineIdSync = m.machineIdSync; export const machineId = m.machineId; export default m;`;
        return { url: "data:text/javascript," + encodeURIComponent(shim), shortCircuit: true, format: "module" };
      }
      return nextResolve(specifier, context);
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = resolveInner(specifier, context, nextResolve);
      const pkgMatch = r.url?.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
      if (pkgMatch && context.parentURL?.startsWith(repoHref) && !context.parentURL.includes("/node_modules/")) {
        const pkg = pkgMatch[1];
        const from = context.parentURL.slice(repoHref.length);
        (importers[pkg] ??= new Set()).add(from);
      }
      return r;
    },
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) loaded.add(url);
      return nextLoad(url, context);
    },
  });

  const t0 = performance.now();
  // Silence module-level console noise so stdout stays a single JSON line.
  const realLog = console.log;
  console.log = () => {};
  console.info = () => {};
  console.warn = () => {};
  let error = null;
  try {
    await import(pathToFileURL(join(REPO, entry)).href);
  } catch (e) {
    error = String(e && e.message ? e.message : e).slice(0, 300);
  }
  const importMs = performance.now() - t0;
  console.log = realLog;

  // Let fire-and-forget module init settle, then collect.
  await new Promise((r) => setTimeout(r, 300));
  globalThis.gc?.();
  globalThis.gc?.();
  const m = process.memoryUsage();
  const repoFiles = [...loaded].filter((u) => u.startsWith(pathToFileURL(REPO).href));
  const nodeModulesFiles = repoFiles.filter((u) => u.includes("/node_modules/"));
  process.stdout.write(
    JSON.stringify({
      entry,
      error,
      importMs: Math.round(importMs),
      repoModules: repoFiles.length - nodeModulesFiles.length,
      nodeModulesModules: nodeModulesFiles.length,
      thirdPartyImporters: Object.fromEntries(Object.entries(importers).map(([k, v]) => [k, [...v].sort()])),
      nodeModulesPackages:[...new Set(nodeModulesFiles.map((u) => u.split("/node_modules/")[1].split("/").slice(0, u.split("/node_modules/")[1].startsWith("@") ? 2 : 1).join("/")))].sort(),
      heapUsedMB: +(m.heapUsed / 1048576).toFixed(2),
      rssMB: +(m.rss / 1048576).toFixed(2),
    }) + "\n",
  );
  process.exit(0);
}

// ---------- parent: run every entry N times in fresh children ----------
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function parent() {
  const out = resolve(
    argValue("--out", "idle-modules"),
  );
  const runs = Number(argValue("--runs", "3"));
  const label = argValue("--label", "run");
  const only = argValue("--entry", null);
  mkdirSync(out, { recursive: true });

  const entries = only ? [only] : ENTRIES;
  const results = [];
  for (const entry of entries) {
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const r = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--child", entry], {
        cwd: REPO,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop();
      if (!line) {
        samples.push({ entry, error: `no output (exit ${r.status}): ${(r.stderr || "").slice(0, 300)}` });
        continue;
      }
      samples.push(JSON.parse(line));
    }
    const ok = samples.filter((s) => !s.error);
    results.push({
      entry,
      runs,
      errors: samples.filter((s) => s.error).map((s) => s.error),
      medianHeapUsedMB: ok.length ? median(ok.map((s) => s.heapUsedMB)) : null,
      medianRssMB: ok.length ? median(ok.map((s) => s.rssMB)) : null,
      medianImportMs: ok.length ? median(ok.map((s) => s.importMs)) : null,
      repoModules: ok.length ? median(ok.map((s) => s.repoModules)) : null,
      nodeModulesModules: ok.length ? median(ok.map((s) => s.nodeModulesModules)) : null,
      samples,
    });
    console.error(`${label} ${entry}: heap ${results.at(-1).medianHeapUsedMB} MB, rss ${results.at(-1).medianRssMB} MB`);
  }

  const meta = {
    label,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    host: process.env.HOSTNAME || "",
    commit: (() => {
      const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO, encoding: "utf8" });
      return (r.stdout || "").trim();
    })(),
    date: new Date().toISOString(),
  };
  const jsonPath = join(out, `${label}.json`);
  writeFileSync(jsonPath, JSON.stringify({ meta, results }, null, 2) + "\n");

  const md = [
    `# Idle module memory: ${label}`,
    "",
    `node ${meta.node} · ${meta.platform} · commit ${meta.commit} · runs=${runs} (median, fresh process each)`,
    "",
    "| entry | heapUsed MB | rss MB | import ms | repo modules | node_modules modules |",
    "|---|---:|---:|---:|---:|---:|",
    ...results.map(
      (r) =>
        `| \`${r.entry}\` | ${r.medianHeapUsedMB ?? "ERR"} | ${r.medianRssMB ?? "ERR"} | ${r.medianImportMs ?? "ERR"} | ${r.repoModules ?? "ERR"} | ${r.nodeModulesModules ?? "ERR"} |`,
    ),
    "",
  ].join("\n");
  writeFileSync(join(out, `${label}.md`), md);
  console.log(md);
  console.error(`wrote ${jsonPath}`);
}

if (process.argv.includes("--child")) {
  await child(process.argv[process.argv.indexOf("--child") + 1]);
} else {
  parent();
}
