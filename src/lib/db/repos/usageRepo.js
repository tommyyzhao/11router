import { createHash } from "node:crypto";
import { EventEmitter } from "events";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, setMeta } from "../helpers/metaStore.js";

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

const PENDING_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const ERROR_HIGHLIGHT_MS = 10 * 1000;
const RECENT_REQUEST_LIMIT = 20;
const IMAGE_GENERATION_ENDPOINT = /^\/(?:api\/)?v1\/images\/generations\/?$/;
const CONN_CACHE_TTL_MS = 30 * 1000;
const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._pendingGroups) global._pendingGroups = new Map();
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const pendingGroups = global._pendingGroups;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;

export const statsEmitter = global._statsEmitter;

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

function getLocalDateKey(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addToCounter(target, key, values) {
  if (!target[key]) target[key] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
  target[key].requests += values.requests || 1;
  target[key].promptTokens += values.promptTokens || 0;
  target[key].completionTokens += values.completionTokens || 0;
  target[key].cachedTokens += values.cachedTokens || 0;
  target[key].cost += values.cost || 0;
  if (values.lastUsed && (!target[key].lastUsed || values.lastUsed > target[key].lastUsed)) {
    target[key].lastUsed = values.lastUsed;
    if (values.meta) Object.assign(target[key], values.meta);
  }
}

const recentDay = new WeakMap();

function aggregateEntryToDay(day, entry) {
  const promptTokens = entry.tokens?.prompt_tokens || entry.tokens?.input_tokens || 0;
  const completionTokens = entry.tokens?.completion_tokens || entry.tokens?.output_tokens || 0;
  const cachedTokens = entry.tokens?.cached_tokens || entry.tokens?.cache_read_input_tokens || 0;
  const cost = entry.cost || 0;
  const vals = { promptTokens, completionTokens, cachedTokens, cost, lastUsed: new Date(entry.timestamp).toISOString() };

  day.requests = (day.requests || 0) + 1;
  day.promptTokens = (day.promptTokens || 0) + promptTokens;
  day.completionTokens = (day.completionTokens || 0) + completionTokens;
  day.cachedTokens = (day.cachedTokens || 0) + cachedTokens;
  day.cost = (day.cost || 0) + cost;

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};

  if (entry.provider) addToCounter(day.byProvider, entry.provider, vals);

  const modelKey = entry.provider ? `${entry.model}|${entry.provider}` : entry.model;
  addToCounter(day.byModel, modelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, entry.connectionId, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  const apiKeyVal = entry.apiKey && typeof entry.apiKey === "string" ? entry.apiKey : "local-no-key";
  const akModelKey = `${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byApiKey, akModelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  const epKey = `${endpoint}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byEndpoint, epKey, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections();
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function calculateCost(provider, model, tokens) {
  if (!tokens || !provider || !model) return 0;
  try {
    const { getPricingForModel } = await import("./pricingRepo.js");
    const pricing = await getPricingForModel(provider, model);
    if (!pricing) return 0;

    // Delegate the actual math to the single source of truth (avoids the two
    // copies drifting apart — see open-sse/providers/pricing.js for the
    // cache-inclusive prompt_tokens convention this assumes).
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    return calculateCostFromTokens(tokens, pricing);
  } catch (e) {
    console.error("Error calculating cost:", e);
    return 0;
  }
}

function adjustPending(counts, key, delta) {
  const count = (counts[key] || 0) + delta;
  if (count > 0) counts[key] = count;
  else delete counts[key];
}

export function getActiveProviders() {
  const providers = new Set();
  for (const group of pendingGroups.values()) {
    if (group.provider) providers.add(group.provider);
  }
  return [...providers];
}

export function trackPendingRequest(model, provider, connectionId, started, error = false) {
  const key = JSON.stringify([connectionId, model, provider]);
  let group = pendingGroups.get(key);
  if (!started) {
    // Legacy callers pair start/stop by account and model, not by handle.
    const finish = group?.requests.values().next().value;
    finish?.(error);
    return;
  }

  if (!group) {
    group = { provider, requests: new Set() };
    pendingGroups.set(key, group);
  }
  const modelKey = provider ? `${model} (${provider})` : model;
  const updateCounts = (delta) => {
    adjustPending(pendingRequests.byModel, modelKey, delta);
    if (connectionId) {
      const counts = pendingRequests.byAccount[connectionId] ??= {};
      adjustPending(counts, modelKey, delta);
      if (!Object.keys(counts).length) delete pendingRequests.byAccount[connectionId];
    }
    scheduleStatsEvent("pending");
  };

  const finish = (failed = false) => {
    if (!group.requests.delete(finish)) return;
    clearTimeout(timer);
    if (failed && provider) {
      lastErrorProvider.provider = provider.toLowerCase();
      lastErrorProvider.ts = Date.now();
      clearTimeout(lastErrorProvider.timer);
      lastErrorProvider.timer = setTimeout(() => scheduleStatsEvent("pending"), ERROR_HIGHLIGHT_MS);
      lastErrorProvider.timer.unref?.();
    }
    updateCounts(-1);
    if (!group.requests.size) {
      pendingGroups.delete(key);
      statsEmitter.emit("activity");
    }
  };
  const timer = setTimeout(finish, PENDING_IDLE_TIMEOUT_MS);
  timer.unref?.();
  group.requests.add(finish);
  updateCounts(1);
  if (group.requests.size === 1) statsEmitter.emit("activity");
  return {
    finish,
    touch() {
      if (group.requests.has(finish)) timer.refresh?.();
    },
  };
}

export async function getActiveRequests() {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  const recentRequests = await getRecentRequests(await getAdapter());
  const errorProvider = (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "";
  return { activeRequests, recentRequests, errorProvider, pending: pendingRequests };
}

// The last 100 entries are enough for 20 deduplicated ones.
async function getRecentRequests(db, apiKey = null) {
  // The key index orders by timestamp, not insertion id. Avoid sorting a
  // busy key's entire history. For sparse keys the indexed query is cheaper.
  if (apiKey && hasLargeHistory(db, apiKey)) {
    const rows = [];
    let last = db.get("SELECT MAX(id) AS id FROM usageHistory").id;
    while (last != null) {
      const first = last - REPORT_BATCH + 1;
      rows.push(...db.all(
        `SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory
         WHERE id BETWEEN ? AND ? AND +apiKey = ? ORDER BY id DESC LIMIT 100`,
        [first, last, apiKey]
      ));
      if (rows.length >= 100) break;
      await new Promise(resolve => setImmediate(resolve));
      last = db.get("SELECT MAX(id) AS id FROM usageHistory WHERE id < ?", [first]).id;
    }
    return buildRecentRequests(rows.slice(0, 100));
  }
  return buildRecentRequests(db.all(
    `SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory
    ${apiKey ? "WHERE apiKey = ?" : ""} ORDER BY id DESC LIMIT 100`,
    apiKey ? [apiKey] : []
  ));
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const { timestamp, model } = row;
    const provider = row.provider || "";
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    // Distinct image requests often have identical or missing token counts.
    if (!IMAGE_GENERATION_ENDPOINT.test(row.endpoint)) {
      if (promptTokens === 0 && completionTokens === 0) continue;
      const minute = timestamp ? timestamp.slice(0, 16) : "";
      const key = `${model}|${provider}|${promptTokens}|${completionTokens}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }

    recent.push({
      timestamp, model, provider, promptTokens, completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    });
    if (recent.length === RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();

    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    entry.cost = await calculateCost(entry.provider, entry.model, entry.tokens);

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    let inserted = false;

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    // better-sqlite3 is sync → no JS yield mid-transaction → no race in same process.
    db.transaction(() => {
      // Each image completion is already reported once, even when two finish in the same millisecond.
      const existing = !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint) && db.get(
        `SELECT id, endpoint FROM usageHistory
         WHERE timestamp = ?
           AND COALESCE(provider, '') = COALESCE(?, '')
           AND COALESCE(model, '') = COALESCE(?, '')
           AND COALESCE(connectionId, '') = COALESCE(?, '')
           AND COALESCE(apiKey, '') = COALESCE(?, '')
           AND promptTokens = ?
           AND completionTokens = ?
         ORDER BY id DESC LIMIT 1`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null,
          promptTokens, completionTokens,
        ]
      );

      if (existing) {
        if (!existing.endpoint && entry.endpoint) {
          db.run(`UPDATE usageHistory SET endpoint = ? WHERE id = ?`, [entry.endpoint, existing.id]);
        }
        return;
      }

      db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null,
          promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson({}),
        ]
      );

      const dateKey = getLocalDateKey(entry.timestamp);
      const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      // Reuse only the exact JSON read inside this transaction. Another writer
      // or a rollback can change it. Discard before mutating in case a write fails.
      const cached = recentDay.get(db);
      recentDay.delete(db);
      const day = cached && cached.data === row?.data ? cached.day : row ? parseJson(row.data, {}) : {
        requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
        byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
      };
      aggregateEntryToDay(day, entry);
      const data = stringifyJson(day);
      db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, data]);
      if (data.length <= 256 * 1024) recentDay.set(db, { data, day });

      // Atomic counter increment in same transaction
      db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', '1')
              ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`);
      inserted = true;
    });

    if (inserted) {
      scheduleStatsEvent("update", 250);
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens FROM usageHistory ${where} ORDER BY id ASC`, params);

  return rows.map((r) => ({
    timestamp: r.timestamp, provider: r.provider, model: r.model,
    connectionId: r.connectionId, apiKeyMasked: maskApiKey(r.apiKey), endpoint: r.endpoint,
    cost: r.cost, status: r.status, tokens: parseJson(r.tokens, {}),
  }));
}

// Splits a report window: usageDaily supplies the days dated after `after`, history
// rows before `until` supply the rest. Rows are needed for the partial first day of
// a rolling window, and up to a db.json import: its daily totals also count history
// that the old store had already trimmed.
function splitAtDay(db, rowsThrough) {
  const migratedAt = db.get(`SELECT value FROM _meta WHERE key = 'migratedAt'`)?.value || "";
  const last = migratedAt > rowsThrough ? migratedAt : rowsThrough;
  if (!last) return { after: "", until: "" };
  const d = new Date(last);
  return { after: getLocalDateKey(d), until: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).toISOString() };
}

/**
 * Rolling local spend for one connection (quota cards without upstream %).
 * Returns { requests, promptTokens, completionTokens, cost } for 7d and 30d.
 */
export async function getLocalSpendForConnection(connectionId, { days = 30 } = {}) {
  const db = await getAdapter();
  // Reading a quiet connection's rows is cheaper than parsing a month of daily totals.
  // ponytail: fixed cut-off; just above it, very large daily totals can cost more than the rows.
  const busy = db.get(`SELECT 1 FROM usageHistory WHERE connectionId = ? LIMIT 1 OFFSET 10000`, [connectionId]);

  const spend = (windowDays) => {
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const { after, until } = busy ? splitAtDay(db, since) : { after: "9999", until: "9999" };
    // +connectionId: seek the one-day time range, not every row of the connection.
    const r = db.get(
      `SELECT SUM(requests) AS requests, SUM(promptTokens) AS promptTokens,
         SUM(completionTokens) AS completionTokens, SUM(cost) AS cost
       FROM (
         SELECT 1 AS requests, promptTokens, completionTokens, cost FROM usageHistory
         WHERE ${busy ? "+" : ""}connectionId = ? AND timestamp >= ? AND timestamp < ?
         UNION ALL
         SELECT json_extract(e.value, '$.requests'), json_extract(e.value, '$.promptTokens'),
           json_extract(e.value, '$.completionTokens'), json_extract(e.value, '$.cost')
         FROM usageDaily d, json_each(d.data, '$.byAccount') e
         WHERE d.dateKey > ? AND e.key = ?
       )`,
      [connectionId, since, until, after, connectionId],
    );
    return {
      requests: Number(r?.requests) || 0,
      promptTokens: Number(r?.promptTokens) || 0,
      completionTokens: Number(r?.completionTokens) || 0,
      cost: Number(r?.cost) || 0,
    };
  };

  return { d7: spend(7), d30: spend(days) };
}

function loadDaysInRange(adapter, maxDays) {
  if (maxDays == null) {
    return adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`);
  }
  const today = new Date();
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - maxDays + 1);
  const cutoffKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
  return adapter.all(`SELECT dateKey, data FROM usageDaily WHERE dateKey >= ? ORDER BY dateKey ASC`, [cutoffKey]);
}

