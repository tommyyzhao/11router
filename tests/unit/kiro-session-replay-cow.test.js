import { beforeEach, describe, expect, it } from "vitest";
import { applyKiroSessionReplay, clearKiroSessionReplayStore } from "../../open-sse/utils/kiroSessionReplay.js";

const user = (content, extra) => ({ userInputMessage: { content, ...extra } });
const assistant = (content) => ({ assistantResponseMessage: { content } });
const base = { conversationId: "c", connectionId: "k", modelId: "m", systemPrompt: "s", contentPrefix: "PRE", currentContentPrefix: "NOW" };

function freeze(value) {
  if (value && typeof value === "object") Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

describe("applyKiroSessionReplay copy-on-write", () => {
  beforeEach(() => clearKiroSessionReplayStore());

  it("never mutates its input, on the first and on replayed turns", () => {
    const history = freeze([user("first"), assistant("a"), user("second")]);
    const currentMessage = freeze(user("third"));

    const first = applyKiroSessionReplay({ ...base, history, currentMessage });
    expect(first.history).toEqual([user("PRE\n\nfirst", { modelId: "m" }), assistant("a"), user("second", { modelId: "m" })]);
    expect(first.currentMessage).toEqual(user("NOW\n\nthird", { modelId: "m" }));

    const second = applyKiroSessionReplay({ ...base, history, currentMessage });
    expect(second.replayed).toBe(true);
    expect(second.history).toEqual(first.history);
    expect(second.currentMessage).toEqual(first.currentMessage);
  });

  it.each([
    ["history starts with a tool result", [user("r", { userInputMessageContext: { toolResults: [{}] } })]],
    ["history starts with an assistant turn", [assistant("a"), user("u")]],
    ["history is empty", []],
  ])("never mutates its input when %s", (_name, history) => {
    freeze(history);
    const currentMessage = freeze(user("now"));
    expect(() => applyKiroSessionReplay({ ...base, history, currentMessage })).not.toThrow();
    expect(() => applyKiroSessionReplay({ ...base, history, currentMessage })).not.toThrow();
  });

  it("keeps the stored first message isolated from edits to returned messages", () => {
    const images = [{ source: { bytes: "AAAA" } }];
    const input = { ...base, history: [user("first", { images })], currentMessage: user("next") };
    const first = applyKiroSessionReplay(input);
    first.history[0].userInputMessage.content = "changed";
    images[0].source.bytes = "BBBB";

    const second = applyKiroSessionReplay({ ...base, history: [user("first")], currentMessage: user("later") });
    expect(second.history[0].userInputMessage.content).toBe("PRE\n\nfirst");
    expect(second.history[0].userInputMessage.images[0].source.bytes).toBe("AAAA");
    second.history[0].userInputMessage.images[0].source.bytes = "CCCC";

    const third = applyKiroSessionReplay({ ...base, history: [user("first")], currentMessage: user("again") });
    expect(third.history[0].userInputMessage.images[0].source.bytes).toBe("AAAA");
  });
});
