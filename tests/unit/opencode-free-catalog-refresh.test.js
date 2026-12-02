import { describe, expect, it } from "vitest";
import free from "../../open-sse/providers/registry/opencode.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelTargetFormat } from "../../open-sse/config/providerModels.js";

// Snapshot of GET https://opencode.ai/inference/v1/models filtered to
// free / big-pickle models, updated 2026-12-01. This list is the source of
// truth for /v1/models and the dashboard picker (modelsFetcher only feeds the
// "add suggested model" list), so a stale id is a phantom model.
const LIVE_FREE_IDS = [
  "big-pickle",
  "mimo-v2.6-flash-free",
  "deepseek-v4.1-flash-free",
  "iceman-free",
  "flint-40b-free",
  "nemotron-3.5-super-vl-free",
  "nemotron-3.5-lightning-free",
  "hy4-flash-free",
  "seaglass-alpha-free",
  "jev-1.13-free",
];

// Retired upstream: calling them returns 400 "Model is unavailable" or 410 ModelDeprecated.
const RETIRED = [
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
  "union-alpha",
  "longcat-2.5-preview-free",
  "space-bunny-free",
  "longcat-2.5-free",
  "beam-free",
  "tidepool-alpha-free",
];

describe("OpenCode Free curated catalog (2026-11-20 refresh)", () => {
  it("advertises exactly the live free ids and no retired ones", () => {
    const ids = free.models.map((m) => m.id);
    expect(ids).toEqual(LIVE_FREE_IDS);
    for (const id of RETIRED) expect(ids).not.toContain(id);
    expect(free.noAuth).toBe(true);
  });

  it("reports real reasoning/limits for every curated chat model", () => {
    for (const id of LIVE_FREE_IDS.filter((m) => m !== "jev-1.13-free")) {
      const caps = getCapabilitiesForModel("opencode", id);
      expect(caps.reasoning, `${id} reasoning`).toBe(true);
      expect(caps.contextWindow, `${id} contextWindow`).toBeGreaterThanOrEqual(200000);
      expect(caps.maxOutput, `${id} maxOutput`).toBeGreaterThan(0);
      expect(getModelTargetFormat("opencode", id)).toBeNull();
    }
  });

  it("keeps Jev on its native systemone endpoint", () => {
    expect(free.models.find((m) => m.id === "jev-1.13-free")?.kind).toBe("systemone");
    expect(free.serviceKinds).toContain("systemone");
  });
});
