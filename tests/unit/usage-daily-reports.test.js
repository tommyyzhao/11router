import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "usage-daily-"));
const saved = { DATA_DIR: process.env.DATA_DIR, TZ: process.env.TZ };
let db, repo;

// US clocks fall back on 2026-11-01, inside the 7d window.
const NOW = new Date("2026-11-05T17:30:00.000Z");
const HOUR = 3600000;
const KEYS = [["a", "Team", "plain"], ["b", "x|y", "se|cr|et"], ["c", "dup", "dup"], ["d", "dup", " dup "], ["e", "Idle", "unused"]];
const conn = "conn-1";

beforeAll(async () => {
  process.env.DATA_DIR = dir;
  process.env.TZ = "America/New_York";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  repo = await import("@/lib/db/repos/usageRepo.js");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  for (const [id, name, key] of KEYS) {
    db.run(`INSERT INTO apiKeys(id, key, name, createdAt) VALUES(?, ?, ?, ?)`, [id, key, name, id]);
  }
  // Both sides of every window edge and local midnight, plus deleted-key and keyless traffic.
  const ages = [0, 1, 17, 23.9, 24.1, 7 * 24 - 0.01, 7 * 24 + 0.01, 30 * 24 - 0.01, 30 * 24 + 0.01, 80 * 24];
  for (let h = 2; h < 9 * 24; h += 5) ages.push(h);
  const keys = [...KEYS.slice(0, 4).map((k) => k[2]), "deleted-key", null];
  let n = 0;
  for (const age of ages) {
    for (const apiKey of keys) {
      n++;
      await repo.saveRequestUsage({
        timestamp: new Date(NOW - age * HOUR - n).toISOString(), apiKey,
        provider: n % 2 ? "openai" : "claude", model: `m${n % 3}`, connectionId: n % 4 ? conn : "conn-2",
        tokens: { prompt_tokens: n, completion_tokens: 2 * n },
      });
    }
  }
  // Old rows outside every window: makes conn a busy connection, which reads daily totals.
  db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
    INSERT INTO usageHistory(timestamp, connectionId, promptTokens, completionTokens, cost)
    SELECT '2000-01-01T00:00:00.000Z', ?, 0, 0, 0 FROM n`, [conn]);
  db.run(`UPDATE usageHistory SET cost = promptTokens / 1000.0`);
  for (const { dateKey, data } of db.all(`SELECT * FROM usageDaily`)) {
    const day = JSON.parse(data);
    for (const bucket of [day.byApiKey, day.byAccount]) {
      for (const e of Object.values(bucket)) e.cost = e.promptTokens / 1000;
    }
    db.run(`UPDATE usageDaily SET data = ? WHERE dateKey = ?`, [JSON.stringify(day), dateKey]);
  }
});

afterAll(() => {
  db?.close?.();
  vi.useRealTimers();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

// The row scans these reports replaced.
const SUMS = `COUNT(h.id) AS requests, COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
  COALESCE(SUM(h.completionTokens), 0) AS completionTokens, COALESCE(SUM(h.cost), 0) AS cost`;
const since = (period) => {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - 24 * HOUR).toISOString();
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period] + 1);
  return d.toISOString();
};
const scanKeys = (period) => db.all(`SELECT k.id AS keyId, k.name AS keyName, ${SUMS}, MAX(h.timestamp) AS lastUsed
  FROM apiKeys k LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
  GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`, [since(period)]);
const scanSpend = (days, id) => db.get(`SELECT ${SUMS} FROM usageHistory h WHERE connectionId = ? AND timestamp >= ?`,
  [id, new Date(Date.now() - days * 24 * HOUR).toISOString()]);
const rounded = (rows) => JSON.parse(JSON.stringify(rows, (k, v) => (k === "cost" ? +v.toFixed(6) : v)));

async function expectSameAsScan() {
  for (const period of ["today", "24h", "7d", "30d", "60d", "all"]) {
    const expected = rounded(scanKeys(period));
    expect(rounded(await repo.getKeyUsage(period)), period).toEqual(expected);
    for (const row of expected) expect(rounded(await repo.getKeyUsage(period, row.keyId))).toEqual([row]);
  }
  expect(await repo.getKeyUsage("all", "missing")).toEqual([]);
  for (const id of [conn, "conn-2", "no-traffic"]) {
    expect(rounded(await repo.getLocalSpendForConnection(id)), id)
      .toEqual(rounded({ d7: scanSpend(7, id), d30: scanSpend(30, id) }));
  }
}

it("matches the row scan for every period, across a DST change", async () => {
  expect(scanKeys("all")[1].requests).toBeGreaterThan(0);
  expect(scanKeys("all")[4]).toMatchObject({ requests: 0, lastUsed: null });
  await expectSameAsScan();
});

it("reads whole days from usageDaily, not from history rows", async () => {
  const before = { keys: await repo.getKeyUsage("all"), spend: await repo.getLocalSpendForConnection(conn) };
  db.exec("SAVEPOINT trimmed");
  // Keep each key's newest row for lastUsed; drop other rows from two whole days.
  db.run(`DELETE FROM usageHistory WHERE timestamp >= '2026-11-01T04' AND timestamp < '2026-11-03T05'`);
  expect(await repo.getKeyUsage("all")).toEqual(before.keys);
  expect(await repo.getLocalSpendForConnection(conn)).toEqual(before.spend);
  db.exec("ROLLBACK TO trimmed; RELEASE trimmed");
});

it("counts only retained rows up to a db.json import", async () => {
  // The old store trimmed history but kept its daily totals.
  db.run(`INSERT INTO _meta(key, value) VALUES('migratedAt', '2026-11-03T12:00:00.000Z')`);
  db.run(`DELETE FROM usageHistory WHERE timestamp > '2001' AND timestamp < '2026-11-02' AND id % 2 = 0`);
  await expectSameAsScan();
});
