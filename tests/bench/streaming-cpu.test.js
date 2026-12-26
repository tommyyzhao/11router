// Opt in: STREAM_CPU_BENCH_OUT=/tmp/stream-cpu.jsonl STREAM_CPU_BENCH_LABEL=before
// STREAM_CPU_BENCH_ROOT=/path/to/tree npx vitest run tests/bench/streaming-cpu.test.js
// Run the same benchmark file and dependencies against both trees on the same machine.
import { describe, it, vi } from "vitest";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

vi.mock("@/lib/usageDb.js", () => ({ appendRequestLog: async () => {} }));
const out = process.env.STREAM_CPU_BENCH_OUT;
const root = resolve(process.env.STREAM_CPU_BENCH_ROOT || fileURLToPath(new URL("../..", import.meta.url)));
const count = 10000;
const trials = 5;
const encoder = new TextEncoder();
const input = encoder.encode(`data: ${JSON.stringify({ id: "chatcmpl-12345678", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "hello" } }] })}\n\n`);

describe.skipIf(!out)("streaming CPU benchmark", () => {
  it("records per-chunk CPU and wall time", async () => {
    const { createSSEStream } = await import(/* @vite-ignore */ pathToFileURL(resolve(root, "open-sse/utils/stream.js")).href);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    for (const mode of ["passthrough", "translate"]) {
      for (let trial = -1; trial < trials; trial++) {
        const stream = createSSEStream({ mode, targetFormat: "openai", sourceFormat: "claude", collectContent: false });
        const writer = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        let bytes = 0;
        const drain = (async () => { for (;;) { const r = await reader.read(); if (r.done) break; bytes += r.value.byteLength; } })();
        const cpu = process.cpuUsage();
        const start = performance.now();
        for (let i = 0; i < count; i++) await writer.write(input);
        await writer.close();
        await drain;
        const elapsedMs = performance.now() - start;
        const used = process.cpuUsage(cpu);
        if (trial >= 0) appendFileSync(out, JSON.stringify({ label: process.env.STREAM_CPU_BENCH_LABEL || "after", root, node: process.version, mode, trial, count, bytes, elapsedMs, cpuMicros: used.user + used.system }) + "\n");
      }
    }
  }, 600000);
});
