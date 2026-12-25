import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-models-swr-"));
process.env.DATA_DIR = dataDir;

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({ opencode: ["*"] }) }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async (request) => request.headers.get("x-allow"),
  filterModelsListForKey: async (allow, list) => (allow ? list.filter((m) => m.id === allow) : list),
}));

const { buildModelsList, GET, resetOpencodeModelsCache } = await import("../../src/app/api/v1/models/route.js");

const node = (name, extra = {}) => ({
  id: name,
  provider: `openai-compatible-chat-${name}`,
  isActive: true,
  apiKey: extra.apiKey || "k1",
  providerSpecificData: { prefix: name, baseUrl: extra.baseUrl || `http://${name}.invalid/v1` },
});
const ok = (...ids) => ({ ok: true, json: async () => ({ data: ids.map((id) => ({ id })) }) });
const hang = () => new Promise(() => {});
const ids = async () => (await buildModelsList(["llm"])).map((m) => m.id).filter((id) => /^(a|b)\//.test(id));
const settle = () => new Promise((resolve) => setImmediate(resolve));

const realFetch = globalThis.fetch;
let fetchMock;
beforeEach(() => {
  resetOpencodeModelsCache();
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe("/v1/models compatible-node discovery", () => {
  it("answers from the last known list while one refresh is in flight", async () => {
    db.getProviderConnections.mockResolvedValue([node("a")]);
    fetchMock.mockImplementation(async () => ok("m1"));
    const cold = await Promise.all(Array.from({ length: 20 }, ids));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cold.every((list) => list.join() === "a/m1")).toBe(true);

    await settle();
    fetchMock.mockImplementation(hang);
    expect(await ids()).toEqual(["a/m1"]);
    expect(await ids()).toEqual(["a/m1"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("waits for cold nodes together, not one after another", async () => {
    db.getProviderConnections.mockResolvedValue([node("a"), node("b")]);
    const release = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => release.push(resolve)));
    const pending = ids();
    await vi.waitFor(() => expect(release).toHaveLength(2)); // neither has answered yet
    release[0](ok("m1"));
    release[1](ok("m2"));
    expect(await pending).toEqual(["a/m1", "b/m2"]);
  });

  it("remembers a failure for 30 s, then picks the recovered node up without waiting", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    db.getProviderConnections.mockResolvedValue([node("a")]);
    for (const failure of [
      async () => { throw new Error("ECONNREFUSED"); },
      async () => ({ ok: false, status: 500 }),
      async () => ({ ok: true, json: async () => JSON.parse("<html>") }),
    ]) {
      resetOpencodeModelsCache();
      fetchMock.mockReset().mockImplementation(failure);
      expect(await ids()).toEqual([]);
      expect(await ids()).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    fetchMock.mockImplementation(async () => ok("m1"));
    vi.advanceTimersByTime(30_001);
    expect(await ids()).toEqual([]); // served at once; refresh runs behind it
    await settle();
    expect(await ids()).toEqual(["a/m1"]);

    // A later failure keeps the last good list.
    await settle();
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500 }));
    await ids();
    await settle();
    expect(await ids()).toEqual(["a/m1"]);
  });

  it("follows add, edit, credential change, disable and delete at once", async () => {
    fetchMock.mockImplementation(async (url, init) =>
      ok(`${new URL(url).hostname}-${init.headers.Authorization.slice(7)}`));
    db.getProviderConnections.mockResolvedValue([node("a")]);
    expect(await ids()).toEqual(["a/a.invalid-k1"]);
    db.getProviderConnections.mockResolvedValue([node("a"), node("b")]);
    expect(await ids()).toEqual(["a/a.invalid-k1", "b/b.invalid-k1"]);
    db.getProviderConnections.mockResolvedValue([node("a", { baseUrl: "http://moved.invalid/v1" })]);
    expect(await ids()).toEqual(["a/moved.invalid-k1"]);
    db.getProviderConnections.mockResolvedValue([node("a", { apiKey: "k2" })]);
    expect(await ids()).toEqual(["a/a.invalid-k2"]);
    db.getProviderConnections.mockResolvedValue([{ ...node("a"), isActive: false }, node("b")]);
    expect(await ids()).toEqual(["b/b.invalid-k1"]);
    db.getProviderConnections.mockResolvedValue([]);
    expect(await ids()).toEqual([]);
  });

  it("filters each client key's response from the shared cached list", async () => {
    db.getProviderConnections.mockResolvedValue([node("a")]);
    fetchMock.mockImplementation(async () => ok("m1", "m2"));
    const list = async (allow) => {
      const request = new Request("http://localhost/v1/models", { headers: allow ? { "x-allow": allow } : {} });
      return (await (await GET(request)).json()).data.map((m) => m.id).filter((id) => id.startsWith("a/"));
    };
    expect(await list("a/m1")).toEqual(["a/m1"]);
    expect(await list("a/m2")).toEqual(["a/m2"]);
    expect(await list()).toEqual(["a/m1", "a/m2"]);
  });
});
