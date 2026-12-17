/**
 * Google AI Ultra (gaip) quota card: getUsagePerUserQuota answers `{}` for some
 * accounts, so local spend rows fill the card (and replace the empty message).
 * Run: cd tests && npx vitest run unit/google-ai-plan-usage-card.test.js
 */
import { describe, it, expect, vi, afterEach } from "vitest";

describe("google-ai-plan usage card", () => {
  afterEach(() => vi.doUnmock("../../src/lib/db/repos/usageRepo.js"));

  it("enriches an empty upstream read with local spend and parses both row kinds", async () => {
    vi.resetModules();
    vi.doMock("../../src/lib/db/repos/usageRepo.js", () => ({
      getLocalSpendForConnection: async () => ({
        d7: { requests: 2, promptTokens: 20, completionTokens: 4, cost: 0 },
        d30: { requests: 9, promptTokens: 90, completionTokens: 12, cost: 0 },
      }),
    }));
    const { enrichUsageWithLocalSpend } = await import("../../src/lib/localSpendUsage.js");
    const enriched = await enrichUsageWithLocalSpend(
      { plan: "Google AI Ultra", message: "Google AI Ultra returned no quota data." },
      {
        id: "c1", provider: "google-ai-plan",
        lastError: "[429]: You've reached your monthly Google AI Ultra plan allowance in third-party apps.",
        lastErrorAt: "2026-12-17T14:51:25Z",
      },
    );
    expect(enriched.message).toBeUndefined();
    expect(enriched.quotas["Requests (30d)"]).toMatchObject({ used: 9, unlimited: true });

    enriched.quotas["gemini-4-neon"] = { name: "Gemini 4 Neon", used: 40, total: 100, remainingPercentage: 60, unlimited: false };
    const { parseQuotaData, googlePlanSummary } = await import(
      "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js"
    );
    const rows = parseQuotaData("google-ai-plan", enriched);
    expect(rows.find((r) => r.name === "Requests (30d)")).toMatchObject({ unlimited: true, localUsage: true });
    expect(enriched.monthlyLimitReportedAt).toBe("2026-12-17T14:51:25Z");
    expect(googlePlanSummary(rows, enriched.monthlyLimitReportedAt)).toMatch(/limit reached.*Reset date unavailable/);
    expect(googlePlanSummary([{ resetAt: "2001-01-01T00:00:00Z" }])).toContain("Reset date unavailable");
    const resetAt = new Date(Date.now() + 86400000).toISOString();
    expect(googlePlanSummary([{ resetAt }, { resetAt }])).toContain("Resets ");
    const burst = await enrichUsageWithLocalSpend({}, {
      id: "c1", provider: "google-ai-plan", lastError: "429 rate limited", lastErrorAt: "2026-12-17T14:51:25Z",
    });
    expect(burst.monthlyLimitReportedAt).toBeUndefined();
    expect(rows.find((r) => r.name === "Gemini 4 Neon")).toMatchObject({ used: 40, total: 100, remainingPercentage: 60 });
  });
});
