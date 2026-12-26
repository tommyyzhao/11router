// Run from tests with USAGE_SCALE=1. The timer measures event-loop gaps, not HTTP latency.
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";

import { GET as stats } from "@/app/api/usage/stats/route";

vi.mock("@/lib/usageDb", () => import("@/lib/db/repos/usageRepo.js"));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => adapter,
}));
const adapter = {
    all(sql, params = []) {
      const t = performance.now();
      const rows = db.prepare(sql).all(...params);
      const name = sql.includes("LIMIT 100") ? "recent" : "other";
      timings[name] += performance.now() - t;
      return rows;
    },
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    transaction: fn => fn(),
};
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeys: () => db.prepare("SELECT * FROM apiKeys").all(),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: () => [] }));
vi.mock("@/lib/db/repos/nodesRepo.js", () => ({ getProviderNodes: () => [] }));

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());
db.exec(`
  CREATE TABLE apiKeys(id TEXT, name TEXT, key TEXT, createdAt TEXT);
  INSERT INTO apiKeys VALUES ('a','Team','secret-key-one','1'), ('b','Team','secret-key-two','2'), ('c','Idle','unused','3');
  CREATE TABLE usageHistory(id INTEGER PRIMARY KEY, apiKey TEXT, timestamp TEXT, model TEXT,
    provider TEXT, connectionId TEXT, endpoint TEXT, promptTokens INTEGER, completionTokens INTEGER,
    cost REAL, tokens TEXT, status TEXT);
  CREATE TABLE usageReport(id INTEGER PRIMARY KEY, keyHash TEXT, throughId INTEGER, data TEXT);
  CREATE TABLE usageDaily(dateKey TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE _meta(key TEXT PRIMARY KEY, value TEXT);
`);
const timings = { recent: 0, other: 0 };
it.skipIf(!process.env.USAGE_SCALE)("synthetic largest key", async () => {
 db.exec(`WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<1697015)
 INSERT INTO usageHistory SELECT i,'secret-key-one','2000-01-01T10:00:00.000Z','m'||(i%10),'provider','conn','/chat',10,2,0.25,'{"prompt_tokens":10,"completion_tokens":2}', 'ok' FROM s;
 CREATE INDEX idx_uh_key_ts ON usageHistory(apiKey,timestamp);`)
 for (const phase of ["first", "repeat", "append", "restart", "unused"]) {
   const keyId = phase === "unused" ? "c" : "a";
   if (phase === "append") db.exec("INSERT INTO usageHistory SELECT 1697016,apiKey,timestamp,model,provider,connectionId,endpoint,promptTokens,completionTokens,cost,tokens,status FROM usageHistory WHERE id=1");
   if (phase === "restart") delete adapter.lastKeyReport;
   timings.recent = timings.other = 0;
   const start = performance.now();
   let last = start, longest = 0;
   const pulse = () => {
     const now = performance.now();
     longest = Math.max(longest, now - last);
     last = now;
   };
   const timer = setInterval(pulse, 1);
   try {
     const data = await (await stats(new Request("http://localhost/?period=all&keyId=" + keyId))).json();
     pulse();
     console.log({ phase, keyId, ms: last - start, longest, ...timings });
     expect(data.totalRequests).toBe(keyId === "c" ? 0 : phase === "append" || phase === "restart" ? 1697016 : 1697015);
   } finally {
     clearInterval(timer);
   }
 }
}, 120000);