// Match the dashboard's local calendar days, except for the rolling 24h window.
function usageStart(period) {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
  const days = { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  return start.toISOString();
}

export async function getKeyUsage(period = "7d", keyId = null) {
  const db = await getAdapter();
  // 24h is rolling, and one key seeks its own rows: both stay on history.
  // Keep the time predicate in the join so inactive keys still have a row.
  if (period === "24h" || keyId !== null) {
    return db.all(
      `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
              COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
              COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
              COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
       FROM apiKeys k
       LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
       ${keyId !== null ? "WHERE k.id = ?" : ""}
       GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
      keyId !== null ? [usageStart(period), keyId] : [usageStart(period)]
    );
  }

  const since = usageStart(period);
  const { after, until } = splitAtDay(db, since && new Date(Date.parse(since) - 1).toISOString());
  const totals = new Map();
  // Group by the apiKey field: byApiKey map keys are "key|model|provider" and keys may contain "|".
  const add = ({ apiKey, requests, promptTokens, completionTokens, cost }) => {
    let t = totals.get(apiKey);
    if (!t) totals.set(apiKey, (t = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 }));
    t.requests += requests || 0;
    t.promptTokens += promptTokens || 0;
    t.completionTokens += completionTokens || 0;
    t.cost += cost || 0;
  };
  for (const row of loadDaysInRange(db, { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period])) {
    if (row.dateKey > after) Object.values(parseJson(row.data, {}).byApiKey || {}).forEach(add);
  }
  db.all(
    `SELECT apiKey, COUNT(*) AS requests, SUM(promptTokens) AS promptTokens,
            SUM(completionTokens) AS completionTokens, SUM(cost) AS cost
     FROM usageHistory WHERE apiKey IN (SELECT key FROM apiKeys) AND timestamp >= ? AND timestamp < ?
     GROUP BY apiKey`,
    [since, until]
  ).forEach(add);

  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, k.key,
            (SELECT MAX(timestamp) FROM usageHistory h WHERE h.apiKey = k.key AND h.timestamp >= ?) AS lastUsed
     FROM apiKeys k ORDER BY k.createdAt, k.id`,
    [since]
  ).map(({ keyId, keyName, key, lastUsed }) => ({
    keyId, keyName,
    ...(totals.get(key) || { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 }),
    lastUsed,
  }));
}

const REPORT_BATCH = 4096;
function hasLargeHistory(db, key) {
  return !!db.get("SELECT 1 FROM usageHistory WHERE apiKey = ? LIMIT 1 OFFSET 8192", [key]);
}

// The report is derived data. Keep one bounded prefix and fold only newer
// inserts into it. No raw key is written to the summary.
async function groupedUsage(db, columns, group, key, period, chart) {
  if (!key || period !== "all" || !hasLargeHistory(db, key)) {
    return db.all(
      `${columns} FROM usageHistory WHERE timestamp >= ? ${key ? "AND apiKey = ?" : ""} ${group}`,
      chart ? [chart.end, chart.start, chart.start] : [usageStart(period), ...(key ? [key] : [])]
    );
  }

  const version = db.get("PRAGMA data_version").data_version;
  const changes = db.get("SELECT total_changes() AS n").n;
  const keyHash = createHash("sha256").update(key).digest("hex");
  const saved = db.get("SELECT throughId, data FROM usageReport WHERE keyHash = ?", [keyHash]);
  const previous = saved && parseJson(saved.data, null);
  const through = Array.isArray(previous) ? saved.throughId : null;
  const last = db.get("SELECT MAX(id) AS id FROM usageHistory").id;
  const groupId = row => JSON.stringify([row.provider, row.model, row.connectionId, row.endpoint]);
  const groups = new Map();
  if (through != null) {
    for (const row of previous) groups.set(groupId(row), { ...row, apiKey: key });
    if (through === last) return [...groups.values()];
  }

  // Bound each synchronous read and exclude inserts after the report started.
  let first = through == null ? db.get("SELECT MIN(id) AS id FROM usageHistory").id
    : db.get("SELECT MIN(id) AS id FROM usageHistory WHERE id > ?", [through]).id;
  while (first != null && first <= last) {
    const end = Math.min(first + REPORT_BATCH - 1, last);
    const batch = db.all(
      `${columns} FROM usageHistory WHERE id BETWEEN ? AND ? AND +apiKey = ? AND +timestamp >= '' ${group}`,
      [first, end, key]
    );
    for (const row of batch) {
      const id = groupId(row);
      const prior = groups.get(id);
      if (!prior) groups.set(id, row);
      else {
        for (const field of ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"]) {
          prior[field] += row[field];
        }
        if (row.timestamp > prior.timestamp) prior.timestamp = row.timestamp;
      }
    }
    if (end === last) break;
    await new Promise(resolve => setImmediate(resolve));
    first = db.get("SELECT MIN(id) AS id FROM usageHistory WHERE id > ?", [end]).id;
  }
  const rows = [...groups.values()];
  if (rows.length <= 512 && last != null) {
    const data = JSON.stringify(rows.map(({ apiKey, ...row }) => row));
    if (data.length <= 256 * 1024) {
      // Never publish a mixed snapshot if a writer ran while we yielded.
      // Cache writes are optional (e.g. read-only or busy databases).
      try {
        db.transaction(() => {
          if (db.get("PRAGMA data_version").data_version !== version ||
              db.get("SELECT total_changes() AS n").n !== changes) return;
          db.run("INSERT OR REPLACE INTO usageReport(id, keyHash, throughId, data) VALUES (1, ?, ?, ?)",
            [keyHash, last, data]);
        });
      } catch { /* The next request can recompute the report. */ }
    }
  }
  return rows;
}

export async function getUsageStats(period = "all", keyId = null, includeChart = false) {
  const db = await getAdapter();

  const [{ getProviderConnections }, { getApiKeys }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./apiKeysRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections(); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  let allApiKeys = [];
  try { allApiKeys = await getApiKeys(); } catch (error) {
    if (keyId !== null) throw error;
  }
  const apiKeyMap = {};
  for (const k of allApiKeys) {
    if (k.key) apiKeyMap[k.key.trim()] = { name: k.name, id: k.id, createdAt: k.createdAt };
  }

  const selected = keyId === null ? null : allApiKeys.find((k) => k.id === keyId);
  if (keyId !== null && !selected?.key) return null;
  const keyParams = selected ? [selected.key] : [];
  // Live pending/error state is global and cannot be attributed to one key.
  const pending = selected ? { byAccount: {}, byModel: {} } : pendingRequests;

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
    last10Minutes: [],
    pending,
    activeRequests: [],
    recentRequests: await getRecentRequests(db, selected?.key),
    errorProvider: !selected && (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "",
  };

  // Active requests
  for (const [connectionId, models] of Object.entries(pending.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ? ${selected ? "AND apiKey = ?" : ""}`,
    [tenMinutesAgo.toISOString(), now.toISOString(), ...keyParams]
  );
  for (const r of recent10) {
    const tt = new Date(r.timestamp).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  const useDailySummary = !selected && period !== "24h" && period !== "today";

  if (useDailySummary) {
    const periodDays = { "7d": 7, "30d": 30, "60d": 60 };
    const maxDays = periodDays[period] || null;
    const dayRows = loadDaysInRange(db, maxDays);

    // Days are ascending. Legacy aggregates only know the local calendar date.
    for (const dr of dayRows) {
      const dateKey = dr.dateKey;
      const day = parseJson(dr.data, {});
      stats.totalPromptTokens += day.promptTokens || 0;
      stats.totalCompletionTokens += day.completionTokens || 0;
      stats.totalCachedTokens += day.cachedTokens || 0;
      stats.totalCost += day.cost || 0;

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
        stats.byProvider[prov].requests += p.requests || 0;
        stats.byProvider[prov].promptTokens += p.promptTokens || 0;
        stats.byProvider[prov].completionTokens += p.completionTokens || 0;
        stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
        stats.byProvider[prov].cost += p.cost || 0;
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        stats.byModel[statsKey].lastUsed = m.lastUsed || dateKey;
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        stats.byAccount[accountKey].lastUsed = a.lastUsed || dateKey;
      }

      for (const [akKey, ak] of Object.entries(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || (apiKeyVal ? (apiKeyMasked || apiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
        const apiKeyKey = apiKeyMasked || "local-no-key";
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        stats.byApiKey[akKey].lastUsed = ak.lastUsed || dateKey;
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        stats.byEndpoint[epKey].lastUsed = ep.lastUsed || dateKey;
      }
    }

  } else {
    // Daily totals do not preserve the connection and endpoint for each key.
    // Aggregate equal dimensions in SQLite so memory scales with distinct groups,
    // not the number of requests. Invalid legacy token JSON behaves like {}.
    const tokenJson = "CASE WHEN json_valid(tokens) THEN tokens ELSE '{}' END";
    const value = (field) => `json_extract(${tokenJson}, '$.${field}')`;
    const chart = includeChart && !selected ? hourlyChart(period, now.getTime()) : null;
    if (chart) stats.chartData = chart.buckets;
    const columns =
      `SELECT MAX(timestamp) AS timestamp, provider, model, connectionId, apiKey, endpoint,
              ${chart ? HOUR_COLUMNS + "," : ""}
              COUNT(*) AS requests,
              SUM(COALESCE(NULLIF(${value("prompt_tokens")}, 0), NULLIF(${value("input_tokens")}, 0), promptTokens, 0)) AS promptTokens,
              SUM(COALESCE(NULLIF(${value("completion_tokens")}, 0), NULLIF(${value("output_tokens")}, 0), completionTokens, 0)) AS completionTokens,
              SUM(COALESCE(NULLIF(${value("cached_tokens")}, 0), NULLIF(${value("cache_read_input_tokens")}, 0), 0)) AS cachedTokens,
              SUM(COALESCE(cost, 0)) AS cost`;
    const group = `GROUP BY provider, model, connectionId, apiKey, endpoint${chart ? ", bucket" : ""}`;
    const rows = await groupedUsage(db, columns, group, selected?.key, period, chart);

    for (const r of rows) {
      if (chart) addHour(chart.buckets, r);
      const { promptTokens, completionTokens, cachedTokens } = r;
      const entryCost = r.cost || 0;
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;

      stats.totalPromptTokens += promptTokens;
      stats.totalCompletionTokens += completionTokens;
      stats.totalCachedTokens += cachedTokens;
      stats.totalCost += entryCost;

      if (!stats.byProvider[r.provider]) stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
      stats.byProvider[r.provider].requests += r.requests;
      stats.byProvider[r.provider].promptTokens += promptTokens;
      stats.byProvider[r.provider].completionTokens += completionTokens;
      stats.byProvider[r.provider].cachedTokens += cachedTokens;
      stats.byProvider[r.provider].cost += entryCost;

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      stats.byModel[modelKey].requests += r.requests;
      stats.byModel[modelKey].promptTokens += promptTokens;
      stats.byModel[modelKey].completionTokens += completionTokens;
      stats.byModel[modelKey].cachedTokens += cachedTokens;
      stats.byModel[modelKey].cost += entryCost;
      if (new Date(r.timestamp) > new Date(stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = r.timestamp;

      if (r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.timestamp };
        }
        stats.byAccount[accountKey].requests += r.requests;
        stats.byAccount[accountKey].promptTokens += promptTokens;
        stats.byAccount[accountKey].completionTokens += completionTokens;
        stats.byAccount[accountKey].cachedTokens += cachedTokens;
        stats.byAccount[accountKey].cost += entryCost;
        if (new Date(r.timestamp) > new Date(stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = r.timestamp;
      }

      if (r.apiKey && typeof r.apiKey === "string") {
        const apiKeyVal = r.apiKey.trim();
        const keyInfo = apiKeyMap[apiKeyVal];
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || apiKeyMasked || r.apiKey.slice(0, 8) + "...";
        // Filtered reports use the public ID. Preserve legacy buckets otherwise.
        const akKey = `${selected?.id ?? r.apiKey}|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey: apiKeyMasked, lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey[akKey];
        ake.requests += r.requests; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      } else {
        if (!stats.byApiKey["local-no-key"]) {
          stats.byApiKey["local-no-key"] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey["local-no-key"];
        ake.requests += r.requests; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      }

      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      const epe = stats.byEndpoint[epKey];
      epe.requests += r.requests; epe.promptTokens += promptTokens; epe.completionTokens += completionTokens; epe.cachedTokens += cachedTokens; epe.cost += entryCost;
      if (new Date(r.timestamp) > new Date(epe.lastUsed)) epe.lastUsed = r.timestamp;
    }
  }

  stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
  return stats;
}

// Round to milliseconds before dividing. SQLite Julian days can place an
// exact hour just below the boundary. The rolling window includes its endpoint.
const HOUR_COLUMNS = `CASE WHEN timestamp <= ? THEN
  MIN(23, CAST(ROUND((julianday(timestamp) - julianday(?)) * 86400000) / 3600000 AS INTEGER))
  END AS bucket, SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS chartTokens`;

function hourlyChart(period, now) {
  const start = period === "today" ? new Date(now).setHours(0, 0, 0, 0) : now - 86400000;
  const end = period === "today" ? start + 86400000 - 1 : now;
  const format = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    buckets: Array.from({ length: 24 }, (_, i) => ({
      label: format.format(start + i * 3600000), tokens: 0, cost: 0, requests: 0,
    })),
  };
}

function addHour(buckets, row) {
  const bucket = buckets[row.bucket];
  if (!bucket) return;
  bucket.requests += row.requests;
  bucket.tokens += row.chartTokens;
  bucket.cost += row.cost;
}

export async function getChartData(period = "7d") {
  const db = await getAdapter();
  const now = Date.now();

  if (period === "today" || period === "24h") {
    const chart = hourlyChart(period, now);
    const rows = db.all(
      `SELECT ${HOUR_COLUMNS}, COUNT(*) AS requests, SUM(COALESCE(cost, 0)) AS cost
       FROM usageHistory WHERE timestamp >= ? AND timestamp <= ? GROUP BY bucket`,
      [chart.end, chart.start, chart.start, chart.end]
    );
    for (const row of rows) addHour(chart.buckets, row);
    return chart.buckets;
  }

  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  if (period === "all") {
    const dayRows = loadDaysInRange(db, null);
    if (!dayRows.length) return [];
    const dayMap = {};
    for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

    const earliest = new Date(dayRows[0].dateKey + "T00:00:00");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.max(1, Math.round((today - earliest) / 86400000) + 1);

    return Array.from({ length: diffDays }, (_, i) => {
      const d = new Date(earliest);
      d.setDate(d.getDate() + i);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const dayData = dayMap[dateKey];
      return {
        label: labelFn(d),
        tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
        cost: dayData ? (dayData.cost || 0) : 0,
        requests: dayData ? (dayData.requests || 0) : 0,
      };
    });
  }

  const bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
  const today = new Date();

  // Build map of dateKey → day data
  const dayRows = loadDaysInRange(db, bucketCount);
  const dayMap = {};
  for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

  return Array.from({ length: bucketCount }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() - (bucketCount - 1 - i));
    const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayData = dayMap[dateKey];
    return {
      label: labelFn(d),
      tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
      cost: dayData ? (dayData.cost || 0) : 0,
      requests: dayData ? (dayData.requests || 0) : 0,
    };
  });
}

function formatLogDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// No-op: request log is now derived from usageHistory table on read.
export async function appendRequestLog() {}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = db.all(
      `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}
