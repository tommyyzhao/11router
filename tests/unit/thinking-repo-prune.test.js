// thinkingRepo prune: row-cap-only overflow evicts the oldest rows directly (no window scan);
// byte overflow keeps the newest-first running-sum eviction; expired rows always go first.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { getAdapter } from "../../src/lib/db/driver.js";

const tempDir = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-thinking-prune-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubGlobal("_dbAdapter", undefined);
  return dir;
});
let db;
beforeAll(async () => {
  const { DATA_DIR } = await import("../../src/lib/dataDir.js");
  expect(DATA_DIR).toBe(tempDir);
  db = await getAdapter();
});
afterAll(async () => {
  db?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const fs = await import("node:fs");
  fs.rmSync(tempDir, { recursive: true, force: true });
});

import { THINKING_LIMITS } from "../../open-sse/config/runtimeConfig.js";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";

const { maxRows: MAX_ROWS, maxBytes: MAX_BYTES, maxSqlJsBytes: MAX_SQLJS_BYTES } = THINKING_LIMITS;
const BYTE_LIMIT = db => (db.driver === "sql.js" ? MAX_SQLJS_BYTES : MAX_BYTES);
const NOW = () => Date.now();
const TTL_FUTURE = 60 * 60 * 1000;

// Bulk-insert n rows as keys `${prefix}${i}`; expiresAt = base + floor(i / tieSize) so rows tie in pairs.
function insertRows({ prefix = "r", n, base, tieSize = 1, sizeBytes = 10 }) {
  db.run(`WITH RECURSIVE s(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM s WHERE i < ?)
    INSERT INTO thinkingCache(key, kind, expiresAt, sizeBytes, payload)
    SELECT ? || i, 'test', ? + (i / ?), ?, 'x' FROM s`, [n - 1, prefix, base, tieSize, sizeBytes]);
}
const exists = key => !!db.get("SELECT 1 AS x FROM thinkingCache WHERE key = ?", [key]);
const keys = () => db.all("SELECT key FROM thinkingCache ORDER BY rowid").map(r => r.key);

describe("thinkingRepo prune", () => {
  beforeEach(() => { db.run("DELETE FROM thinkingCache"); });

  it("row-cap-only overflow evicts exactly the oldest rows, breaking expiry ties by insertion order", () => {
    const base = NOW() + TTL_FUTURE;
    // MAX_ROWS + 2 live rows in tied pairs, plus one already-expired row.
    insertRows({ n: MAX_ROWS + 2, base, tieSize: 2 });
    db.run("INSERT INTO thinkingCache(key, kind, expiresAt, sizeBytes, payload) VALUES('expired', 'test', 1, 10, 'x')");

    expect(writeThinking([{ kind: "test", id: "new", value: { ok: true } }])).toBe(true);

    expect(db.get("SELECT COUNT(*) AS n FROM thinkingCache").n).toBe(MAX_ROWS);
    expect(exists("expired")).toBe(false);
    // Oldest three live rows (r0, r1 tie at base; r2 is the lower-rowid half of the next tie) are gone.
    expect([exists("r0"), exists("r1"), exists("r2")]).toEqual([false, false, false]);
    expect(exists("r3")).toBe(true);
    expect(readThinking("test", "new")).toEqual({ ok: true });
  });

  it("does not evict anything when at or under the row cap and under the byte cap", () => {
    insertRows({ n: MAX_ROWS - 1, base: NOW() + TTL_FUTURE });
    writeThinking([{ kind: "test", id: "new", value: { ok: true } }]);
    expect(db.get("SELECT COUNT(*) AS n FROM thinkingCache").n).toBe(MAX_ROWS);
    expect(exists("r0")).toBe(true);
  });

  it("byte overflow keeps the newest rows whose running size fits the cap", () => {
    const limit = BYTE_LIMIT(db);
    const base = NOW() + TTL_FUTURE;
    // 8 rows of limit/4 bytes each: twice the cap. Newest first, only 3 fit with the new row's
    // tiny size; the fourth-newest pushes the running sum past the cap.
    insertRows({ n: 8, base, sizeBytes: limit / 4 });

    writeThinking([{ kind: "test", id: "new", value: { ok: true } }]);

    const remaining = keys();
    expect(remaining).toHaveLength(4);
    expect(remaining.slice(0, 3)).toEqual(["r5", "r6", "r7"]);
    expect(readThinking("test", "new")).toEqual({ ok: true });
    const total = db.get("SELECT SUM(sizeBytes) AS bytes FROM thinkingCache").bytes;
    expect(total).toBeLessThanOrEqual(limit);
  });
});

it("does not reuse the byte estimate after a different connection writes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { DATA_FILE } = await import("../../src/lib/db/paths.js");
  db.run("DELETE FROM thinkingCache");
  expect(writeThinking([{ kind: "test", id: "warm", value: "small" }])).toBe(true);
  const external = new DatabaseSync(DATA_FILE);
  try {
    external.prepare("INSERT INTO thinkingCache VALUES ('external','test',?,?, 'x')")
      .run(Date.now() + TTL_FUTURE, MAX_BYTES);
  } finally {
    external.close();
  }
  expect(writeThinking([{ kind: "test", id: "later", value: "small" }])).toBe(true);
  expect(exists("external")).toBe(false);
  expect(readThinking("test", "later")).toBe("small");
});
