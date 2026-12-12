// MiniMax first-party M3.1 Flash: the requested level must reach the wire
// (reasoning_effort on the OpenAI endpoint). Before 2026-12-04 the adaptive
// `thinking` switch replaced it, so "(low)" ran at the model default.
import { describe, it, expect } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import minimax from "../../open-sse/providers/registry/minimax.js";
import minimaxCn from "../../open-sse/providers/registry/minimax-cn.js";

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
  it("Claude endpoint does not leak reasoning_effort", () => {
    const out = apply("claude", "MiniMax-M3.1-Flash(low)", { messages: [] }, "minimax");
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.thinking).toBeUndefined();
  });
});

// M4 (probed 2026-12-07): effort minimal..max; none / thinking disabled 400;
// max_tokens > 262144 400.
describe("minimax M4", () => {
  it("is listed on both regions", () => {
    for (const p of [minimax, minimaxCn]) expect(p.models.some((m) => m.id === "MiniMax-M4")).toBe(true);
  });
  it("offers minimal..max and never sends an off switch", () => {
    for (const p of ["minimax", "minimax-cn"]) {
      expect(getThinkingLevels(p, "MiniMax-M4")).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
      const off = apply("openai", "MiniMax-M4", { reasoning_effort: "none" }, p);
      expect(off.reasoning_effort).not.toBe("none");
      expect(off.thinking).toBeUndefined();
      const claudeOff = apply("claude", "MiniMax-M4", { thinking: { type: "disabled" } }, p);
      expect(claudeOff.thinking).toBeUndefined();
      expect(claudeOff.output_config?.effort).toBe("low");
    }
  });
  it("passes max through and clamps max_tokens to 262144", () => {
    expect(apply("openai", "MiniMax-M4", { reasoning_effort: "max" }, "minimax").reasoning_effort).toBe("max");
    const body = { max_tokens: 500000 };
    stripUnsupportedParams("minimax", "MiniMax-M4", body);
    expect(body.max_tokens).toBe(262144);
  });
});
