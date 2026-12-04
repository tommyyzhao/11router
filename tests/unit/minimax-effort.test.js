// MiniMax first-party M3.1 Flash: the requested level must reach the wire
// (reasoning_effort on the OpenAI endpoint). Before 2026-12-04 the adaptive
// `thinking` switch replaced it, so "(low)" ran at the model default.
import { describe, it, expect } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";

const apply = (target, model, body, provider) => {
  const b = JSON.parse(JSON.stringify(body));
  applyThinking(target, model, b, provider);
  return b;
};

describe("minimax M3.1 Flash reasoning level", () => {
  it("suffix level reaches the OpenAI wire as reasoning_effort", () => {
    for (const p of ["minimax", "minimax-cn"]) {
      const out = apply("openai", "MiniMax-M3.1-Flash(low)", { messages: [] }, p);
      expect(out.reasoning_effort).toBe("low");
      expect(out.thinking).toBeUndefined();
    }
  });
  it("body reasoning_effort is kept, max is not clamped", () => {
    expect(apply("openai", "MiniMax-M3.1-Flash", { reasoning_effort: "max" }, "minimax").reasoning_effort).toBe("max");
  });
  it("offers low..max and no off switch", () => {
    expect(getThinkingLevels("minimax", "MiniMax-M3.1-Flash")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
  it("Claude endpoint keeps the adaptive switch", () => {
    expect(apply("claude", "MiniMax-M3.1-Flash(low)", { messages: [] }, "minimax").thinking).toEqual({ type: "adaptive" });
  });
});
