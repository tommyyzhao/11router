// No-auth free lanes (OpenCode Free) are rate-limited per exit IP and per model
// (live probes 2026-11-23). A quota 429 must cool that proxy pool for the model
// until upstream's retry-after and re-select another exit within the same
// request; when every exit is cooling, the lane reports allRateLimited (503).
// Real chat.js + auth.js + connectionProxy.js; only storage and chatCore mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({ pools: [], strategy: "round-robin", fixedPool: null }));
const mocks = vi.hoisted(() => ({ handleChatCore: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({
    requireApiKey: false,
    providerStrategies: { opencode: { rotateStrategy: fx.strategy, proxyPoolId: fx.fixedPool } },
  }),
  getProxyPools: async () => fx.pools,
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
  validateApiKey: async () => true,
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/models", () => ({ getProxyPoolById: async (id) => fx.pools.find((p) => p.id === id) || null }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { coolPool, poolCooldownUntil } = await import("../../src/lib/network/connectionProxy.js");

const pool = (id, port) => ({ id, isActive: true, proxyUrl: `http://127.0.0.1:${port}`, type: "http" });
const QUOTA = JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } });
const fail = (status, error, retryAfter) => ({
  success: false, status, error,
  response: new Response(JSON.stringify({ error: { message: error } }), {
    status, headers: { "Content-Type": "application/json", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) },
  }),
});
const ok = () => ({ success: true, response: new Response("data: [DONE]\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } }) });
const chat = (model) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
}));
const poolOf = (call) => call[0].credentials.providerSpecificData.connectionProxyPoolId;

let n = 0;
beforeEach(() => {
  vi.clearAllMocks();
  // Fresh pool ids per test: cooldown state is module-level by design.
  n++;
  fx.pools = [pool(`a${n}`, 1), pool(`b${n}`, 2)];
  fx.strategy = "round-robin";
  fx.fixedPool = null;
});

describe("pool selection skips cooled exits", () => {
  it("never picks a pool cooled for the model; other models still use it", async () => {
    const [a, b] = fx.pools.map((p) => p.id);
    coolPool(a, "m", Date.now() + 60_000);
    for (let i = 0; i < 4; i++) {
      expect((await getProviderCredentials("opencode", null, "m")).providerSpecificData.connectionProxyPoolId).toBe(b);
    }
    const picks = new Set();
    for (let i = 0; i < 4; i++) picks.add((await getProviderCredentials("opencode", null, "m2")).providerSpecificData.connectionProxyPoolId);
    expect(picks).toEqual(new Set([a, b]));
  });

  it("reports allRateLimited with the earliest reset when every exit is cooling", async () => {
    const [a, b] = fx.pools.map((p) => p.id);
    const soon = Date.now() + 30_000;
    coolPool(a, "m", Date.now() + 90_000);
    coolPool(b, "m", soon);
    const res = await getProviderCredentials("opencode", null, "m");
    expect(res.allRateLimited).toBe(true);
    expect(new Date(res.retryAfter).getTime()).toBe(soon);
  });

  it("applies to a fixed pool under strategy none", async () => {
    fx.strategy = "none";
    fx.fixedPool = fx.pools[0].id;
    coolPool(fx.fixedPool, "m", Date.now() + 60_000);
    expect((await getProviderCredentials("opencode", null, "m")).allRateLimited).toBe(true);
  });

  it("expires the cooldown", () => {
    coolPool("x", "m", Date.now() - 1);
    expect(poolCooldownUntil("x", "m")).toBe(0);
  });
});

describe("chat loop fails over to the next exit on a quota 429", () => {
  it("cools the spent exit for retry-after and serves the request from another", async () => {
    mocks.handleChatCore.mockResolvedValueOnce(fail(429, QUOTA, 30)).mockResolvedValueOnce(ok());
    const res = await chat("oc/hy4-flash-free");
    expect(res.status).toBe(200);
    const calls = mocks.handleChatCore.mock.calls;
    expect(calls).toHaveLength(2);
    expect(poolOf(calls[0])).not.toBe(poolOf(calls[1]));
    const until = poolCooldownUntil(poolOf(calls[0]), "hy4-flash-free");
    expect(until - Date.now()).toBeGreaterThan(25_000);
    expect(until - Date.now()).toBeLessThanOrEqual(30_000);
  });

  it("returns 503 with retry-after once every exit is spent", async () => {
    mocks.handleChatCore.mockResolvedValue(fail(429, QUOTA, 120));
    const res = await chat("oc/hy4-flash-free");
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(100);
  });

  it("does not rotate on load-shedding 429s or other errors", async () => {
    for (const r of [fail(429, "The inference service is overloaded."), fail(500, "boom")]) {
      mocks.handleChatCore.mockReset().mockResolvedValue(r);
      const res = await chat("oc/hy4-flash-free");
      expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(r.status);
    }
  });
});
