import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The launcher's runtime-dependency self-heal, with real npm against a loopback registry of stub packages.
const hooks = fileURLToPath(new URL("../../cli/hooks/", import.meta.url));
const SQLITE = Number(process.versions.node.split(".")[0]) >= 22 ? "13.0.3" : "12.6.2";
const OLD_SQLITE = SQLITE === "13.0.3" ? "12.6.2" : "13.0.3";
// Header the launcher accepts as a native binary; arm64 Mach-O also stops the tray binary download.
const MAGIC = Buffer.from(process.platform === "linux" ? "7f454c4602010100" : "cffaedfe0c000001", "hex");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "9router-runtime-deps-"));
const packages = {};
let server, registry, hits = 0, down = false, installs = 0;

function publish(name, version, main, files) {
  const src = path.join(root, "src", `${name}-${version}`);
  const all = { "package.json": JSON.stringify({ name, version, main }), [main]: "", ...files };
  for (const [file, body] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(src, "package", file)), { recursive: true });
    fs.writeFileSync(path.join(src, "package", file), body);
  }
  execFileSync("tar", ["-czf", `${src}.tgz`, "-C", src, "package"]);
  const tgz = fs.readFileSync(`${src}.tgz`);
  (packages[name] ??= {})[version] = { main, tgz, integrity: `sha512-${crypto.createHash("sha512").update(tgz).digest("base64")}` };
}

beforeAll(async () => {
  for (const version of [SQLITE, OLD_SQLITE]) {
    publish("better-sqlite3", version, "lib/index.js", { [`prebuilds/${process.platform}-${process.arch}.node`]: MAGIC });
  }
  for (const version of ["2.1.4", "2.1.3"]) {
    publish("systray2", version, "index.js", { "traybin/tray_darwin_release": MAGIC, "traybin/tray_linux_release": MAGIC });
  }
  publish("sql.js", "1.14.1", "index.js", { "dist/sql-wasm.wasm": "wasm" });
  server = http.createServer((req, res) => {
    hits++;
    if (down) { res.statusCode = 404; return res.end("{}"); }
    const [name, , file] = req.url.split("?")[0].slice(1).split("/");
    const versions = packages[name];
    if (!versions) { res.statusCode = 404; return res.end("{}"); }
    if (file) return res.end(versions[file.slice(name.length + 1, -4)].tgz);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      name,
      "dist-tags": { latest: Object.keys(versions)[0] },
      versions: Object.fromEntries(Object.entries(versions).map(([version, { main, integrity }]) => [
        version, { name, version, main, dist: { integrity, tarball: `${registry}${name}/-/${name}-${version}.tgz` } },
      ])),
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  registry = `http://127.0.0.1:${server.address().port}/`;
});

afterAll(() => {
  server?.closeAllConnections();
  server?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function install() {
  const dir = path.join(root, `install-${++installs}`);
  const runtime = path.join(dir, "data", "runtime");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  Object.assign(env, {
    HOME: path.join(dir, "home"),
    USERPROFILE: path.join(dir, "home"),
    DATA_DIR: path.join(dir, "data"),
    npm_config_registry: registry,
    npm_config_cache: path.join(dir, "cache"),
    npm_config_userconfig: path.join(dir, "npmrc"),
    npm_config_globalconfig: path.join(dir, "global-npmrc"),
    npm_config_update_notifier: "false",
    npm_config_fetch_retries: "0",
  });
  const file = (...parts) => path.join(runtime, "node_modules", ...parts);
  return {
    env,
    runtime,
    file,
    version: (name) => JSON.parse(fs.readFileSync(file(name, "package.json"), "utf8")).version,
    // What cli.js runs before starting the server. Returns the number of registry requests.
    async launch(platform) {
      hits = 0;
      await promisify(execFile)(process.execPath, ["-e", `
        const [hooks, platform] = process.argv.slice(1);
        if (platform) Object.defineProperty(process, "platform", { value: platform });
        else require(hooks + "sqliteRuntime").ensureSqliteRuntime({ silent: true });
        require(hooks + "trayRuntime").ensureTrayRuntime({ silent: true });
      `, hooks, platform || ""], { env, timeout: 90000 });
      return hits;
    },
    npm(...args) {
      fs.mkdirSync(runtime, { recursive: true });
      if (!fs.existsSync(path.join(runtime, "package.json"))) {
        fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "9router-runtime", private: true }));
      }
      return promisify(execFile)("npm", ["install", ...args, "--global=false", "--no-audit", "--no-fund"], { cwd: runtime, env, timeout: 90000 });
    },
  };
}

describe.skipIf(process.platform === "win32")("CLI runtime dependencies", { timeout: 180000 }, () => {
  it("installs once, then launches without touching the registry", async () => {
    const app = install();
    expect(await app.launch()).toBeGreaterThan(0);
    expect(await app.launch()).toBe(0);
    expect(app.version("better-sqlite3")).toBe(SQLITE);
    expect(app.version("systray2")).toBe("2.1.4");
  });

  it.each([`better-sqlite3@${SQLITE}`, "systray2@2.1.4"])("converges from an unsaved %s in one launch", async (spec) => {
    const app = install();
    await app.npm(spec, "--no-save");
    await app.launch();
    expect(await app.launch()).toBe(0);
    expect(app.version("better-sqlite3")).toBe(SQLITE);
    expect(app.version("systray2")).toBe("2.1.4");
  });

  it("upgrades to the pinned versions, keeping the old copies while the registry fails", async () => {
    const app = install();
    await app.npm(`better-sqlite3@${OLD_SQLITE}`, "systray2@2.1.3", "sql.js@1.14.1");
    down = true;
    try { await app.launch(); } finally { down = false; }
    expect(app.version("better-sqlite3")).toBe(OLD_SQLITE);
    expect(app.version("systray2")).toBe("2.1.3");
    await app.launch();
    expect(app.version("better-sqlite3")).toBe(SQLITE);
    expect(app.version("systray2")).toBe("2.1.4");
    expect(await app.launch()).toBe(0);
  });

  it.each([
    ["sqlite binary", "better-sqlite3", "prebuilds", `${process.platform}-${process.arch}.node`],
    ["sqlite entry file", "better-sqlite3", "lib", "index.js"],
    ["tray binary", "systray2", "traybin", `tray_${process.platform}_release`],
    ["tray entry file", "systray2", "index.js"],
    ["tray package.json", "systray2", "package.json"],
  ])("repairs a truncated or missing %s", async (_, ...parts) => {
    const app = install();
    await app.launch();
    const target = app.file(...parts);
    const good = fs.readFileSync(target);
    if (parts[1] === "lib" || parts[1] === "index.js") fs.rmSync(target);
    else fs.writeFileSync(target, "");
    await app.launch();
    expect(fs.readFileSync(target).equals(good)).toBe(true);
    expect(await app.launch()).toBe(0);
  });

  it("never wants a tray package on Windows, and checks the Linux binary on Linux", async () => {
    const app = install();
    expect(await app.launch("win32")).toBe(0);
    expect(fs.existsSync(app.file("systray2"))).toBe(false);
    await app.launch("linux");
    expect(app.version("systray2")).toBe("2.1.4");
    expect(await app.launch("linux")).toBe(0);
  });

  // --version exits during argument parsing, before any server or port handling.
  it("does not install anything for --version", async () => {
    const app = install();
    hits = 0;
    await promisify(execFile)(process.execPath, [path.join(hooks, "..", "cli.js"), "--version"], { env: app.env, timeout: 90000 });
    expect(hits).toBe(0);
    expect(fs.existsSync(app.runtime)).toBe(false);
  });
});
