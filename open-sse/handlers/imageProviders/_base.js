// Shared helpers for image provider adapters

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 120000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Map OpenAI size to provider-specific aspect ratio
export function sizeToAspectRatio(size) {
  if (!size || typeof size !== "string") return "1:1";
  const map = {
    "1024x1024": "1:1",
    "1024x1792": "9:16",
    "1792x1024": "16:9",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
  };
  return map[size] || "1:1";
}

// Fetch URL → base64 (for providers returning image URLs)
export async function urlToBase64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
  const buf = await res.arrayBuffer();
  return Buffer.from(buf).toString("base64");
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

// Keep the original payload for API responses, but persist only verified counters.
export function readImageUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount;
  const output = raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount;
  if (!isTokenCount(input) || !isTokenCount(output)) return null;

  const tokens = { prompt_tokens: input, completion_tokens: output };
  const total = raw.total_tokens ?? raw.totalTokenCount ?? (input + output);
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedContentTokenCount;
  const reasoning = raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? raw.thoughtsTokenCount;
  if (isTokenCount(total)) tokens.total_tokens = total;
  if (isTokenCount(cached)) tokens.cached_tokens = cached;
  if (isTokenCount(reasoning)) tokens.reasoning_tokens = reasoning;
  return { reported: raw, tokens };
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Build a structured refusal error that propagates cleanly through
 * imageGenerationCore without locking healthy provider credentials.
 */
export function createImageRefusalError(
  message,
  { code = "content_policy_violation", status = 422, refusalReason } = {}
) {
  const err = new Error(message || "Image generation refused by provider");
  err.status = status;
  err.type = "content_policy_violation";
  err.code = code;
  err.refusalReason = refusalReason || err.message;
  return err;
}

const GEMINI_REFUSAL_FINISH_REASONS = new Set([
  "SAFETY",
  "IMAGE_SAFETY",
  "PROHIBITED_CONTENT",
  "IMAGE_PROHIBITED_CONTENT",
  "RECITATION",
  "IMAGE_RECITATION",
  "BLOCKLIST",
  "SPII",
  "IMAGE_OTHER",
  "NO_IMAGE",
]);

/**
 * Extract a human-readable refusal reason and code from a Gemini / Antigravity
 * generateContent payload when no image inlineData was produced.
 */
export function extractGeminiImageRefusal(responseBody) {
  const root = responseBody?.response || responseBody || {};
  const promptFeedback = root.promptFeedback || responseBody?.promptFeedback;
  const candidates = root.candidates || responseBody?.candidates || [];
  const candidate = candidates[0] || {};
  const parts = candidate.content?.parts || [];

  const textParts = parts
    .filter((p) => typeof p?.text === "string" && p.text.trim())
    .map((p) => p.text.trim());

  const safetyRatings = [
    ...(Array.isArray(promptFeedback?.safetyRatings) ? promptFeedback.safetyRatings : []),
    ...(Array.isArray(candidate?.safetyRatings) ? candidate.safetyRatings : []),
  ];
  const flaggedCategories = safetyRatings
    .filter((r) => r?.blocked || r?.probability === "HIGH" || r?.probability === "MEDIUM")
    .map((r) => `${r.category}${r.probability ? ` (${r.probability})` : ""}`);

  if (promptFeedback?.blockReason) {
    const details = [
      promptFeedback.blockReasonMessage,
      flaggedCategories.length ? `Safety: ${flaggedCategories.join(", ")}` : null,
    ].filter(Boolean);
    return {
      code: String(promptFeedback.blockReason).toLowerCase(),
      reason: `Prompt blocked (${promptFeedback.blockReason})${details.length ? `: ${details.join(" — ")}` : ""}`,
    };
  }

  const finishReason = candidate?.finishReason;
  if (finishReason && GEMINI_REFUSAL_FINISH_REASONS.has(finishReason)) {
    const details = [
      candidate.finishMessage,
      textParts.length ? textParts.join(" ") : null,
      flaggedCategories.length ? `Safety: ${flaggedCategories.join(", ")}` : null,
    ].filter(Boolean);
    return {
      code: String(finishReason).toLowerCase(),
      reason: `Generation refused (${finishReason})${details.length ? `: ${details.join(" — ")}` : ""}`,
    };
  }

  if (textParts.length > 0) {
    return {
      code: "model_refusal",
      reason: textParts.join(" "),
    };
  }

  if (finishReason && finishReason !== "STOP") {
    return {
      code: String(finishReason).toLowerCase(),
      reason: `No image generated (finishReason: ${finishReason}${candidate.finishMessage ? ` — ${candidate.finishMessage}` : ""})`,
    };
  }

  return null;
}
