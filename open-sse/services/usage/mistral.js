/**
 * Mistral usage.
 *
 * api.mistral.ai publishes no usage/billing ledger for personal API keys
 * (probed /v1/usage*, /v1/billing, /v1/me -> 404). What a key can see:
 *   - GET /v1/billing/subscription  -> plan statement (plan_name)
 *   - per-request `x-ratelimit-*` response headers -> rolling per-minute
 *     RPM/TPM windows (surfaced via a tiny TTL-cached completion probe)
 * The monthly allowance the console dashboard shows lives on the admin
 * console (admin.mistral.ai local-trpc `billing.budget` / `billing.usageLimits`)
 * behind a browser session. When the connection stores that session cookie
 * (providerSpecificData.adminSessionCookie, captured from a signed-in
 * browser via CDP), we surface real monthly budget rows; otherwise the
 * card degrades to local spend via route-level enrichment
 * (src/lib/localSpendUsage.js).
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const MODELS_URL = "https://api.mistral.ai/v1/models";
const SUBSCRIPTION_URL = "https://api.mistral.ai/v1/billing/subscription";
const CHAT_URL = "https://api.mistral.ai/v1/chat/completions";
const ADMIN_BUDGET_URL = "https://admin.mistral.ai/api/local-trpc/billing.budget";
const ADMIN_USAGE_LIMITS_URL =
  "https://admin.mistral.ai/api/local-trpc/billing.usageLimits";

// Cheapest always-served model in the registry lineup; the probe sends
// a single-token completion and reads the rate-limit headers off it.
const RATE_LIMIT_PROBE_MODEL = "zai-glm-5-3-flash";
const RATE_LIMIT_TTL_MS = 10 * 60 * 1000;
const rateLimitCache = new Map(); // connectionId -> { at, quotas|null }

function toFiniteNumber(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function money(value) {
  const parsed = toFiniteNumber(value);
  if (parsed === null) return null;
  return Math.max(0, Math.round(parsed * 100) / 100);
}

/**
 * GET a Bearer-authed api.mistral.ai endpoint and return its JSON body.
 */
async function fetchApiJson(url, apiKey, proxyOptions) {
  const response = await proxyAwareFetch(
    url,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: "application/json",
      },
    },
    proxyOptions,
  );
  if (!response.ok) return null;
  return await response.json().catch(() => null);
}

/**
 * GET an admin.mistral.ai local-trpc procedure with the stored browser
 * session cookie. Returns the superjson-unwrapped `result.data.json`
 * payload, or null on any failure (expired cookie, redirect to sign-in,
 * Cloudflare challenge). Degrading to null keeps the card alive.
 */
async function fetchAdminTrpc(url, sessionCookie, proxyOptions) {
  if (!sessionCookie || !sessionCookie.trim()) return null;
  const response = await proxyAwareFetch(
    url,
    {
      method: "GET",
      headers: {
        Cookie: sessionCookie.trim(),
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
    },
    proxyOptions,
  );
  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  return body?.result?.data?.json ?? null;
}

/**
 * Monthly budget rows from the admin console telemetry.
 *   budget: { usage_percentage, initial_budget, currency, reset_at,
 *             api_budget{...same}, vibe_budget{...same} }
 *   usageLimits: { limits: { completion: { usage, vibe_usage, no_monthly_limit, ... }, currency } }
 */
export function buildMonthlyBudgetQuotas(budget, usageLimits) {
  const quotas = {};
  if (!budget || typeof budget !== "object") return quotas;

  const completion = usageLimits?.limits?.completion || {};
  const currency = usageLimits?.limits?.currency || budget.currency || "USD";

  // EDU plan reality (observed): api_budget may be absent, reset_at may sit
  // at the top level or per bucket, and billing.usageLimits dollar counters
  // read 0 even while usage_percentage is non-zero — so derive dollars from
  // the percentage and only fall back to the counters.
  const bucketRow = (bucket, usedFromLimits) => {
    if (!bucket || typeof bucket !== "object") return null;
    const resetAt = bucket.reset_at || budget.reset_at || null;
    const total = money(bucket.initial_budget);
    if (total === null || total <= 0) {
      // No server-side allowance — spend-only row.
      return {
        used: money(usedFromLimits) || 0,
        total: 0,
        remainingPercentage: 100,
        resetAt,
        unlimited: true,
        currency,
      };
    }
    const pct = toFiniteNumber(bucket.usage_percentage);
    const usedDollars = money(usedFromLimits);
    const used = usedDollars && usedDollars > 0
      ? usedDollars
      : (pct === null ? 0 : money((total * pct) / 100) ?? 0);
    return {
      used,
      total,
      remainingPercentage:
        pct === null || pct < 0
          ? undefined
          : Math.max(0, Math.round((100 - pct) * 10) / 10),
      resetAt,
      unlimited: false,
      currency,
    };
  };

  const apiRow = bucketRow(budget.api_budget, completion.usage);
  if (apiRow) quotas["API budget (monthly)"] = apiRow;
  const vibeRow = bucketRow(budget.vibe_budget, completion.vibe_usage);
  if (vibeRow) quotas["Vibe budget (monthly)"] = vibeRow;

  // No per-product split available — fall back to a single overall row.
  if (!apiRow && !vibeRow) {
    const overallRow = bucketRow(budget, completion.total_usage);
    if (overallRow && overallRow.total > 0) {
      quotas["Budget (monthly)"] = overallRow;
    }
  }

  return quotas;
}


/**
 * Rolling per-minute RPM/TPM rows via a single-token completion probe.
 * TTL-cached (including failures) so the 60s card refresh does not
 * generate probe traffic. `force` (manual refresh) busts the cache.
 */
async function probeMinuteRateLimits(apiKey, proxyOptions, cacheKey, force) {
  const cached = rateLimitCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < RATE_LIMIT_TTL_MS) {
    return cached.quotas;
  }

  let quotas = null;
  try {
    const response = await proxyAwareFetch(
      CHAT_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          model: RATE_LIMIT_PROBE_MODEL,
          messages: [{ role: "user", content: "1" }],
          max_tokens: 1,
          stream: false,
          // Vibe budget, like routed traffic (see executors/mistral.js).
          metadata: { call_source: "vibe_code" },
        }),
      },
      proxyOptions,
    );
    await response.text().catch(() => {});
    if (response.ok) {
      const intHeader = (name) => {
        const raw = response.headers?.get?.(name);
        const parsed = Number.parseInt(String(raw ?? ""), 10);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const reqLimit = intHeader("x-ratelimit-limit-req-minute");
      const reqRemaining = intHeader("x-ratelimit-remaining-req-minute");
      const tokLimit = intHeader("x-ratelimit-limit-tokens-minute");
      const tokRemaining = intHeader("x-ratelimit-remaining-tokens-minute");

      const minuteRow = (limit, remaining) => {
        if (limit === null || limit <= 0) return null;
        const used = Math.max(0, remaining === null ? limit : limit - remaining);
        const remainingPct =
          remaining === null ? undefined : Math.max(0, Math.round((remaining / limit) * 1000) / 10);
        return {
          used,
          total: limit,
          remainingPercentage: remainingPct,
          resetAt: null, // rolling per-minute window, no fixed reset instant
          unlimited: false,
        };
      };

      const reqRow = minuteRow(reqLimit, reqRemaining);
      const tokRow = minuteRow(tokLimit, tokRemaining);
      if (reqRow || tokRow) {
        quotas = {};
        if (reqRow) quotas["Requests (per minute)"] = reqRow;
        if (tokRow) quotas["Tokens (per minute)"] = tokRow;
      }
    }
  } catch {
    quotas = null;
  }

  rateLimitCache.set(cacheKey, { at: Date.now(), quotas });
  return quotas;
}

