/**
 * Mistral quota — admin-console budgets + per-minute rate-limit probe.
 * Run: cd tests && npx vitest run unit/mistral-admin-budget.test.js
 *
 * proxyAwareFetch drives the *packaged* undici fetch — stub undici, not
 * globalThis.fetch (see mistral-local-spend-quota.test.js for the gotcha).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

function trpcEnvelope(json) {
  return JSON.stringify({
    result: { data: { json, meta: { values: {}, v: 1 } } },
  });
}

const BUDGET_JSON = {
  usage_percentage: 6.86,
  initial_budget: 150,
  currency: "USD",
  reset_at: "2026-12-01T00:00:00.000Z",
  api_budget: { usage_percentage: 0, initial_budget: 15, currency: "USD" },
  vibe_budget: { usage_percentage: 6.86, initial_budget: 150, currency: "USD" },
};

const USAGE_LIMITS_JSON = {
  limits: {
    completion: {
      monthly_limit_reached: false,
      usage_limit: null,
      no_monthly_limit: false,
      usage: 0,
      vibe_usage: 9.68,
      total_usage: 9.68,
    },
    currency: "USD",
  },
};

/**
 * URL-dispatching undici stub. `routes` maps URL substring →
 * { status, body?, headers? }; unmatched URLs get a 200 empty list.
 */
function stubUpstream(routes) {
  const fetchMock = vi.fn(async (url) => {
    const target = String(url);
    for (const [fragment, route] of Object.entries(routes)) {
      if (target.includes(fragment)) {
        return new Response(route.body ?? "{}", {
          status: route.status ?? 200,
          headers: route.headers,
        });
      }
    }
    return new Response(JSON.stringify({ object: "list", data: [] }), {
      status: 200,
    });
  });
  vi.doMock("undici", () => ({
    fetch: fetchMock,
    Agent: class {},
    ProxyAgent: class {},
  }));
  return fetchMock;
}

const PROBE_HEADERS = {
  "x-ratelimit-limit-req-minute": "2000",
  "x-ratelimit-remaining-req-minute": "1999",
  "x-ratelimit-limit-tokens-minute": "1000000",
  "x-ratelimit-remaining-tokens-minute": "999986",
};

