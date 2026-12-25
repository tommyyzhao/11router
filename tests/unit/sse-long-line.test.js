// A multi-MB SSE line arrives over thousands of reads. Searching the accumulated
// buffer on every read is quadratic; these count the characters actually searched.
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({ appendRequestLog: async () => {}, saveRequestUsage: async () => {} }));

const upstream = vi.hoisted(() => ({ response: null }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: async () => upstream.response }));

const { GithubExecutor } = await import("../../open-sse/executors/github.js");
const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { observeThinking } = await import("../../open-sse/services/thoughtSignatureStore.js");
const { convertResponsesStreamToJson } = await import("../../open-sse/transformer/streamToJsonConverter.js");
const { peekStreamForContent } = await import("../../open-sse/services/emptyFailover.js");
const imageCodex = (await import("../../open-sse/handlers/imageProviders/codex.js")).default;

const READ = 1024;
const big = "é€𝄞a".repeat(20000); // multi-byte chars land on read boundaries
const chat = `data: {"id":"chatcmpl-12345678","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"${big}"}}]}\r\n\r\ndata: [DONE]`;
const ev = (type, o) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
const responses = ev("response.output_item.done", { output_index: 0, item: { type: "image_generation_call", result: big } })
  + ev("response.completed", { response: { id: "resp_1", status: "completed" } });

const body = (text, size = READ) => {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(i, i += size));
    },
  });
};
const sse = (text, size) => new Response(body(text, size), { headers: { "content-type": "text/event-stream" } });

function countSearched() {
  const seen = { chars: 0 };
  for (const name of ["split", "indexOf"]) {
    const real = String.prototype[name];
    vi.spyOn(String.prototype, name).mockImplementation(function (needle, ...rest) {
      if (needle === "\n" || needle === "\n\n") seen.chars += this.length;
      return real.call(this, needle, ...rest);
    });
  }
  return seen;
}

const paths = {
  "client SSE stream": [chat, (t, n) => new Response(body(t, n).pipeThrough(createSSEStream({ mode: "passthrough", model: "m" }))).text()],
  "thinking capture": [chat, async (t, n) => {
    const events = [];
    const out = await observeThinking(sse(t, n), (e) => { events.push(e); }).text();
    return JSON.stringify([out, events]);
  }],
  "Responses to JSON": [responses, async (t, n) => JSON.stringify((await convertResponsesStreamToJson(body(t, n))).output)],
  "empty-combo peek": [chat, async (t, n) => {
    const r = await peekStreamForContent(body(t, n));
    await r.reader.cancel();
    return r.outcome;
  }],
  "github /responses": [ev("response.output_text.delta", { output_index: 0, delta: big }), async (t, n) => {
    upstream.response = sse(t, n);
    const { response } = await new GithubExecutor().executeWithResponsesEndpoint({ model: "m", body: { messages: [{ role: "user", content: "hi" }] }, stream: true, credentials: { copilotToken: "test" } });
    return (await response.text()).replace(/"(created|id)":("[^"]*"|\d+)/g, "");
  }],
  "codex image": [responses, async (t, n) => JSON.stringify(await imageCodex.parseResponse(sse(t, n), {})).replace(/"created":\d+/, "")],
};

afterEach(() => vi.restoreAllMocks());

describe("long SSE line over many reads", () => {
  for (const [name, [text, run]] of Object.entries(paths)) {
    it(`${name}: searches the line once, same output as one read`, async () => {
      const whole = await run(text, 1e9);
      const seen = countSearched();
      const split = await run(text, READ);
      vi.restoreAllMocks();
      expect(split).toBe(whole);
      expect(seen.chars).toBeLessThan(text.length * 6); // was ~ length² / (2 * READ)
    });
  }
});
