// Run from tests with LONG_CONTEXT_BENCH=1 on each revision. Only synthetic data, no network.
import { it, expect } from "vitest";

const text = "lorem ipsum dolor sit amet ".repeat(80);
const image = "A".repeat(2 * 1024 * 1024);
const args = JSON.stringify({ path: text.slice(0, 200) });

function openaiBody(turns) {
  const messages = Array.from({ length: turns }, (_, i) => i % 3 === 1
    ? { role: "assistant", content: text, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "Read", arguments: args } }] }
    : i % 3 === 2 ? { role: "tool", tool_call_id: `c${i - 1}`, content: text } : { role: "user", content: text });
  messages.push({ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }] });
  return { model: "claude-sonnet-4.5", stream: true, messages };
}

it.skipIf(!process.env.LONG_CONTEXT_BENCH)("measures Kiro long conversation translation", async () => {
  const { translateRequest } = await import("open-sse/translator/index.js");
  const { FORMATS } = await import("open-sse/translator/formats.js");
  for (const turns of [600, 3000]) {
    const raw = JSON.stringify(openaiBody(turns));
    const samples = [];
    let out;
    for (let i = 0; i < 12; i++) {
      const body = JSON.parse(raw);
      const start = process.cpuUsage();
      out = translateRequest(FORMATS.OPENAI, FORMATS.KIRO, body.model, body, true,
        { connectionId: "bench", rawHeaders: { "x-session-id": `bench-${turns}` } }, "kiro");
      const { user, system } = process.cpuUsage(start);
      if (i > 2) samples.push((user + system) / 1000);
    }
    expect(out.conversationState.history.length).toBeGreaterThan(turns / 4);
    samples.sort((a, b) => a - b);
    process.stdout.write(`kiro ${turns} turns, ${(raw.length / 1e6).toFixed(1)} MB: ${samples[4].toFixed(1)} median CPU ms\n`);
  }
}, 120000);
