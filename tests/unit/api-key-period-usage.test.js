// Usage-limit check: the in-memory running total must always equal the plain SUM
// over usageHistory, without reading the key's whole history on every request.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { limitPeriodBounds } from "@/shared/utils/keyLimits.js";

vi.mock("@/sse/utils/logger.js", () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }));

const RESETS = ["daily", "weekly", "monthly", "never"];
const saved = { DATA_DIR: process.env.DATA_DIR, TZ: process.env.TZ, adapter: global._dbAdapter };
let dir, repo, usage, access, db, other, n = 0, key;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-usage-"));
  process.env.DATA_DIR = dir;
  process.env.TZ = "America/New_York";
  delete global._dbAdapter;
  vi.resetModules();
  repo = await import("@/lib/db/repos/apiKeysRepo.js");
  usage = await import("@/lib/db/repos/usageRepo.js");
  access = await import("@/sse/services/keyAccess.js");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  // A second connection: what another process looks like to the gateway.
  other = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
});
afterAll(() => {
  other?.close();
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
  global._dbAdapter = saved.adapter;
  for (const k of ["DATA_DIR", "TZ"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});
beforeEach(() => { key = `sk-test-${++n}`; });

const INSERT = `INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens, cost) VALUES(?, ?, ?, ?, ?)`;
const add = (at, cost = 0.04, k = key) => db.run(INSERT, [new Date(at).toISOString(), k, 7, 3, cost]);
const check = (reset = "never", now = new Date()) => repo.getApiKeyPeriodUsage(key, reset, now);
/** What the check returned before it kept a running total. */
function plainSum(reset, now) {
  const { start } = limitPeriodBounds(reset, now);
  const row = other.prepare(`SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens
    FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`).get(key, start ? start.toISOString() : "");
  return { ...row };
}
async function expectSame(reset, now) {
  const got = await check(reset, now), want = plainSum(reset, now);
  expect(got.tokens).toBe(want.tokens);
  expect(got.cost).toBeGreaterThanOrEqual(want.cost);
  expect(got.cost - want.cost).toBeLessThanOrEqual(1e-12 * want.cost);
}
/** SUM queries issued by fn, as "full" (whole key) or "tail" (only new rows). */
async function sums(fn) {
  const get = db.get, seen = [];
  db.get = (sql, params) => { if (/SUM\(cost\)/.test(sql)) seen.push(/id > \?/.test(sql) ? "tail" : "full"); return get(sql, params); };
  try { await fn(); } finally { db.get = get; }
  return seen;
}

it("sums the history once, then only rows added since", async () => {
  for (let i = 0; i < 50; i++) add(Date.now());
  expect(await sums(() => check())).toEqual(["full"]);
  expect(await sums(() => check())).toEqual([]);
  add(Date.now());
  add(Date.now(), 9, "sk-someone-else");
  expect(await sums(() => check())).toEqual(["tail"]);
  await expectSame("never");
  // Catching up must read the new id range, not the key's whole index range.
  const plan = db.all(`EXPLAIN QUERY PLAN SELECT SUM(cost) FROM usageHistory WHERE id > ? AND +apiKey = ? AND +timestamp >= ?`, [1, key, ""]);
  expect(plan[0].detail).toMatch(/INTEGER PRIMARY KEY \(rowid>\?\)/);
});

it("falls back to the key's own rows when others added more than it has", async () => {
  for (let i = 0; i < 3; i++) add(Date.now());
  await check();
  for (let i = 0; i < 20; i++) add(Date.now(), 1, "sk-busy");
  add(Date.now());
  expect(await sums(() => check())).toEqual(["full"]);
  await expectSame("never");
});

it("equals the plain SUM through random inserts, periods, DST changes and clock moves", async () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  // Spring forward 2026-03-08, fall back 2026-11-01, plus ordinary days and a year end.
  for (const from of ["2026-03-06T12:00:00Z", "2026-10-30T12:00:00Z", "2026-12-30T12:00:00Z"]) {
    let now = Date.parse(from);
    for (let i = 0; i < 150; i++) {
      now += (rnd() < 0.05 ? -1 : 1) * rnd() * 2 * 3600e3;
      // Rows can carry a timestamp older or newer than the check.
      add(now + (rnd() - 0.7) * 3600e3, rnd() * 10 ** Math.floor(rnd() * 6 - 4), rnd() < 0.7 ? key : "sk-other");
      await expectSame(rnd() < 0.8 ? "daily" : RESETS[Math.floor(rnd() * 4)], new Date(now));
    }
    for (const reset of RESETS) await expectSame(reset, new Date(now));
  }
});

it.each([
  ["daily", "2026-03-09T03:59:59.999Z", "2026-03-09T04:00:00.000Z"], // the 23 h day ends at EDT midnight
  ["daily", "2026-11-02T04:59:59.999Z", "2026-11-02T05:00:00.000Z"], // the 25 h day ends at EST midnight
  ["weekly", "2026-06-15T03:59:59.999Z", "2026-06-15T04:00:00.000Z"], // Monday
  ["monthly", "2026-07-01T03:59:59.999Z", "2026-07-01T04:00:00.000Z"],
])("starts a new %s period exactly at %s + 1 ms", async (reset, before, after) => {
  add(before, 5);
  expect((await check(reset, new Date(before))).cost).toBeCloseTo(5, 9);
  expect((await check(reset, new Date(after))).cost).toBeCloseTo(0, 9);
  add(after, 2);
  expect((await check(reset, new Date(after))).cost).toBeCloseTo(2, 9);
});

it("follows a server timezone change", async () => {
  const now = new Date("2026-06-10T12:00:00Z");
  add("2026-06-10T02:00:00Z", 1);
  expect((await check("daily", now)).cost).toBeCloseTo(0, 9);
  process.env.TZ = "UTC";
  try { expect((await check("daily", now)).cost).toBeCloseTo(1, 9); } finally { process.env.TZ = "America/New_York"; }
});

it("sees rows, re-priced rows and deletions from another process", async () => {
  for (let i = 0; i < 5; i++) add(Date.now(), 1);
  await check();
  other.prepare(INSERT).run(new Date().toISOString(), key, 1, 1, 3);
  expect((await check()).cost).toBeCloseTo(8, 9);
  add(Date.now(), 1);
  expect((await check()).cost).toBeCloseTo(9, 9);
  other.prepare(`UPDATE usageHistory SET cost = 10 WHERE apiKey = ?`).run(key);
  expect((await check()).cost).toBeCloseTo(70, 9);
  other.prepare(`DELETE FROM usageHistory WHERE apiKey = ?`).run(key);
  expect((await check()).cost).toBeCloseTo(0, 9);
});

it("re-sums when ids go backwards or the adapter is replaced", async () => {
  for (let i = 0; i < 5; i++) add(Date.now(), 1);
  await check();
  db.run(`DELETE FROM usageHistory WHERE id > (SELECT MAX(id) - 2 FROM usageHistory)`);
  expect((await check()).cost).toBeCloseTo(3, 9);

  const swapped = { ...db, get: (sql, p) => (/SUM\(cost\)/.test(sql) ? { cost: 77, tokens: 5, rows: 1 } : db.get(sql, p)) };
  delete swapped.keyPeriodTotals;
  global._dbAdapter.instance = swapped;
  try { expect((await check()).cost).toBeCloseTo(77, 9); } finally { global._dbAdapter.instance = db; }
});

it("blocks on the very next request, at exactly the limit, also after limit edits", async () => {
  const created = await repo.createApiKey("limited", "machine", { limit: { type: "usd", value: 1, reset: "daily" } });
  key = created.key;
  const request = () => access.getKeyAccessContext(new Request("http://localhost/v1/chat/completions", { headers: { authorization: `Bearer ${key}` } }));
  const save = (tokens) => usage.saveRequestUsage({ provider: "p", model: "m", connectionId: "c", apiKey: key, endpoint: "/v1/x", tokens: { prompt_tokens: tokens, completion_tokens: 0 } });
  // 10 x $0.1 is $1 for SUM(); plain float addition stops at 0.9999999999999999.
  for (let i = 0; i < 10; i++) {
    expect(await request()).toBeNull();
    add(Date.now(), 0.1);
  }
  const both = await Promise.all([request(), request()]);
  expect(both.map((c) => c?.denied?.status)).toEqual([429, 429]);

  await repo.updateApiKey(created.id, { limit: { type: "usd", value: 1.5, reset: "never" } });
  expect(await request()).toBeNull();
  add("2020-01-01T00:00:00Z", 0.5);
  expect((await request()).denied.status).toBe(429);
  await repo.updateApiKey(created.id, { limit: { type: "usd", value: 1.5, reset: "monthly" } });
  expect(await request()).toBeNull();

  // Tokens: 11 rows x 10 so far, 100 of them this month.
  await repo.updateApiKey(created.id, { limit: { type: "tokens", value: 150, reset: "monthly" } });
  await save(49);
  expect(await request()).toBeNull();
  await save(1);
  expect((await request()).denied.status).toBe(429);

  // Same key string deleted and re-created: its history still counts, as before.
  await repo.deleteApiKey(created.id);
  expect(await request()).toBeNull();
  db.run(`INSERT INTO apiKeys(id, key, name, isActive, createdAt, limitType, limitValue, limitReset) VALUES('again', ?, 'again', 1, '2026', 'tokens', 150, 'monthly')`, [key]);
  expect((await request()).denied.status).toBe(429);
});
