import { describe, it, expect } from "vitest";
import { prepareClaudeRequest, shouldUseMidConversationSystem } from "../../open-sse/translator/formats/claude.js";

describe("Claude 5.6", () => {
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
    it(`${model}: rewrites thinking off and forced tool use, keeps system turns`, () => {
      const body = prepareClaudeRequest({
        model,
        thinking: { type: "disabled" },
        tool_choice: { type: "any" },
        messages: [{ role: "user", content: "hi" }],
      }, "claude");
      expect(body.thinking).toEqual({ type: "adaptive" });
      expect(body.output_config).toEqual({ effort: "low" });
      expect(body.tool_choice).toEqual({ type: "auto" });
      expect(shouldUseMidConversationSystem({
        system: "s", tools: [{}], messages: [{ role: "user" }, { role: "system" }],
      }, model)).toBe(true);
    });
  }
});
