/**
 * Google AI Ultra (gaip) quota card: parses account-level getUsagePerUserQuota
 * responses (remainingPercentage, resetTime, modelUsages) and falls back to
 * local spend rows when Google answers `{}`.
 * Run: cd tests && npx vitest run unit/google-ai-plan-usage-card.test.js
 */
import { describe, it, expect, vi, afterEach } from "vitest";

describe("google-ai-plan usage card", () => {
  afterEach(() => vi.doUnmock("../../src/lib/db/repos/usageRepo.js"));

  it("parses account-level monthly allowance and model usage shares", async () => {
    const { parseGoogleAiPlanQuota } = await import("../../open-sse/services/usage/google-ai-plan.js");
    const parsed = parseGoogleAiPlanQuota({
      remainingPercentage: 88.3,
      resetTime: "2027-01-01T08:00:00Z",
      modelUsages: [
        { modelId: "gemini-3.5-flash-lite" },
        { modelId: "gemini-4-carbon", usedPercentage: 7.4 },
        { modelId: "gemini-4-hydrogen", usedPercentage: 14.3 },
        { modelId: "gemini-4-neon", usedPercentage: 74 },
        { modelId: "gemini-helium", usedPercentage: 4.3 },
      ],
    });

    expect(parsed.message).toBeUndefined();
    expect(parsed.quotas.monthly).toMatchObject({
      name: "Monthly allowance",
      used: 11.7,
      total: 100,
      remaining: 88.3,
      remainingPercentage: 88.3,
      resetAt: "2027-01-01T08:00:00.000Z",
      unlimited: false,
      unit: "%",
    });
    expect(parsed.modelUsages).toEqual([
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon", usedPercentage: 74 },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", usedPercentage: 14.3 },
      { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", usedPercentage: 7.4 },
      { modelId: "gemini-helium", name: "Gemini Helium", usedPercentage: 4.3 },
      { modelId: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", usedPercentage: 0 },
    ]);
  });

  it("treats resetTime without remainingPercentage as exhausted and {} as unavailable", async () => {
    const { parseGoogleAiPlanQuota } = await import("../../open-sse/services/usage/google-ai-plan.js");
    const exhausted = parseGoogleAiPlanQuota({ resetTime: "2027-01-01T08:00:00Z" });
    expect(exhausted.quotas.monthly).toMatchObject({
      used: 100,
      remaining: 0,
      remainingPercentage: 0,
      resetAt: "2027-01-01T08:00:00.000Z",
    });
    const empty = parseGoogleAiPlanQuota({});
    expect(empty.quotas).toBeUndefined();
    expect(empty.message).toBe("Google AI Ultra returned no quota data.");
  });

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

    enriched.quotas.monthly = { name: "Monthly allowance", used: 11.7, total: 100, remainingPercentage: 88.3, unlimited: false, unit: "%" };
    const { parseQuotaData, googlePlanSummary } = await import(
      "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js"
    );
    const rows = parseQuotaData("google-ai-plan", enriched);
    expect(rows.find((r) => r.name === "Requests (30d)")).toMatchObject({ unlimited: true, localUsage: true });
    expect(enriched.monthlyLimitReportedAt).toBe("2026-12-17T14:51:25Z");
    expect(googlePlanSummary(rows, enriched.monthlyLimitReportedAt)).toMatch(/limit reached.*88\.3% remaining.*Reset date unavailable/);
    expect(googlePlanSummary([{ resetAt: "2001-01-01T00:00:00Z" }])).toContain("Reset date unavailable");
    const resetAt = new Date(Date.now() + 86400000).toISOString();
    expect(googlePlanSummary([{ resetAt }, { resetAt }])).toContain("Resets ");
    const burst = await enrichUsageWithLocalSpend({}, {
      id: "c1", provider: "google-ai-plan", lastError: "429 rate limited", lastErrorAt: "2026-12-17T14:51:25Z",
    });
    expect(burst.monthlyLimitReportedAt).toBeUndefined();
    expect(rows.find((r) => r.name === "Monthly allowance")).toMatchObject({ used: 11.7, total: 100, remainingPercentage: 88.3, unit: "%" });
  });
});
