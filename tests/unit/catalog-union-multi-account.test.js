import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression test for the single-account catalog sync bug: refreshProvider
// used to pick ONE account via selectCatalogAccount and overwrite the
// per-provider catalog with only that account's models. When the selected
// account had a limited catalog (e.g. a lower subscription tier), models
// available on other active accounts disappeared from /v1/models.
//
// The fix unions live catalogs across ALL active accounts for a provider.

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  saveProviderCatalog: vi.fn(),
  readProviderCatalogs: vi.fn(),
  listCatalogProviders: vi.fn(),
  discoverConnectionModels: vi.fn(),
}));

vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  getProviderConnections: mocks.getProviderConnections,
  saveProviderCatalog: mocks.saveProviderCatalog,
  readProviderCatalogs: mocks.readProviderCatalogs,
  listCatalogProviders: mocks.listCatalogProviders,
}));

vi.mock("@/lib/modelCatalog/discovery.js", () => ({
  discoverConnectionModels: mocks.discoverConnectionModels,
}));

// Stub out the models.dev catalog sync side (not under test here).
vi.mock("open-sse/providers/catalogOverride.js", () => ({
  CATALOG_FILE: "/tmp/nonexistent-catalog.json",
  CATALOG_RAW_FILE: "/tmp/nonexistent-catalog-raw.json",
  CATALOG_VERSION: 3,
  invalidateCatalog: vi.fn(),
  installCatalogSource: vi.fn(),
}));

const { getProviderCatalog } = await import("../../src/lib/modelCatalog/sync.js");

function conn(id, email, priority = 1) {
  return {
    id,
    provider: "codex",
    email,
    priority,
    isActive: true,
    accessToken: `token-${id}`,
    authType: "oauth",
  };
}

function models(...ids) {
  return ids.map((id) => ({ id, name: id.toUpperCase() }));
}

