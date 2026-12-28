// A 502/503/504 or network error on one account must move to a ready account without sleeping,
// while a provider-wide blip still rides out on the full retries and locks nobody.
// Real chat.js, auth.js, chatCore and executor; only storage and the network are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const fx = vi.hoisted(() => ({ conns: [], upstream: null, calls: [], strategy: "fill-first" }));
const PROVIDER = "openai-compatible-chat-t";

vi.mock("@/lib/localDb", async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: async () => ({ requireApiKey: false, fallbackStrategy: fx.strategy, stickyRoundRobinLimit: 1 }),
  getProviderConnections: async () => fx.conns.map((c) => ({ ...c })),
  getProviderConnectionById: async (id) => fx.conns.find((c) => c.id === id) || null,
  updateProviderConnection: async (id, patch) => Object.assign(fx.conns.find((c) => c.id === id), patch),
  getProxyPools: async () => [],
}));
vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: fx.conns[0]?.provider ?? PROVIDER, model: "m" }),
  getComboModels: async () => null,
}));
vi.mock("../../src/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_k, models) => models,
}));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestUsage: vi.fn(), trackPendingRequest: () => ({ finish() {}, touch() {} }), appendRequestLog: async () => {}, saveRequestDetail: async () => {},
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async (_url, options, proxy) => {
    const account = /k(\d+)/.exec(options.headers.Authorization || options.headers["x-api-key"])[1];
    fx.calls.push({ account: +account, fresh: !!proxy?.forceFreshSocket, at: Date.now() - fx.t0 });
    const out = fx.upstream(+account, Date.now() - fx.t0, options);
    if (out instanceof Error) throw out;
    if (out instanceof Promise) return out;
    if (out) return new Response(JSON.stringify({ error: { message: `mock ${out}` } }), { status: out, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    }), { headers: { "content-type": "application/json" } });
  },
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { BaseExecutor } = await import("../../open-sse/executors/base.js");

let round = 0;
const accounts = (n) => {
  round++; // failure counts are module state, so every test gets new account ids
  fx.conns = Array.from({ length: n }, (_, i) => ({
    id: `acct-${round}-${i}`, name: `a${i}`, provider: PROVIDER, authType: "apikey", apiKey: `k${i}`, priority: i + 1,
    testStatus: "active", providerSpecificData: { baseUrl: "http://upstream.test/v1" },
  }));
};
// The fake clock runs past the 30 s lock, so check that one was written, not that it is active.
const locked = () => fx.conns.filter((c) => c.modelLock_m).map((c) => c.name);
const chat = async () => {
  const pending = handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "t/m", stream: false, messages: [{ role: "user", content: "hi" }] }),
  }));
  await vi.advanceTimersByTimeAsync(400_000);
  return (await pending).status;
};
const sentTo = () => fx.calls.map((c) => c.account);

beforeEach(() => {
  vi.useFakeTimers();
  fx.t0 = Date.now();
  fx.calls = [];
  fx.strategy = "fill-first";
  accounts(3);
});
afterEach(() => vi.useRealTimers());

