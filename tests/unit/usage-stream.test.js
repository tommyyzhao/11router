import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let tempDir, db, GET, queries, open;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-stream-"));
  vi.stubEnv("DATA_DIR", tempDir);
  for (const name of ["_dbAdapter", "_statsEmitter", "_pendingRequests", "_pendingGroups", "_lastErrorProvider"]) vi.stubGlobal(name, undefined);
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
  const clients = await Promise.all(Array.from({ length: 5 }, connect));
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
