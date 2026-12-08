import { describe, expect, it } from "vitest";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

// Mistral serves deepseek-v4-1-flash-1017 behind plain reasoning_effort
// (none|low|high|xhigh|max); a DeepSeek-style thinking:{type} field 422s.
const MODEL = "deepseek-v4-1-flash-1017";

const wire = (reasoning_effort, model = MODEL, provider = "mistral") => {
  const body = { model, messages: [], reasoning_effort };
  applyThinking(FORMATS.OPENAI, model, body, provider);
  return body;
};

describe("mistral/deepseek-v4-1-flash-1017 thinking wire", () => {
  it("advertises the levels Mistral accepts", () => {
    expect(getThinkingLevels("mistral", MODEL)).toEqual(["none", "low", "high", "xhigh", "max"]);
  });

  it("sends reasoning_effort only, never thinking", () => {
    for (const level of ["none", "low", "high", "xhigh", "max"]) {
      const body = wire(level);
      expect(body.thinking).toBeUndefined();
      expect(body.reasoning_effort).toBe(level);
    }
  });

  it("lifts unserved levels to the next served one", () => {
    expect(wire("minimal").reasoning_effort).toBe("low");
    expect(wire("medium").reasoning_effort).toBe("high");
  });

  it("clamps the other Mistral models to their served sets", () => {
    expect(wire("max", "mistral-large-4").reasoning_effort).toBe("high");
    expect(wire("medium", "zai-glm-5-3-flash").reasoning_effort).toBe("high");
  });
});