describe("one bad account", () => {
  it("returns a Muse client denial once without locking the model", async () => {
    accounts(1);
    fx.conns[0].provider = "muse";
    fx.upstream = async () => Response.json({
      error: { code: "client_attestation_denied", message: "Muse Code client only", type: "permission_error" },
    }, { status: 403 });
    expect(await chat()).toBe(403);
    expect(sentTo()).toEqual([0]);
    expect(locked()).toEqual([]);
    expect(fx.conns[0].testStatus).toBe("active");
  });

  it.each([502, 503, 504, "network"])("moves on from %s without sleeping, and locks only that account at the third time in a row", async (kind) => {
    fx.upstream = (a) => a === 0 && (kind === "network" ? new Error("connect ECONNREFUSED") : kind);
    expect(await chat()).toBe(200);
    expect(sentTo()).toEqual([0, 0, 1]);
    expect(fx.calls.at(-1).at).toBeLessThan(1000);
    await chat();
    expect(locked()).toEqual([]);
    await chat();
    expect(locked()).toEqual(["a0"]);
  });

  it("locks it when the only other account answers", async () => {
    accounts(2);
    fx.upstream = (a) => a === 0 && 502;
    for (let i = 0; i < 3; i++) expect(await chat()).toBe(200);
    expect(locked()).toEqual(["a0"]);
  });

  it("keeps the account after a one-off error, on a fresh socket", async () => {
    fx.upstream = () => fx.calls.length === 1 && 502;
    expect(await chat()).toBe(200);
    expect(fx.calls.map(({ account, fresh }) => [account, fresh])).toEqual([[0, false], [0, true]]);
    expect(locked()).toEqual([]);
  });

  it("does not resend to an account that never sent headers", async () => {
    fx.upstream = (a, _t, { signal }) => a === 0 && new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    expect(await chat()).toBe(200);
    expect(sentTo()).toEqual([0, 1]);
    expect(fx.calls[1].fresh).toBe(true);
  });

  it("never locks accounts that fail now and then but recover in between", async () => {
    let bad;
    fx.upstream = (a) => a === bad && 503;
    for (const b of [0, null, 0, null, 0, null]) {
      bad = b;
      expect(await chat()).toBe(200);
    }
    expect(locked()).toEqual([]);
  });
});

describe("provider-wide failure", () => {
  it.each([[1000, "fill-first"], [4000, "fill-first"], [4000, "round-robin"]])("rides out a %i ms blip (%s) on the first account with nothing locked", async (ms, strategy) => {
    fx.strategy = strategy;
    fx.upstream = (_a, t) => t < ms && 502;
    expect(await chat()).toBe(200);
    expect(sentTo().at(-1)).toBe(sentTo()[0]);
    expect(locked()).toEqual([]);
  });

  it("still gives every account its full retries before failing", async () => {
    accounts(2);
    fx.upstream = () => 502;
    expect(await chat()).toBe(503);
    expect(fx.calls.at(-1).at).toBeGreaterThanOrEqual(18_000);
    expect(locked()).toEqual(["a0", "a1"]);
  });

  it("stops the quick pass after 4 accounts", async () => {
    accounts(10);
    fx.upstream = (_a, t) => t < 1000 && 502;
    expect(await chat()).toBe(200);
    expect(sentTo()).toEqual([0, 0, 1, 2, 3, 0, 0]);
  });
});

it("changes nothing for a single account", async () => {
  accounts(1);
  fx.upstream = (_a, t) => t < 4000 && 502;
  expect(await chat()).toBe(200);
  expect(fx.calls.map((c) => c.at)).toEqual([0, 3000, 6000]);
});

describe("executor hooks", () => {
  const run = async (patch, config, status) => {
    const ex = Object.assign(new BaseExecutor("test", { baseUrl: "http://x", ...config }), patch);
    const failover = { quickRetries: 1 };
    fx.upstream = () => status;
    const pending = ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k0", failover } });
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    return { sends: fx.calls.length, last: fx.calls.at(-1).at, skipped: !!failover.skippedWait };
  };

  it("leaves providers with their own retry hook on their schedule", async () => {
    expect(await run({ computeRetryDelay: async () => 500 }, {}, 503)).toEqual({ sends: 4, last: 1500, skipped: false });
    fx.calls = []; fx.t0 = Date.now();
    expect(await run({ beforeUpstreamRetry: async () => true }, {}, 503)).toEqual({ sends: 4, last: 6000, skipped: false });
  });

  it("leaves 429 and zero-delay retries alone", async () => {
    expect(await run({}, { retry: { 429: { attempts: 2, delayMs: 1000 } } }, 429)).toEqual({ sends: 3, last: 2000, skipped: false });
    fx.calls = []; fx.t0 = Date.now();
    expect(await run({}, { retry: { 502: { attempts: 1, delayMs: 0 } } }, 502)).toEqual({ sends: 2, last: 0, skipped: false });
  });
});
