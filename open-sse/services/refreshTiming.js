// Leaf module: refresh-lead and credential-expiry math with NO dependency on the
// token-refresh handlers (tokenRefresh/providers.js, googleAiPlanAuth.js).
// Kept separate so idle schedulers (src/sse/services/backgroundTokenRefresh.js) can
// read these values without loading the whole refresh stack at boot.
// tokenRefresh.js and oauthCredentialManager.js re-export these names, so the
// public API of those modules is unchanged.

import { REFRESH_LEAD_MS } from "../config/appConstants.js";

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function getRefreshLeadMs(provider) {
  if (REFRESH_LEAD_MS[provider]) return REFRESH_LEAD_MS[provider];
  // Legacy id after kimi-coding → kimi merge
  if (provider === "kimi-coding" && REFRESH_LEAD_MS.kimi) return REFRESH_LEAD_MS.kimi;
  return TOKEN_EXPIRY_BUFFER_MS;
}

export function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return value < 1e12 ? value * 1000 : value;
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function getCredentialExpiryMs(credentials) {
  return parseTimeMs(credentials?.expiresAt ?? credentials?.tokenExpiresAt);
}
