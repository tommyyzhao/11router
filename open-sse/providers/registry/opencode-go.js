import { OPENCODE_CONSOLE_OAUTH } from "../shared.js";
import { isDeepSeekModel } from "../models/helpers.js";

export default {
  id: "opencode-go",
  priority: 210,
  alias: "opencode-go",
  aliases: ["ocg"],
  uiAlias: "ocg",
  display: {
    name: "OpenCode Go",
    icon: "terminal",
    color: "#E87040",
    textIcon: "OC",
    website: "https://opencode.ai/auth",
    notice: {
      text: "OpenCode Go: $10/month; Go Plus: $40/month. Sign in with your OpenCode Console account or paste an API key. Gemini Contributor prompts/completions may train Google models (not ZDR).",
      apiKeyUrl: "https://opencode.ai/auth",
    },
  },
  category: "apikey",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  oauth: OPENCODE_CONSOLE_OAUTH,
  transport: {
    baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
    headers: {},
    usage: {
      url: "https://opencode.ai/inference/go/v1/usage",
    },
  },
  // Model-supported alternate wires preserve native clients; targetFormat sets
  // the documented default when a client wire needs translation.
  transports: [
    { format: "openai", baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions", auth: { combined: true, header: "Authorization", scheme: "bearer" } },
    // /messages uses adaptive thinking and output_config.effort for DeepSeek.
    // Its reasoning_effort extension requires a native Anthropic target.
    { format: "claude", baseUrl: "https://opencode.ai/inference/go/anthropic/v1/messages", auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true }, thinkingFormat: "claude-adaptive", thinkingReplay: { textOnly: isDeepSeekModel } },
    // /responses rejects the Chat-shaped thinking fields (reasoning_effort, thinking:{type}) with
    // 503 "Endpoint is unavailable" (probed live on deepseek-v4.1-flash); it accepts the nested
    // reasoning:{effort,summary} for every model it serves (deepseek-v4*, gpt-*-luna, grok-4.*).
    { format: "openai-responses", baseUrl: "https://opencode.ai/inference/go/openai/v1/responses", auth: { combined: true, header: "Authorization", scheme: "bearer" }, thinkingFormat: "openai-responses" },
    { format: "gemini", baseUrl: "https://opencode.ai/inference/go/google/v1beta/models", auth: { combined: true, header: "x-goog-api-key", scheme: "raw" } },
  ],
  // Curated ids are the source of truth for /v1/models and the dashboard picker.
  // Refreshed 2026-12-01 from the live catalog
  // (GET https://opencode.ai/inference/go/v1/models) — retired deprecated ids
  // (longcat-2.0, longcat-2.5-free, beam-free, step-5-preview, hy4-flash-free)
  // replaced with their live counterparts. Established wire declarations are
  // retained for ids whose native endpoint set has since narrowed.
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1017", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "glm-5.3", name: "GLM-5.3", supportedFormats: ["openai"] },
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash (Vision)", supportedFormats: ["openai"] },
    { id: "glm-5.4", name: "GLM 5.4", supportedFormats: ["openai"] },
    { id: "minimax-m4", name: "MiniMax M4", supportedFormats: ["openai", "claude"] },
    { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast", supportedFormats: ["openai"] },
    { id: "glm-5.3-fast", name: "GLM 5.3 Fast", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro-fast", name: "Kimi K3.1 Pro Fast", supportedFormats: ["openai"] },
    { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", supportedFormats: ["openai"] },
    { id: "kimi-k3", name: "Kimi K3", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", supportedFormats: ["openai"] },
    { id: "longcat-2.5", name: "LongCat 2.5", supportedFormats: ["openai"] },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", supportedFormats: ["openai"] },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", supportedFormats: ["openai"] },
    { id: "minimax-m3", name: "MiniMax-M3", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "step-5", name: "Step 5", supportedFormats: ["openai"] },
    { id: "beam-contributor", name: "Beam Contributor", supportedFormats: ["openai"] },
    { id: "iceman-contributor-free", name: "Iceman Contributor Free", supportedFormats: ["openai"] },
    { id: "hy4-flash", name: "Hy4 flash", supportedFormats: ["openai"] },
    { id: "qwen3.8-max", name: "Qwen3.8 Max", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.8-flash", name: "Qwen3.8 Flash", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.7-plus", name: "Qwen3.7 Plus", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "qwen4-max", name: "Qwen4 Max", targetFormat: "claude", supportedFormats: ["openai", "claude"] },
    { id: "hy3", name: "Hy3", supportedFormats: ["openai"] },
    { id: "hy4-preview", name: "Hy4 preview", supportedFormats: ["openai"] },
    { id: "hy4", name: "Hy4", supportedFormats: ["openai"] },
    // Responses-only ids force chatCore past the sourceFormat-matched transports
    // into translation (see the chatCore guard).
    { id: "grok-4.7", name: "Grok 4.7", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-5.6-luna", name: "GPT 5.6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-6-luna", name: "GPT 6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-ember-1.1", name: "Muse Ember 1.1", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.2-contributor", name: "Muse Spark 1.2 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    // /messages-only and Gemini-native ids; targetFormat lets OpenAI-wire clients
    // translate onto the matched transport (chatCore guard).
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", targetFormat: "claude", supportedFormats: ["claude"] },
    { id: "gemini-4-argon", name: "Gemini 4 Argon", targetFormat: "gemini", supportedFormats: ["gemini"] },
    { id: "jev-1.14", name: "Jev 1.14", kind: "systemone" },
  ],
  serviceKinds: ["llm", "systemone"],
  systemoneConfig: {
    baseUrl: "https://opencode.ai/inference/go/systemone/v1/systemone",
  },
  // Live catalogue; ids outside this curated list get their endpoint lane from the
  // family regex in providers/models/helpers.js (opencodeFamilyFormats).
  modelsFetcher: { url: "https://opencode.ai/inference/go/v1/models", type: "opencode-go" },
  passthroughModels: true,
  features: { usage: true, usageApikey: true },
};
