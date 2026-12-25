import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { isKeyExpired, limitPeriodBounds } from "@/shared/utils/keyLimits.js";

function limitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    limit: limitFromColumns(row),
    expiresAt: row.expiresAt || null,
  };
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, limits = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    note: null,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    limit: limits.limit || null,
    expiresAt: limits.expiresAt || null,
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, note, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow, apiKey.note,
      ...limitToColumns(apiKey.limit), apiKey.expiresAt]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, note = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, merged.note || null,
        ...limitToColumns(merged.limit), merged.expiresAt || null, id]
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive, expiresAt FROM apiKeys WHERE key = ?`, [key]);
  if (!row || isKeyExpired(row)) return false;
  return row.isActive === 1 || row.isActive === true;
}

/**
 * Spend of `key` in its limit's current reset period: { cost, tokens }.
 *
 * Runs on every request of a limited key, so the total is kept in memory and only
 * rows added since the last check are summed. It is re-summed from usageHistory
 * when the period changes, when another connection wrote to the DB (data_version:
 * second process, restore, scripts/backfill-usage-cost.mjs re-pricing old rows),
 * when ids went backwards, or when that reads fewer rows than catching up.
 * Limit: an UPDATE of cost/tokens or a DELETE in usageHistory through THIS
 * connection is not noticed; nothing does that today.
 */
export async function getApiKeyPeriodUsage(key, reset, now = new Date()) {
  const db = await getAdapter();
  const start = limitPeriodBounds(reset, now).start?.toISOString() || "";
  // Read the version first: a foreign commit after this line forces a re-sum next time.
  const version = db.get(`PRAGMA data_version`).data_version;
  const maxId = db.get(`SELECT MAX(id) AS id FROM usageHistory`).id || 0;
  // On the adapter: shared by all route bundles, gone when the adapter is replaced.
  const totals = (db.keyPeriodTotals ||= new Map());
  let total = totals.get(key);
  const added = total ? maxId - total.maxId : -1;
  const reuse = added >= 0 && added <= total.rows && total.start === start && total.version === version;
  if (!reuse || added > 0) {
    // "+" keeps SQLite on the id range instead of the key's whole index range.
    const row = db.get(
      `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens, COUNT(*) AS rows
       FROM usageHistory WHERE ${reuse ? "id > ? AND +apiKey = ? AND +timestamp >= ?" : "apiKey = ? AND timestamp >= ?"}`,
      reuse ? [total.maxId, key, start] : [key, start]
    );
    // Float adds can land just under a limit that SUM() reaches exactly (10 x $0.1), so
    // each catch-up rounds up by 2 ulp: never below SUM(), above it by under 1e-15 of the total.
    total = reuse
      ? { ...total, maxId, cost: (total.cost + row.cost) * (1 + 2 * Number.EPSILON), tokens: total.tokens + row.tokens, rows: total.rows + row.rows }
      : { ...row, start, version, maxId };
    totals.set(key, total);
  }
  return { cost: total.cost, tokens: total.tokens };
}
