// USAGE_WRITE_BENCH=1 from tests. Compare the normal completed-request write path.
import { it, vi, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it.skipIf(!process.env.USAGE_WRITE_BENCH)("measures completed usage writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-writes-"));
  vi.stubEnv("DATA_DIR", dir);
  try {
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    const adapter = global._dbAdapter.instance;
    const samples = [];
    for (let batch = 0; batch < 8; batch++) {
      const start = process.cpuUsage();
      for (let i = 0; i < 200; i++) {
        await db.saveRequestUsage({
          provider: "openai", model: "m" + (i % 10), connectionId: "test", apiKey: "test",
          tokens: { prompt_tokens: 100, completion_tokens: 5 },
          timestamp: new Date(1700000000000 + batch * 200 + i).toISOString(),
        });
      }
      const { user, system } = process.cpuUsage(start);
      if (batch) samples.push((user + system) / 200);
    }
    expect(adapter.get("SELECT COUNT(*) AS n FROM usageHistory").n).toBe(1600);
    console.log("CPU microseconds per completed write", samples.sort((a,b) => a-b));
  } finally {
    for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
    global._dbAdapter?.instance?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
