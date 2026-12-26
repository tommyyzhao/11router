// Run from tests on each revision with GATEWAY_BENCH=1. Only synthetic data.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";

async function measure(label, fn) {
  await fn();
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const start = process.cpuUsage();
    await fn();
    const { user, system } = process.cpuUsage(start);
    samples.push((user + system) / 1000);
  }
  console.log(label, samples.sort((a, b) => a - b)[2], "median CPU ms");
}

it.skipIf(!process.env.GATEWAY_BENCH)("measures isolated gateway work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-bench-"));
  vi.stubEnv("DATA_DIR", dir);
  const clients = [];
  try {
    const db = await import("@/lib/db/index.js");
    const { writeThinking } = await import("@/lib/db/repos/thinkingRepo.js");
    const logger = await import("@/sse/utils/logger.js");
    const stats = await import("@/app/api/usage/stats/route.js");
    const stream = await import("@/app/api/usage/stream/route.js");
    await db.initDb();
    const adapter = global._dbAdapter.instance;
    adapter.run(`WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<30000)
      INSERT INTO thinkingCache SELECT 'r'||i,'test',?+i,128,'x' FROM s`, [Date.now()+3600000]);
    let seq = 0;
    await measure("full replay cache write", () => {
      expect(writeThinking([{ kind: "test", id: "a"+seq++, value: "x" }])).toBe(true);
    });
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const start = process.cpuUsage();
    for (let i = 0; i < 1000; i++) logger.line("x","x","x");
    const { user, system } = process.cpuUsage(start);
    spy.mockRestore();
    console.log("1000 log lines", (user+system)/1000, "CPU ms");
    const now = new Date().toISOString();
    adapter.run("INSERT INTO apiKeys(id,key,name,createdAt) VALUES ('a','test','test',?)", [now]);
    await db.saveRequestUsage({ provider: "openai", model: "m1", connectionId: "conn", apiKey: "test",
      endpoint: "/chat", tokens: { prompt_tokens: 11, completion_tokens: 5 } });
    clearTimeout(global._statsEmitTimers.update);
    // Deliberately hold daily rollup cardinality constant while growing raw history.
    adapter.run(`WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<38000)
      INSERT INTO usageHistory(timestamp,provider,model,connectionId,apiKey,endpoint,promptTokens,completionTokens,cost,tokens)
      SELECT ?, 'openai','m'||(i%10),'conn','test','/chat',11,5,0,'{"prompt_tokens":11,"completion_tokens":5}' FROM s`,
      [new Date(Date.now()-3600000).toISOString()]);
    await measure("7d", () => db.getUsageStats("7d"));
    await measure("one key all time", async () => {
      expect((await db.getUsageStats("all","a")).totalRequests).toBe(38001);
    });
    await measure("24h dashboard", async () => {
      const response = await stats.GET(new Request("http://localhost/api/usage/stats?period=24h"));
      const result = await response.json();
      const chart = result.chartData ?? await db.getChartData("24h");
      expect(chart.reduce((n, b) => n + b.requests, 0)).toBe(38001);
    });
    for (let i = 0; i < 20; i++) {
      const client = new AbortController();
      clients.push(client);
      const response = await stream.GET(new Request("http://localhost/api/usage/stream", { signal: client.signal }));
      const reader = response.body.getReader();
      await reader.read();
      await reader.read();
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(db.statsEmitter.listenerCount("update")).toBe(20);
    let reads = 0;
    const all = adapter.all;
    adapter.all = (sql, params) => {
      if (sql.includes("LIMIT 100")) reads++;
      return all(sql, params);
    };
    db.statsEmitter.emit("update");
    await new Promise(resolve => setImmediate(resolve));
    console.log("history reads per 20 tabs", reads);
  } finally {
    for (const client of clients) client.abort();
    for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
    global._dbAdapter?.instance?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);
