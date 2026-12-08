// Mistral bills a completion to the plan's Vibe budget only when the body
// carries metadata.call_source="vibe_code" (what Vibe CLI 3.1 sends). Probed
// 2026-12-07: without it an exhausted API budget answers 402
// billing_api_budget_exhausted; with it, 200 on every lineup model.
import { describe, it, expect } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("mistral requests bill the Vibe budget", () => {
  it("replaces client metadata with call_source=vibe_code", () => {
    const body = { model: "mistral-large-4", messages: [], metadata: { user: "x" } };
    const out = new DefaultExecutor("mistral").transformRequest("mistral-large-4", body, true, { apiKey: "k" });
    expect(out.metadata).toEqual({ call_source: "vibe_code" });
    expect(body.metadata).toEqual({ user: "x" });
  });

  it("leaves other providers' bodies without metadata", () => {
    const out = new DefaultExecutor("cerebras").transformRequest("m", { model: "m", messages: [] }, true, { apiKey: "k" });
    expect(out.metadata).toBeUndefined();
  });
});
