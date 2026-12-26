import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
let db;
let adapter;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-filtered-tokens-"));
  vi.stubEnv("DATA_DIR", tempDir);
  vi.stubGlobal("_dbAdapter", undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
});

afterEach(() => {
  global._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("filtered usage aggregation", () => {
  it("preserves legacy token fallbacks and aggregates matching dimensions", async () => {
    const insert = (timestamp, tokens, prompt, completion) => adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, tokens)
       VALUES (?, 'provider', 'model', 'account', 'key', '/chat', ?, ?, 0.25, ?)`,
      [timestamp, prompt, completion, tokens],
    );
    const midday = new Date();
    midday.setHours(12, 0, 0, 0);
    const now = midday.getTime();
    insert(new Date(now - 3000).toISOString(), JSON.stringify({ prompt_tokens: 0, input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3 }), 99, 99);
    insert(new Date(now - 2000).toISOString(), JSON.stringify({ prompt_tokens: 7, completion_tokens: 2, cached_tokens: 1 }), 99, 99);
    insert(new Date(now - 1000).toISOString(), "{invalid", 5, 6);
    insert(new Date(now - 2 * 86400000).toISOString(), "{}", 1000, 1000);

    for (const period of ["today", "24h"]) {
      const stats = await db.getUsageStats(period);
      expect(stats).toMatchObject({ totalRequests: 3, totalPromptTokens: 22, totalCompletionTokens: 12, totalCachedTokens: 4, totalCost: 0.75 });
      for (const group of [stats.byProvider, stats.byModel, stats.byAccount, stats.byApiKey, stats.byEndpoint]) {
        expect(Object.values(group)).toHaveLength(1);
        expect(Object.values(group)[0]).toMatchObject({ requests: 3, promptTokens: 22, completionTokens: 12, cachedTokens: 4, cost: 0.75 });
      }
    }
  });
});

it("pages old busy keys across gaps, yields, and invalidates snapshots on local and external writes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  adapter.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES ('a','busy','A','2026-01-01')");
  adapter.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<9000)
    INSERT INTO usageHistory(id, timestamp, apiKey, model, provider, promptTokens, completionTokens, tokens, cost)
    SELECT i*2, '2026-01-01T00:00:00.000Z', 'busy', 'm', 'p', 10, 2,
      '{"prompt_tokens":10,"completion_tokens":2,"cached_tokens":1}', 0.25 FROM seq`);
  adapter.run("INSERT INTO usageHistory(id, timestamp, apiKey, model, provider) VALUES (900000,'2026-01-01','other','secret','p')");
  const all = adapter.all;
  let batches = 0;
  adapter.all = (sql, params) => {
    if (sql.includes("id BETWEEN") && sql.includes("GROUP BY")) {
      batches++;
      if (batches === 1) setImmediate(() => {
        adapter.run("INSERT INTO usageHistory(timestamp,apiKey,model,provider,promptTokens,tokens) VALUES ('2026-02-01','busy','m','p',5,'{}')");
      });
    }
    return all(sql, params);
  };
  const report = () => db.getUsageStats("all", "a");
  const initial = await report();
  expect(initial).toMatchObject({ totalRequests: 9000, totalPromptTokens: 90000, totalCost: 2250, totalCachedTokens: 9000 });
  expect(initial.recentRequests[0].model).toBe("m");
  expect(batches).toBeGreaterThan(1);
  expect((await report()).totalRequests).toBe(9001);
  const count = batches;
  expect((await report()).totalPromptTokens).toBe(90005);
  expect(batches).toBe(count);
  const external = new DatabaseSync(path.join(tempDir, "db/data.sqlite"));
  try {
    external.exec("UPDATE usageHistory SET cost = 1.25 WHERE id = 2");
  } finally {
    external.close();
  }
  expect((await report()).totalCost).toBe(2251);
  expect(batches).toBeGreaterThan(count);
});

it("reopens a persisted summary, reads only appended ids and discards edited history", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(tempDir, "db/data.sqlite");
  adapter.run("INSERT INTO apiKeys(id,key,name,createdAt) VALUES ('k','private-test-key','K','2026-01-01')");
  adapter.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<8200)
    INSERT INTO usageHistory(id,timestamp,apiKey,model,provider,promptTokens,cost)
    SELECT i*2,'2025-01-01','private-test-key','m','p',10,0.25 FROM seq`);
  const report = () => db.getUsageStats("all", "k");
  expect((await report()).totalRequests).toBe(8200);
  expect(adapter.get("SELECT data FROM usageReport").data).not.toContain("private-test-key");
  adapter.close();
  vi.stubGlobal("_dbAdapter", undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  adapter = global._dbAdapter.instance;
  const starts = [];
  const all = adapter.all;
  adapter.all = (sql, params) => {
    if (sql.includes("id BETWEEN") && sql.includes("GROUP BY")) starts.push(params[0]);
    return all(sql, params);
  };
  expect((await report()).totalCost).toBe(2050);
  expect(starts).toEqual([]);
  adapter.run("INSERT INTO usageHistory(timestamp,apiKey,model,provider,promptTokens) VALUES ('2025-02-01','private-test-key','m','p',7)");
  expect((await report()).totalPromptTokens).toBe(82007);
  expect(starts).toEqual([16401]);
  const external = new DatabaseSync(file);
  try {
    external.exec("INSERT INTO usageHistory(id,timestamp,apiKey,model,provider,promptTokens) VALUES (1,'2024-12-31','private-test-key','m','p',1)");
    expect((await report()).totalPromptTokens).toBe(82008);
    external.exec("DELETE FROM usageHistory WHERE id=2");
    expect((await report()).totalPromptTokens).toBe(81998);
  } finally {
    external.close();
  }
});
