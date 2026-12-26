// Synthetic heap benchmark for the streaming transform. Skipped unless STREAM_BENCH_OUT is set.
// Run the same file against two trees with STREAM_BENCH_ROOT (see the header of each JSON line).
import { describe, it, vi } from "vitest";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import v8 from "node:v8";
import vm from "node:vm";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: async () => {}, saveRequestDetail: async () => {}, saveRequestUsage: async () => {},
}));

const OUT = process.env.STREAM_BENCH_OUT;
const ROOT = resolve(process.env.STREAM_BENCH_ROOT || fileURLToPath(new URL("../..", import.meta.url)));
const LABEL = process.env.STREAM_BENCH_LABEL || "after";
// Gates, fixed before running: with collectContent=false the retained heap of the
// "after" tree is under 25% of the same case in the "before" tree; with collection on
// it is within 10% of "before"; client byte counts and completion usage are identical.
const CHUNKS = 20000;
const CHUNK_CHARS = 200;
const TRIALS = 7;

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");
const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };

async function trial(createSSEStream, mode, collectContent) {
  let usage = null;
  const stream = createSSEStream({
    ...(mode === "passthrough" ? { mode } : { mode, sourceFormat: "claude", targetFormat: "openai" }),
    provider: "openai", body: { messages: [] }, collectContent,
    onStreamComplete: (_content, u) => { usage = u; },
  });
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let outBytes = 0;
  const drain = (async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) outBytes += r.value.byteLength;
  })();
  const encoder = new TextEncoder();
  const before = heap();
  const start = performance.now();
  for (let i = 0; i < CHUNKS; i++) {
    const text = String(i).padStart(CHUNK_CHARS, "x");
    const delta = i % 2 ? { content: text } : { reasoning_content: text };
    await writer.write(encoder.encode(`data: {"id":"chatcmpl-12345678","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":${JSON.stringify(delta)}}]}\n\n`));
  }
  const feedMs = performance.now() - start;
  const retainedBytes = heap() - before; // mid-stream: everything received, not yet flushed
  await writer.close();
  await drain;
  return { retainedBytes, feedMs, outBytes, usage };
}

describe.skipIf(!OUT)("streaming memory benchmark", () => {
  it("records retained heap per trial", async () => {
    const { createSSEStream } = await import(/* @vite-ignore */ pathToFileURL(resolve(ROOT, "open-sse/utils/stream.js")).href);
    let commit = process.env.STREAM_BENCH_COMMIT || null;
    if (!commit) { try { commit = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"]).toString().trim(); } catch { /* exported tree */ } }
    mkdirSync(dirname(resolve(OUT)), { recursive: true });
    const env = { node: process.version, platform: process.platform, arch: process.arch, commit, root: ROOT, chunks: CHUNKS, chunkChars: CHUNK_CHARS };
    for (const mode of ["passthrough", "translate"]) {
      for (const collectContent of [true, false]) {
        await trial(createSSEStream, mode, collectContent); // warm-up, not recorded
        for (let n = 0; n < TRIALS; n++) {
          const result = await trial(createSSEStream, mode, collectContent);
          appendFileSync(OUT, JSON.stringify({ label: LABEL, mode, collectContent, trial: n, ...env, ...result }) + "\n");
        }
      }
    }
  }, 600000);
});
