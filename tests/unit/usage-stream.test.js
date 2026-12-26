import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let tempDir, db, GET, queries, open;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-stream-"));
  vi.stubEnv("DATA_DIR", tempDir);
  for (const name of ["_dbAdapter", "_statsEmitter", "_statsEmitTimers", "_pendingRequests", "_pendingGroups", "_lastErrorProvider"]) vi.stubGlobal(name, undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ GET } = await import("@/app/api/usage/stream/route.js"));
  await db.initDb();
  const adapter = global._dbAdapter.instance;
  const all = adapter.all;
  queries = [];
  open = [];
  adapter.all = (sql, params) => {
    const rows = all(sql, params);
    queries.push({ sql, rows: rows.length });
    return rows;
  };
});

afterEach(() => {
  for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
  for (const client of open) client.abort();
  global._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const save = (i, extra = {}) => db.saveRequestUsage({
  provider: "openai", model: "m" + i, connectionId: "conn", apiKey: "sk-secret-stream-key",
  endpoint: "/v1/chat/completions", tokens: { prompt_tokens: 10 + i, completion_tokens: 5 }, ...extra,
});

async function connect(query = "") {
  const controller = new AbortController();
  open.push(controller);
  const response = await GET(new Request("http://localhost/api/usage/stream" + query, { signal: controller.signal }));
  const frames = [];
  const reader = response.body.getReader();
  const done = (async () => {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) return;
      frames.push(new TextDecoder().decode(value));
    }
  })();
  const data = () => frames.filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
  await vi.waitFor(() => expect(data().length).toBeGreaterThan(0));
  return { frames, data, done, abort: () => controller.abort() };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

it("sends only live fields and never recomputes the period totals", async () => {
  for (let i = 0; i < 130; i++) await save(i);
  const expected = await db.getUsageStats("all");
  queries.length = 0;

  const client = await connect();
  expect(client.frames[0]).toBe("event: activity\ndata: []\n\n");
  expect(Object.keys(client.data()[0]).sort()).toEqual(["activeRequests", "errorProvider", "pending", "recentRequests"]);
  expect(client.data()[0].recentRequests).toEqual(expected.recentRequests);

  await save(200);
  db.statsEmitter.emit("update");
  await vi.waitFor(() => expect(client.data().at(-1).recentRequests[0].model).toBe("m200"));

  expect(queries.filter((q) => q.sql.includes("usageDaily"))).toEqual([]);
  for (const q of queries.filter((q) => q.sql.includes("usageHistory"))) expect(q.rows).toBeLessThanOrEqual(100);
  expect(client.frames.join("")).not.toContain("sk-secret");
});

it("pushes pending and error changes and skips a frame that repeats the last one", async () => {
  const client = await connect();
  const request = db.trackPendingRequest("m", "openai", "conn", true);
  db.statsEmitter.emit("pending");
  await vi.waitFor(() => expect(client.data().at(-1).pending.byModel).toEqual({ "m (openai)": 1 }));
  expect(client.data().at(-1).activeRequests).toEqual([expect.objectContaining({ model: "m", provider: "openai", count: 1 })]);
  expect(client.frames).toContain('event: activity\ndata: ["openai"]\n\n');

  request.finish(true);
  db.statsEmitter.emit("pending");
  await vi.waitFor(() => expect(client.data().at(-1)).toMatchObject({ errorProvider: "openai", pending: { byModel: {} } }));

  const sent = client.data().length;
  db.statsEmitter.emit("update");
  db.statsEmitter.emit("pending");
  await settle();
  expect(client.data()).toHaveLength(sent);
});

it("gives every tab the recent requests when all reconnect at once", async () => {
  await save(1);
  const clients = await Promise.all(Array.from({ length: 5 }, () => connect()));
  for (const client of clients) expect(client.data()[0].recentRequests.map((r) => r.model)).toEqual(["m1"]);
});

it("adds totals only to the first frame when period is requested", async () => {
  for (let i = 0; i < 3; i++) await save(i);
  const dailyBefore = queries.filter((q) => q.sql.includes("usageDaily")).length;
  const client = await connect("?period=all");
  expect(client.data()[0]).toMatchObject({ totalRequests: 3, totalPromptTokens: 33 });
  expect(client.data()[0].byModel).toBeTruthy();

  await save(3);
  db.statsEmitter.emit("update");
  await vi.waitFor(() => expect(client.data().at(-1).recentRequests[0].model).toBe("m3"));
  expect(client.data().at(-1).totalRequests).toBeUndefined();
  expect(queries.filter((q) => q.sql.includes("usageDaily")).length).toBe(dailyBefore + 1);
  expect((await GET(new Request("http://localhost/api/usage/stream?period=nope"))).status).toBe(400);
});

it("removes its listeners when the client disconnects", async () => {
  const client = await connect();
  const counts = () => ["update", "pending", "activity"].map((event) => db.statsEmitter.listenerCount(event));
  expect(counts()).toEqual([1, 1, 1]);
  client.abort();
  await client.done;
  expect(counts()).toEqual([0, 0, 0]);
});

it("shares one recent-history read across tabs per update", async () => {
  const clients = await Promise.all(Array.from({ length: 5 }, () => connect()));
  for (const i of [1, 2]) {
    await save(i);
    queries.length = 0;
    db.statsEmitter.emit("update");
    await vi.waitFor(() => {
      for (const c of clients) expect(c.data().at(-1).recentRequests[0]?.model).toBe("m" + i);
    });
    expect(queries.filter(q => q.sql.includes("ORDER BY id DESC LIMIT 100"))).toHaveLength(1);
  }
});

it("keeps the latest time on out-of-order writes without a history overlay", async () => {
  const latest = new Date().toISOString();
  await save(1, { timestamp: latest });
  await save(1, { timestamp: new Date(Date.parse(latest) - 1000).toISOString() });
  queries.length = 0;
  const stats = await db.getUsageStats("all");
  for (const group of [stats.byModel, stats.byAccount, stats.byApiKey, stats.byEndpoint]) {
    expect(Object.values(group)[0].lastUsed).toBe(latest);
  }
  expect(queries.some(q => q.sql.includes("apiKey, endpoint FROM usageHistory"))).toBe(false);
});

it.each(["today", "24h"])("returns %s chart and stats from one grouped history scan", async period => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 5, 15, 13, 14, 15, 123));
    const start = period === "today" ? new Date().setHours(0,0,0,0) : Date.now() - 86400000;
    for (const [i, offset] of [0, 3599999, 3600000, 7200000, 7200001].entries()) {
      await save(i, { timestamp: new Date(start + offset).toISOString() });
    }
    queries.length = 0;
    const stats = await db.getUsageStats(period, null, true);
    expect(queries.filter(q => q.sql.includes("GROUP BY"))).toHaveLength(1);
    expect(stats.chartData.slice(0, 3).map(b => b.requests)).toEqual([2, 1, 2]);
    expect(stats.chartData).toEqual(await db.getChartData(period));
    expect(stats.totalRequests).toBe(5);
  } finally {
    vi.useRealTimers();
  }
});

it("respects external daily total changes between completed requests", async () => {
  const timestamp = "2026-11-01T12:00:00Z";
  const adapter = global._dbAdapter.instance;
  const read = () => JSON.parse(adapter.get("SELECT data FROM usageDaily").data);
  await save(1, { timestamp });
  await save(2, { timestamp });
  expect(read().requests).toBe(2);
  adapter.run("UPDATE usageDaily SET data = ?", [JSON.stringify({ ...read(), requests: 50 })]);
  await save(3, { timestamp });
  expect(read()).toMatchObject({ requests: 51, promptTokens: 36 });
});
