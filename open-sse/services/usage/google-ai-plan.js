/**
 * Google AI Ultra plan usage — one monthly allowance shared across all plan
 * models and eligible third-party coding agents.
 *
 *   GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
 *   Auth: Bearer <accessToken> (per-user quota scope)
 *
 * Response:
 *   { remainingPercentage?, resetTime?, modelUsages?: [{ modelId, usedPercentage? }] }
 *
 * Proto3 JSON omits zero values:
 * - An empty `{}` means quota data is unavailable.
 * - `resetTime` without `remainingPercentage` means 0% remaining.
 * - Omitted `modelUsages[].usedPercentage` means 0% share of consumed quota.
 * Note: `modelUsages[].usedPercentage` is each model's share of already-used
 * quota (summing to ~100%), not an independent per-model limit.
 */

import { getModelsByProviderId } from "../../config/providerModels.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "../../providers/registry/google-ai-plan.js";
import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const PROVIDER = "google-ai-plan";
const PLAN = "Google AI Ultra";
const REQUEST_TIMEOUT_MS = 10000;
const TOTAL = 100;

function roundPercent(value) {
  return Math.round(Math.max(0, Math.min(TOTAL, toFiniteNumber(value, 0))) * 10) / 10;
}

function formatModelName(modelId, knownNames) {
  if (knownNames.has(modelId)) return knownNames.get(modelId);
  return String(modelId)
    .split("-")
    .filter(Boolean)
    .map((part) => (part === "flash" ? "Flash" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

function parseModelUsages(rawUsages, knownNames) {
  if (!Array.isArray(rawUsages)) return [];
  return rawUsages
    .filter((entry) => entry && typeof entry === "object" && typeof entry.modelId === "string" && entry.modelId.trim())
    .map((entry) => {
      const modelId = entry.modelId.trim();
      return {
        modelId,
        name: formatModelName(modelId, knownNames),
        usedPercentage: roundPercent(entry.usedPercentage),
      };
    })
    .sort((a, b) => b.usedPercentage - a.usedPercentage || a.name.localeCompare(b.name));
}

export function parseGoogleAiPlanQuota(body, knownModels = getModelsByProviderId(PROVIDER)) {
  if (!body || typeof body !== "object") {
    return { plan: PLAN, message: "Google AI Ultra returned no quota data." };
  }

  const hasRemaining =
    typeof body.remainingPercentage === "number" ||
    (typeof body.remainingPercentage === "string" && body.remainingPercentage.trim() !== "");
  const resetAt = parseResetTime(body.resetTime);
  const knownNames = new Map(knownModels.map((model) => [model.id, model.name]));
  const modelUsages = parseModelUsages(body.modelUsages, knownNames);

  const quotas = {};
  if (hasRemaining || resetAt) {
    // Proto3 omits remainingPercentage when 0%.
    const remaining = hasRemaining ? roundPercent(body.remainingPercentage) : 0;
    quotas.monthly = {
      name: "Monthly allowance",
      used: roundPercent(TOTAL - remaining),
      total: TOTAL,
      remaining,
      remainingPercentage: remaining,
      resetAt,
      unlimited: false,
      unit: "%",
    };
  }

  const hasQuotas = Object.keys(quotas).length > 0;
  if (!hasQuotas && modelUsages.length === 0) {
    return { plan: PLAN, message: "Google AI Ultra returned no quota data." };
  }

  return {
    plan: PLAN,
    ...(hasQuotas ? { quotas } : {}),
    ...(modelUsages.length > 0 ? { modelUsages } : {}),
  };
}

export async function getGoogleAiPlanUsage(accessToken, proxyOptions = null) {
  if (!accessToken) {
    return { plan: PLAN, message: "Google AI Ultra access token not available." };
  }

  const quotaUrl = U(PROVIDER).quotaUrl;
  if (!quotaUrl) {
    return { plan: PLAN, message: "Google AI Ultra quota endpoint is not configured." };
  }

  let response;
  try {
    response = await fetchWithTimeout(
      quotaUrl,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": GOOGLE_AI_PLAN_USER_AGENT,
        },
      },
      REQUEST_TIMEOUT_MS,
      proxyOptions,
    );
  } catch {
    return { plan: PLAN, message: "Google AI Ultra quota request failed." };
  }

  if (response.status === 401) {
    return { plan: PLAN, message: "Google AI Ultra authentication failed. Reconnect the account." };
  }
  if (response.status === 403) {
    return { plan: PLAN, message: "This Google account doesn't have an eligible Google AI Ultra plan." };
  }
  if (!response.ok) {
    return { plan: PLAN, message: `Google AI Ultra quota error (${response.status}).` };
  }

  const body = await response.json().catch(() => null);
  return parseGoogleAiPlanQuota(body);
}