describe("mistral admin budget + rate-limit quota", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock("undici");
  });

  it("buildMonthlyBudgetQuotas maps console telemetry to rows", async () => {
    const { buildMonthlyBudgetQuotas } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const quotas = buildMonthlyBudgetQuotas(BUDGET_JSON, USAGE_LIMITS_JSON);
    expect(quotas["API budget (monthly)"]).toEqual({
      used: 0,
      total: 15,
      remainingPercentage: 100,
      resetAt: "2026-12-01T00:00:00.000Z",
      unlimited: false,
      currency: "USD",
    });
    expect(quotas["Vibe budget (monthly)"]).toEqual({
      used: 9.68,
      total: 150,
      remainingPercentage: 93.1,
      resetAt: "2026-12-01T00:00:00.000Z",
      unlimited: false,
      currency: "USD",
    });
  });

  it("returns no rows without budget payload; unlimited row when plan has no allowance", async () => {
    const { buildMonthlyBudgetQuotas } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    expect(buildMonthlyBudgetQuotas(null, null)).toEqual({});
    const noLimit = buildMonthlyBudgetQuotas(
      {
        ...BUDGET_JSON,
        api_budget: { usage_percentage: 0, initial_budget: 0 },
      },
      { limits: { completion: { no_monthly_limit: true, usage: 3.2 }, currency: "USD" } },
    );
    expect(noLimit["API budget (monthly)"].unlimited).toBe(true);
    expect(noLimit["API budget (monthly)"].used).toBe(3.2);
  });

  it("live EDU shape: vibe-only budget, zeroed usageLimits counters — used derived from %", async () => {
    const { buildMonthlyBudgetQuotas } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const quotas = buildMonthlyBudgetQuotas(
      {
        vibe_budget: {
          usage_percentage: 23.130493866666665,
          initial_budget: 150,
          currency: "USD",
          reset_at: "2026-12-01T00:00:00Z",
        },
      },
      {
        limits: {
          completion: {
            monthly_limit_reached: false,
            no_monthly_limit: true,
            usage: 0,
            vibe_usage: 0,
            total_usage: 0,
          },
          currency: "USD",
        },
      },
    );
    expect(quotas["API budget (monthly)"]).toBeUndefined();
    expect(quotas["Vibe budget (monthly)"]).toEqual({
      used: 34.7,
      total: 150,
      remainingPercentage: 76.9,
      resetAt: "2026-12-01T00:00:00Z",
      unlimited: false,
      currency: "USD",
    });
  });

  it("end-to-end: cookie + probe produce budget, plan and minute rows; message cleared", async () => {
    const fetchMock = stubUpstream({
      "billing/subscription": { body: JSON.stringify({ plan_name: "EDU" }) },
      "local-trpc/billing.budget": { body: trpcEnvelope(BUDGET_JSON) },
      "local-trpc/billing.usageLimits": {
        body: trpcEnvelope(USAGE_LIMITS_JSON),
      },
      "chat/completions": { headers: PROBE_HEADERS },
    });
    const { getMistralUsage } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const usage = await getMistralUsage("test-key", {
      adminSessionCookie: "session=abc",
    });
    expect(usage.plan).toBe("Mistral (EDU)");
    expect(usage.message).toBeUndefined();
    expect(usage.quotas["API budget (monthly)"].total).toBe(15);
    expect(usage.quotas["Vibe budget (monthly)"].used).toBe(9.68);
    expect(usage.quotas["Requests (per minute)"]).toMatchObject({
      used: 1,
      total: 2000,
    });
    expect(usage.quotas["Tokens (per minute)"]).toMatchObject({
      used: 14,
      total: 1000000,
    });
    // cookie reached the admin surface
    const adminCall = fetchMock.mock.calls.find((c) =>
      String(c[0]).includes("admin.mistral.ai"),
    );
    expect(String(adminCall?.[1]?.headers?.Cookie || "")).toContain(
      "session=abc",
    );
  });

  it("expired console cookie: sets adminSessionExpired, keeps card alive via probe rows", async () => {
    stubUpstream({
      "local-trpc": { status: 401, body: "{}" },
      "chat/completions": { headers: PROBE_HEADERS },
    });
    const { getMistralUsage } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const usage = await getMistralUsage("test-key", {
      adminSessionCookie: "session=stale",
    });
    expect(usage.adminSessionExpired).toBe(true);
    // Probe rows keep the table alive; a set message would hide the whole
    // QuotaTable, so the handler clears it. The expired-session signal
    // rides on the payload flag instead.
    expect(usage.message).toBeUndefined();
    expect(usage.quotas["Requests (per minute)"].total).toBe(2000);
  });

  it("no cookie: no admin fetch, message retained until local-spend enrichment", async () => {
    const fetchMock = stubUpstream({
      "chat/completions": { headers: PROBE_HEADERS },
    });
    const { getMistralUsage } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const usage = await getMistralUsage("test-key", null, null, {
      connectionId: "c1",
    });
    expect(usage.adminSessionExpired).toBeUndefined();
    expect(
      fetchMock.mock.calls.some((c) =>
        String(c[0]).includes("admin.mistral.ai"),
      ),
    ).toBe(false);
    // no admin cookie, but probe rows exist -> message cleared
    expect(usage.message).toBeUndefined();
    expect(usage.quotas["Tokens (per minute)"]).toBeTruthy();
    // probe once only on repeat without force (TTL cache, same connectionId)
    await getMistralUsage("test-key", null, null, { connectionId: "c1" });
    await getMistralUsage("test-key", null, null, { connectionId: "c1" });
    expect(
      fetchMock.mock.calls.filter((c) =>
        String(c[0]).includes("chat/completions"),
      ).length,
    ).toBe(1);
  });

  it("inactive connection without cookie: skips health/plan/admin/probe upstream calls", async () => {
    const fetchMock = stubUpstream({});
    const { getMistralUsage } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const usage = await getMistralUsage("test-key", null, null, {
      isActive: false,
    });
    expect(usage.plan).toBe("Mistral");
    expect(usage.localSpend).toBe(true);
    expect(usage.message).toMatch(/disabled/i);
    expect(usage.quotas).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("inactive connection with cookie: still fetches read-only admin budgets, skips API probes", async () => {
    const fetchMock = stubUpstream({
      "local-trpc/billing.budget": { body: trpcEnvelope(BUDGET_JSON) },
      "local-trpc/billing.usageLimits": { body: trpcEnvelope(USAGE_LIMITS_JSON) },
      "chat/completions": { headers: PROBE_HEADERS },
    });
    const { getMistralUsage } = await import(
      "../../open-sse/services/usage/mistral.js"
    );
    const usage = await getMistralUsage(
      "test-key",
      { adminSessionCookie: "session=abc" },
      null,
      { isActive: false },
    );
    expect(usage.message).toBeUndefined();
    expect(usage.quotas["API budget (monthly)"].total).toBe(15);
    expect(usage.quotas["Vibe budget (monthly)"].used).toBe(9.68);
    expect(usage.quotas["Requests (per minute)"]).toBeUndefined();
    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.some((u) => u.includes("admin.mistral.ai"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("api.mistral.ai"))).toBe(false);
  });

  it("dispatcher wires connection.isActive through to the handler", async () => {
    const fetchMock = stubUpstream({});
    const { getUsageForProvider } = await import(
      "../../open-sse/services/usage.js"
    );
    // Active connection (isActive === true) still probes.
    await getUsageForProvider({
      id: "c-active",
      provider: "mistral",
      authType: "apikey",
      apiKey: "test-key",
      isActive: true,
    }, null, {});
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    // Inactive connection (isActive === false) skips all upstream calls.
    fetchMock.mockClear();
    const usage = await getUsageForProvider({
      id: "c-inactive",
      provider: "mistral",
      authType: "apikey",
      apiKey: "test-key",
      isActive: false,
    }, null, {});
    expect(usage.message).toMatch(/disabled/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
