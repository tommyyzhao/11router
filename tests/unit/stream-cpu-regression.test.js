import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({ appendRequestLog: async () => {} }));
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { initState, register, translateResponse } from "../../open-sse/translator/index.js";

describe("stream hot paths", () => {
  it("normalizes every passthrough choice without dropping content", async () => {
    const input = { id: "chatcmpl-12345678", object: "chat.completion.chunk", created: 1,
      choices: [{ delta: { content: "hello", tool_calls: [] }, content_filter_results: {} },
        { delta: { content: "second", tool_calls: [] }, content_filter_results: {} }] };
    const output = await new Response(new Response(`data: ${JSON.stringify(input)}\n\n`).body
      .pipeThrough(createSSEStream({ mode: "passthrough" }))).text();
    const data = JSON.parse(output.split("\n")[0].slice(6));
    expect(data.choices).toEqual([{ delta: { content: "hello" } }, { delta: { content: "second" } }]);
  });

  it("refreshes a cached route after registration and when formats change", () => {
    const state = initState("test-source");
    register("test-target", "test-source", null, chunk => ({ value: chunk.value + 1 }));
    expect(translateResponse("test-target", "test-source", { value: 1 }, state)).toEqual([{ value: 2 }]);
    register("test-target", "test-source", null, chunk => ({ value: chunk.value + 2 }));
    expect(translateResponse("test-target", "test-source", { value: 1 }, state)).toEqual([{ value: 3 }]);
    register("other-target", "test-source", null, chunk => ({ value: chunk.value + 3 }));
    expect(translateResponse("other-target", "test-source", { value: 1 }, state)).toEqual([{ value: 4 }]);
  });
});

it("forwards identical passthrough bytes across split frames and multibyte text", async () => {
  const data = (content) => "data: " + JSON.stringify({
    id: "chatcmpl-12345678", object: "chat.completion.chunk", created: 1,
    choices: [{ index: 0, delta: { content } }],
  });
  const wire = data("a🚀") + "\n\n" + data("second") + "\r\n\r\ndata: [DONE]\n\n";
  const bytes = new TextEncoder().encode(wire);
  for (const size of [1, 17, bytes.length]) {
    const source = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
        controller.close();
      },
    });
    const result = await new Response(source.pipeThrough(createSSEStream({ mode: "passthrough" }))).text();
    expect(result).toBe(wire);
  }
});