/**
 * @param {string|null|undefined} apiKey
 * @param {object|null} providerSpecificData - may carry adminSessionCookie
 * @param {object|null} proxyOptions
 * @param {{force?: boolean, connectionId?: string, isActive?: boolean}} [options]
 */
export async function getMistralUsage(
  apiKey = null,
  providerSpecificData = null,
  proxyOptions = null,
  options = {},
) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "Mistral API key not available. Add a key to view usage." };
  }

  const result = {
    plan: "Mistral",
    localSpend: true,
    message:
      "API key valid. Mistral publishes no per-key usage API; showing spend routed through 9Router.",
    quotas: {},
  };

  // Inactive connections never route, so skip the /v1/models health check,
  // /v1/billing/subscription, and the /v1/chat/completions RPM probe. Still
  // read the free, read-only admin.mistral.ai budget endpoints when a console
  // session cookie is stored so disabled/exhausted cards keep showing their
  // monthly allowance and reset countdown (just like Claude/Codex).
  const isInactive = options.isActive === false;
  if (isInactive) {
    result.message =
      "Connection disabled — live API probes are skipped. Local spend is shown where available; enable the connection to fetch per-minute usage.";
  } else {
    // Credential health gate — also the only 401-distinguishing call.
    try {
      const response = await proxyAwareFetch(
        MODELS_URL,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey.trim()}`,
            Accept: "application/json",
          },
        },
        proxyOptions,
      );

      if (response.status === 401 || response.status === 403) {
        return {
          plan: "Mistral",
          message: "Mistral authentication failed. Check the API key.",
        };
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        return {
          plan: "Mistral",
          message: `Mistral models API error (${response.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
        };
      }

      await response.text().catch(() => {});
    } catch (error) {
      return { message: `Mistral usage error: ${error.message}` };
    }

    // Plan statement (best-effort).
    const subscription = await fetchApiJson(
      SUBSCRIPTION_URL,
      apiKey,
      proxyOptions,
    ).catch(() => null);
    if (subscription?.plan_name) {
      result.plan = `Mistral (${subscription.plan_name})`;
    }
  }

  // Admin console monthly budget (read-only; runs for both active and disabled
  // connections whenever a stored browser session cookie is available).
  const sessionCookie =
    typeof providerSpecificData?.adminSessionCookie === "string"
      ? providerSpecificData.adminSessionCookie
      : null;
  if (sessionCookie && sessionCookie.trim()) {
    const [budget, usageLimits] = await Promise.all([
      fetchAdminTrpc(ADMIN_BUDGET_URL, sessionCookie, proxyOptions).catch(
        () => null,
      ),
      fetchAdminTrpc(ADMIN_USAGE_LIMITS_URL, sessionCookie, proxyOptions).catch(
        () => null,
      ),
    ]);
    const adminQuotas = buildMonthlyBudgetQuotas(budget, usageLimits);
    Object.assign(result.quotas, adminQuotas);
    if (!budget && !usageLimits) {
      result.adminSessionExpired = true;
      result.message =
        "Console session cookie rejected (expired?). Local spend shown; refresh admin.mistral.ai and re-capture the session to restore monthly budget rows.";
    }
  }

  // Rolling per-minute windows (TTL-cached completion probe — active only).
  if (!isInactive) {
    const rateLimitQuotas = await probeMinuteRateLimits(
      apiKey,
      proxyOptions,
      options.connectionId || "default",
      options.force === true,
    );
    if (rateLimitQuotas) Object.assign(result.quotas, rateLimitQuotas);
  }

  // A set message hides the QuotaTable rows — only keep it when the
  // card has nothing better to show.
  if (Object.keys(result.quotas).length > 0) delete result.message;

  return result;
}