describe("catalog sync unions across all active accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readProviderCatalogs.mockResolvedValue(new Map());
    mocks.listCatalogProviders.mockResolvedValue([]);
    mocks.saveProviderCatalog.mockResolvedValue(true);
    // Reset the global pool between tests.
    delete globalThis.__routerCatalogPool;
  });

  it("unions models from all active accounts, not just the first", async () => {
    const accountA = conn("acc-a", "low-tier@example.com", 1);
    const accountB = conn("acc-b", "high-tier@example.com", 2);
    mocks.getProviderConnections.mockResolvedValue([accountA, accountB]);

    // Account A (priority 1) returns a limited catalog.
    // Account B (priority 2) returns the full catalog.
    mocks.discoverConnectionModels.mockImplementation(async (c) => {
      if (c.id === "acc-a") return { models: models("gpt-6-luna", "gpt-5.6-luna") };
      if (c.id === "acc-b") {
        return {
          models: models(
            "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-reserve",
            "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol",
            "gpt-6-luna", "gpt-5.6-luna", "codex-auto-review",
          ),
        };
      }
      return { models: [] };
    });

    const result = await getProviderCatalog("codex", true);

    const savedEntry = mocks.saveProviderCatalog.mock.calls[0]?.[1];
    expect(savedEntry).toBeDefined();
    const savedIds = savedEntry.models.map((m) => m.id).sort();

    // All models from both accounts must be present.
    expect(savedIds).toContain("gpt-6-luna");
    expect(savedIds).toContain("gpt-5.6-luna");
    expect(savedIds).toContain("gpt-6.3-astra");
    expect(savedIds).toContain("gpt-6.2-astra");
    expect(savedIds).toContain("gpt-6.2-sol");
    expect(savedIds).toContain("gpt-6.1-terra");
    expect(savedIds).toContain("gpt-6-astra");
    expect(savedIds).toContain("gpt-6-sol");
    expect(savedIds).toContain("gpt-reserve");
    expect(savedIds).toContain("codex-auto-review");
    // 11 unique models total (2 from A + 11 from B - 2 overlap = 11).
    expect(savedIds.length).toBe(11);
  });

  it("prefers richer metadata when the same model appears on multiple accounts", async () => {
    const accountA = conn("acc-a", "a@example.com", 1);
    const accountB = conn("acc-b", "b@example.com", 2);
    mocks.getProviderConnections.mockResolvedValue([accountA, accountB]);

    mocks.discoverConnectionModels.mockImplementation(async (c) => {
      if (c.id === "acc-a") {
        // Sparse entry: just id + name.
        return { models: [{ id: "gpt-6-luna", name: "GPT-6-Luna" }] };
      }
      // Rich entry: id + name + contextLength + isVL + isReasoning.
      return {
        models: [{
          id: "gpt-6-luna",
          name: "GPT-6-Luna",
          contextLength: 272000,
          isVL: true,
          isReasoning: true,
        }],
      };
    });

    await getProviderCatalog("codex", true);

    const savedEntry = mocks.saveProviderCatalog.mock.calls[0]?.[1];
    const luna = savedEntry.models.find((m) => m.id === "gpt-6-luna");
    expect(luna.contextLength).toBe(272000);
    expect(luna.isVL).toBe(true);
    expect(luna.isReasoning).toBe(true);
  });

  it("continues syncing when one account fails", async () => {
    const accountA = conn("acc-a", "broken@example.com", 1);
    const accountB = conn("acc-b", "working@example.com", 2);
    mocks.getProviderConnections.mockResolvedValue([accountA, accountB]);

    mocks.discoverConnectionModels.mockImplementation(async (c) => {
      if (c.id === "acc-a") throw new Error("Token expired");
      return { models: models("gpt-6.3-astra", "gpt-6-luna") };
    });

    const result = await getProviderCatalog("codex", true);

    const savedEntry = mocks.saveProviderCatalog.mock.calls[0]?.[1];
    expect(savedEntry).toBeDefined();
    const savedIds = savedEntry.models.map((m) => m.id);
    expect(savedIds).toContain("gpt-6.3-astra");
    expect(savedIds).toContain("gpt-6-luna");
    // Should carry a warning about the failed account.
    expect(result.warning).toContain("broken@example.com");
  });

  it("returns unavailable when all accounts fail", async () => {
    const accountA = conn("acc-a", "a@example.com", 1);
    const accountB = conn("acc-b", "b@example.com", 2);
    mocks.getProviderConnections.mockResolvedValue([accountA, accountB]);

    mocks.discoverConnectionModels.mockRejectedValue(new Error("All tokens expired"));

    const result = await getProviderCatalog("codex", true);

    expect(result.models).toEqual([]);
    expect(result.unavailable).toBe(true);
    expect(mocks.saveProviderCatalog).not.toHaveBeenCalled();
  });

  it("returns unavailable when no active accounts exist", async () => {
    mocks.getProviderConnections.mockResolvedValue([]);

    const result = await getProviderCatalog("codex", true);

    expect(result.models).toEqual([]);
    expect(result.unavailable).toBe(true);
    expect(result.warning).toContain("No available account");
    expect(mocks.discoverConnectionModels).not.toHaveBeenCalled();
  });

  it("merges routable lists across accounts", async () => {
    const accountA = conn("acc-a", "a@example.com", 1);
    const accountB = conn("acc-b", "b@example.com", 2);
    mocks.getProviderConnections.mockResolvedValue([accountA, accountB]);

    mocks.discoverConnectionModels.mockImplementation(async (c) => {
      if (c.id === "acc-a") {
        return { models: models("model-a", "model-shared"), routable: ["model-a", "model-shared"] };
      }
      return { models: models("model-b", "model-shared"), routable: ["model-b", "model-shared"] };
    });

    await getProviderCatalog("codex", true);

    const savedEntry = mocks.saveProviderCatalog.mock.calls[0]?.[1];
    expect(savedEntry.routable).toBeDefined();
    expect(savedEntry.routable.sort()).toEqual(["model-a", "model-b", "model-shared"]);
  });
});
