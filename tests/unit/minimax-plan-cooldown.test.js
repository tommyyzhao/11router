// MiniMax Token Plan 402 (2067) carries no reset time: the cooldown comes from the
// quota endpoint so the connection is held until the exhausted window ends.
import { describe, it, expect, vi } from "vitest";

const remains = (generalPct, videoPct = 0) => ({
  model_remains: [
    { model_name: "general", current_interval_remaining_percent: generalPct, remains_time: 3_600_000,
      current_weekly_remaining_percent: 50, weekly_remains_time: 86_400_000 },
    { model_name: "video", current_interval_remaining_percent: videoPct, remains_time: 7_200_000,
      current_weekly_remaining_percent: 100, weekly_remains_time: 86_400_000 },
  ],
  base_resp: { status_code: 0 },
});
let body;
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async () => new Response(JSON.stringify(body), { status: 200 }),
}));
const { getMiniMaxExhaustedResetMs, isMiniMaxPlanExhausted } = await import("../../open-sse/services/usage/minimax.js");

describe("MiniMax Token Plan exhaustion cooldown", () => {
  it("recognises the 2067 402 only", () => {
    expect(isMiniMaxPlanExhausted(402, '{"error":{"message":"The Token Plan usage limit has been reached. (2067)"}}')).toBe(true);
    expect(isMiniMaxPlanExhausted(429, "(2067)")).toBe(false);
    expect(isMiniMaxPlanExhausted(402, "insufficient balance")).toBe(false);
  });

  it("returns the exhausted 5h window's reset, ignoring video", async () => {
    body = remains(0);
    const ms = await getMiniMaxExhaustedResetMs("k", "minimax");
    expect(ms - Date.now()).toBeGreaterThan(3_500_000);
    expect(ms - Date.now()).toBeLessThan(3_700_000);
  });

  it("returns null when no text bucket is exhausted (keep normal backoff)", async () => {
    body = remains(40, 0);
    expect(await getMiniMaxExhaustedResetMs("k", "minimax")).toBeNull();
  });
});
