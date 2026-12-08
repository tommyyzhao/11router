import { describe, expect, it, vi } from "vitest";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const syncedLimits = { contextWindow: 180000, maxOutput: 16000 };

async function modelsWithCombo(providerId, modelId, combos) {
  db.getProviderConnections.mockResolvedValue([{
    id: 1,
    provider: providerId,
    isActive: true,
    providerSpecificData: { enabledModels: [modelId] },
  }]);
  db.getCombos.mockResolvedValue(combos);
  setCatalogSource({
    getModalities: () => null,
    getLimits: (provider, model) =>
      provider === providerId && model === modelId ? syncedLimits : null,
  });
  try {
    return await buildModelsList(["llm"]);
  } finally {
    setCatalogSource(null);
  }
}

describe("/v1/models combo limits", () => {
  it("uses the catalog gateway prefix for custom connection models", async () => {
    const modelId = "glm-5-3-flash";
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "openai-compatible-custom-node",
      isActive: true,
      providerSpecificData: { prefix: "kenari", enabledModels: [modelId] },
    }]);
    db.getCombos.mockResolvedValue([]);
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "kenari" && model === modelId ? syncedLimits : null,
    });
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((model) => model.id === `kenari/${modelId}`)).toMatchObject({
        context_length: 180000, max_completion_tokens: 16000,
      });
    } finally {
      setCatalogSource(null);
    }
  });

  it.each([
    ["ocg", "opencode-go", "mimo-v2.5"],
    ["xmtp", "xiaomi-tokenplan", "mimo-v2.5"],
    ["ps", "poolside", "custom-model"],
    ["ds", "deepseek", "deepseek-chat"],
  ])("uses the real provider for a %s UI-alias seat", async (uiAlias, providerId, modelId) => {
    const combo = { name: "ui-alias-combo", models: [`${uiAlias}/${modelId}`] };
    const models = await modelsWithCombo(providerId, modelId, [combo]);
    const published = models.find((model) => model.id === combo.name);

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("carries provider-scoped limits through a nested combo", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [
      { name: "inner-combo", models: ["ocg/mimo-v2.5"] },
      { name: "outer-combo", models: ["inner-combo"] },
    ]);
    const outer = models.find((model) => model.id === "outer-combo");

    expect(outer).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it.each([
    ["gpt-6.1-terra(medium)", 500000],
    ["gpt-6-luna(high)", 272000],
    ["gpt-6-luna[1m](high)", 872000],
  ])("uses exact Codex limits for %s", async (modelId, contextWindow) => {
    const models = await modelsWithCombo("codex", "unused", [
      { name: "codex-combo", models: [`cx/${modelId}`] },
    ]);
    expect(models.find((model) => model.id === "codex-combo")).toMatchObject({
      context_length: contextWindow,
      max_completion_tokens: 128000,
      capabilities: { contextWindow, maxOutput: 128000 },
    });
  });

  it("uses suffixed catalog overrides and minimum outputs through nesting", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [
      { name: "inner", models: ["cx/gpt-6.1-terra(medium)", "ocg/mimo-v2.5(high)"] },
      { name: "outer", models: ["inner", "cx/gpt-6-luna(low)"] },
    ]);
    for (const id of ["inner", "outer"]) {
      expect(models.find((model) => model.id === id)).toMatchObject({
        context_length: 180000,
        max_completion_tokens: 16000,
        capabilities: { contextWindow: 180000, maxOutput: 16000 },
      });
    }
  });

  it("retains the unknown model floor through nesting", async () => {
    const models = await modelsWithCombo("codex", "unused", [
      { name: "inner", models: ["cx/gpt-6.1-terra(medium)", "unknown-model"] },
      { name: "outer", models: ["inner"] },
    ]);
    for (const id of ["inner", "outer"]) {
      const combo = models.find((model) => model.id === id);
      expect(combo.context_length).toBe(200000);
      expect(combo.capabilities.contextWindow).toBe(combo.context_length);
      expect(combo.capabilities.maxOutput).toBe(combo.max_completion_tokens);
    }
  });

  it("publishes Devin CLI's 200k limit for a dv combo seat", async () => {
    const models = await modelsWithCombo("devin-cli", "gpt-5.5-high", [
      { name: "devin-combo", models: ["dv/gpt-5.5-high"] },
    ]);
    const combo = models.find((model) => model.id === "devin-combo");

    expect(combo).toMatchObject({
      context_length: 200000,
      capabilities: { contextWindow: 200000 },
    });
  });
});
