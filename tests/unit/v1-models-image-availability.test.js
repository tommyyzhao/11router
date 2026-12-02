import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: mocks.getDisabledModels,
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("buildModelsList(['image']) availability filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCombos.mockResolvedValue([]);
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
  });

  it("excludes expired or errored image connections from default /v1/models/image", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c-gem", provider: "gemini", isActive: true, testStatus: "active" },
      { id: "c-oai", provider: "openai", isActive: true, testStatus: "expired" },
      { id: "c-bfl", provider: "black-forest-labs", isActive: true, testStatus: "error", lastError: "401 Invalid API key" },
    ]);

    const models = await buildModelsList(["image"]);
    const ids = models.map((m) => m.id);

    expect(ids).toContain("gemini/gemini-3.1-flash-image-preview");
    expect(ids.some((id) => id.startsWith("openai/"))).toBe(false);
    expect(ids.some((id) => id.startsWith("bfl/"))).toBe(false);
  });

  it("falls back to a second healthy connection when the first is expired", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c-1", provider: "gemini", isActive: true, testStatus: "expired" },
      { id: "c-2", provider: "gemini", isActive: true, testStatus: "active" },
    ]);

    const models = await buildModelsList(["image"]);
    expect(models.some((m) => m.id === "gemini/gemini-3.1-flash-image-preview")).toBe(true);
  });

  it("returns available=true and available=false models with reasons when includeUnavailable=true", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c-gem", provider: "gemini", isActive: true, testStatus: "active" },
      { id: "c-oai", provider: "openai", isActive: true, testStatus: "expired" },
      { id: "c-bfl", provider: "black-forest-labs", isActive: false, testStatus: "active" },
    ]);

    const models = await buildModelsList(["image"], { includeUnavailable: true });
    const gem = models.find((m) => m.id === "gemini/gemini-3.1-flash-image-preview");
    const oai = models.find((m) => m.id.startsWith("openai/"));
    const bfl = models.find((m) => m.id.startsWith("bfl/"));
    const stability = models.find((m) => m.id.startsWith("stability/"));

    expect(gem?.available).toBe(true);
    expect(oai?.available).toBe(false);
    expect(oai?.unavailable_reason).toContain("Session expired");
    expect(bfl?.available).toBe(false);
    expect(bfl?.unavailable_reason).toContain("disabled");
    expect(stability?.available).toBe(false);
    expect(stability?.unavailable_reason).toBe("Not logged in on 9router");
  });
});
