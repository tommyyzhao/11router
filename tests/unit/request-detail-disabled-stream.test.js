import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { saveRequestDetail, saveRequestUsage } = await import("@/lib/usageDb.js");
const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
const { registerRequestDetailGate, isRequestDetailEnabled } = await import("../../open-sse/utils/requestDetailGate.js");

const chunk = (delta, extra = {}) => `data: ${JSON.stringify({ id: "chatcmpl-12345678", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, ...extra }] })}\n\n`;
const SSE = chunk({ reasoning_content: "think" }) + chunk({ content: "hello" }) + chunk({}, { finish_reason: "stop" }) + "data: [DONE]\n\n";

async function run(options) {
  const done = [];
  const stream = createSSEStream({ provider: "openai", body: { messages: [{ role: "user", content: "hi" }] }, onStreamComplete: (...args) => done.push(args), ...options });
  const source = new Response(SSE).body;
  const text = await new Response(source.pipeThrough(stream)).text();
  return { text: text.replace(/"created":\d+/g, ""), done };
}

const MODES = [
  ["passthrough", { mode: "passthrough" }],
  ["translate", { mode: "translate", sourceFormat: "claude", targetFormat: "openai" }],
];

describe.each(MODES)("collectContent (%s)", (_name, options) => {
  it("collects text by default", async () => {
    const { done } = await run(options);
    expect(done).toHaveLength(1);
    expect(done[0][0]).toEqual({ content: "hello", thinking: "think" });
  });

  it("off: same client bytes and usage, no text", async () => {
    const on = await run(options);
    const off = await run({ ...options, collectContent: false });
    // Claude message ids are generated per stream.
    const stable = (s) => s.replace(/"id":"[^"]*"/g, "");
    expect(stable(off.text)).toBe(stable(on.text));
    expect(off.done[0][0]).toBeNull();
    expect(off.done[0][1]).toEqual(on.done[0][1]);
    expect(off.done[0][1]).toBeTruthy();
  });
});

describe("buildOnStreamComplete", () => {
  beforeEach(() => vi.clearAllMocks());
  const usage = { prompt_tokens: 3, completion_tokens: 2 };
  const ctx = { provider: "openai", model: "m", requestStartTime: Date.now(), body: { messages: [] }, stream: true };

  it("saves the detail and usage by default", () => {
    buildOnStreamComplete(ctx).onStreamComplete({ content: "a", thinking: "b" }, usage, Date.now());
    expect(saveRequestDetail).toHaveBeenCalledTimes(1);
    expect(saveRequestDetail.mock.calls[0][0].response).toMatchObject({ content: "a", thinking: "b" });
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
  });

  it("disabled: no detail, usage still saved", () => {
    buildOnStreamComplete({ ...ctx, detailEnabled: false }).onStreamComplete(null, usage, Date.now());
    expect(saveRequestDetail).not.toHaveBeenCalled();
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
  });

  it("does not record a detail for a stream that collected no text", () => {
    buildOnStreamComplete(ctx).onStreamComplete(null, usage, Date.now());
    expect(saveRequestDetail).not.toHaveBeenCalled();
  });
});

describe("request detail gate", () => {
  it("defaults to enabled, then follows the registered check", async () => {
    registerRequestDetailGate(null);
    expect(await isRequestDetailEnabled()).toBe(true);
    registerRequestDetailGate(async () => false);
    expect(await isRequestDetailEnabled()).toBe(false);
    registerRequestDetailGate(null);
  });
});
