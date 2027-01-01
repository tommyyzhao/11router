/**
 * Client-only OpenAI Chat Completions / Responses extras that many
 * "OpenAI-compatible" upstreams reject with Pydantic `extra_forbidden` 422
 * (e.g. mistral-vibe-cli-*). OpenAI's own APIs accept `store`/`metadata`;
 * 9router executors that need `store=false` for Responses continuity set it
 * themselves after translation — so stripping client-supplied values here is
 * safe and does not break Codex/Grok/OpenCode store=false paths.
 *
 * Mistral is exempt from `metadata` stripping: its API accepts the field and
 * uses `metadata.call_source` to route billing between `api_budget` and
 * `vibe_budget`. The Mistral executor merges its `vibe_code` default into
 * whatever the client sends, so preserving client metadata is required for
 * API-budget routing.
 */
const STRICT_OPENAI_EXTRA_KEYS = [
  "store",
  "metadata",
];

// Providers whose upstream accepts `metadata` and relies on it for billing.
const METADATA_PRESERVING_PROVIDERS = new Set(["mistral"]);

export function stripStrictOpenAiExtras(body, provider) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const keys = provider && METADATA_PRESERVING_PROVIDERS.has(provider)
    ? STRICT_OPENAI_EXTRA_KEYS.filter((k) => k !== "metadata")
    : STRICT_OPENAI_EXTRA_KEYS;
  let out = body;
  for (const key of keys) {
    if (!(key in out)) continue;
    if (out === body) out = { ...body };
    delete out[key];
  }
  return out;
}

export { STRICT_OPENAI_EXTRA_KEYS };
