export default {
  id: "opencode",
  priority: 40,
  hasFree: true,
  alias: "oc",
  uiAlias: "oc",
  display: {
    name: "OpenCode Free",
    icon: "terminal",
    color: "#E87040",
    textIcon: "OC",
  },
  category: "free",
  noAuth: true,
  transport: {
    baseUrl: "https://opencode.ai",
    headers: {
      "x-opencode-client": "desktop",
    },
    forceStream: true,
    noAuth: true,
    // Zen reasoning models reject multi-turn history whose assistant messages
    // carry no reasoning_content (400 missing_required_parameter), and the
    // response pipeline strips the field before it reaches the client, so the
    // echo can never come from the client. Inject a placeholder instead.
    reasoningInject: {
      scope: "all",
    },
    quirks: {
      forceAutoToolChoiceModels: ["muse-spark-1.3-contributor-free"],
      // The free lane's MiMo route (OpenRouter-backed) streams thinking as
      // `reasoning` + `reasoning_details[]`, not reasoning_content. stream.js lifts
      // the alias into reasoning_content for OpenAI-shaped clients; every other
      // model on the lane already emits reasoning_content, so the lift is a no-op.
      reasoningAliasFields: true,
    },
  },
  // Curated ids are the source of truth for /v1/models and the dashboard model
  // picker — modelsFetcher below only feeds the "add suggested model" list.
  // Refreshed 2026-11-20 from the live free catalog
  // (GET https://opencode.ai/inference/v1/models, cost.text.input.price === 0).
  // Retired upstream: muse-spark-*-contributor-free, union-alpha,
  // longcat-2.5-preview-free (now longcat-2.5-free), space-bunny-free.
  // Endpoint formats differ per model, so declare non-chat models explicitly.
  models: [
    { id: "big-pickle", name: "Big Pickle" },
    { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash Free" },
    { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free" },
    { id: "iceman-free", name: "Iceman Free" },
    { id: "flint-40b-free", name: "Flint 40B Free" },
    { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL Free" },
    { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free" },
    { id: "hy4-flash-free", name: "Hy4 Flash Free" },
    { id: "seaglass-alpha-free", name: "Seaglass Alpha Free" },
    { id: "jev-1.13-free", name: "Jev 1.13 Free", kind: "systemone" },
  ],
  serviceKinds: ["llm", "systemone"],
  systemoneConfig: {
    baseUrl: "https://opencode.ai/inference/systemone/v1/systemone",
    headers: {
      "x-opencode-client": "cli",
      "User-Agent": "opencode/latest/2.7.0/cli",
    },
  },
  modelsFetcher: { url: "https://opencode.ai/inference/v1/models", type: "opencode-free" },
  passthroughModels: true,
};
