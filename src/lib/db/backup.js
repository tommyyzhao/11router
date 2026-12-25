// DB safety backups — taken ONLY before a schema change (see migrate.js).
//
// ⚠️ AGENT/DEV NOTES:
// - Backups are a best-effort safety net before schema migrations. There is NO
//   automated restore path; recovery is manual (copy a backup file back).
// - Backups intentionally EXCLUDE the `requestDetails` table (observability log,
//   auto-pruned, non-critical) and `thinkingCache`.
// - Where the filesystem can clone (APFS, btrfs, XFS reflink) the DB file is
//   cloned and those tables dropped from the clone. Elsewhere rows are copied.
// - To restore: stop 9Router, copy the backup over db/data.sqlite and delete
//   data.sqlite-wal / data.sqlite-shm.
// - Only the newest KEEP_BACKUPS are kept; older ones are pruned automatically.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BACKUPS_DIR, DATA_FILE, ensureDirs } from "./paths.js";
import { timestampSlug, getAppVersion } from "./version.js";

const KEEP_BACKUPS = 3;

// Tables excluded from safety backups (large, non-critical, reproducible).
const BACKUP_EXCLUDE_TABLES = ["requestDetails", "thinkingCache"];

export function makeBackupDir(label) {
  ensureDirs();
  const ver = getAppVersion();
  const slug = `${label}-${ver}-${timestampSlug()}`;
  const dir = path.join(BACKUPS_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function backupFile(srcPath, destDir, destName = null) {
  if (!fs.existsSync(srcPath)) return null;
  const name = destName || path.basename(srcPath);
  const dest = path.join(destDir, name);
  fs.copyFileSync(srcPath, dest);
  return dest;
}

const CLONE_ARGS = { darwin: ["-c"], linux: ["--reflink=always"] };

function cp(args, src, dest) {
  execFileSync("/bin/cp", [...args, "--", src, dest], { stdio: "ignore", timeout: 30_000 });
}

// macOS `cp -c` silently makes a full copy where it cannot clone. Only a real
// clone keeps the source mtime, so try it on an empty file first.
function canClone(args, dir) {
  const src = path.join(dir, ".probe");
  const dest = `${src}-clone`;
  try {
    fs.writeFileSync(src, "");
    fs.utimesSync(src, 0, 0);
    cp(args, src, dest);
    return process.platform !== "darwin" || fs.statSync(dest).mtimeMs === 0;
  } catch {
    return false;
  } finally {
    fs.rmSync(src, { force: true });
    fs.rmSync(dest, { force: true });
  }
}

// Copy-on-write clone of the live file, or null if that is not possible/safe.
function backupDbClone(adapter, destDir, dest, srcFile) {
  const args = CLONE_ARGS[process.platform];
  // sql.js keeps the DB in memory; the file on disk may be behind it.
  if (!args || adapter.driver === "sql.js" || !canClone(args, destDir)) return null;
  const partial = `${dest}.partial`;
  try {
    adapter.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    // The write lock stops other processes appending to the WAL. With the WAL
    // empty they cannot checkpoint into the main file either, so it is frozen.
    adapter.exec("BEGIN IMMEDIATE");
    try {
      if (fs.statSync(`${srcFile}-wal`, { throwIfNoEntry: false })?.size) return null;
      cp(args, srcFile, partial);
    } finally {
      adapter.exec("ROLLBACK");
    }
    fs.chmodSync(partial, 0o600);
    adapter.exec(`ATTACH DATABASE '${partial.replace(/'/g, "''")}' AS bak`);
    try {
      // Zero the freed pages so excluded content does not live on in the file.
      adapter.exec("PRAGMA bak.secure_delete = ON");
      for (const name of BACKUP_EXCLUDE_TABLES) adapter.exec(`DROP TABLE IF EXISTS bak.${name}`);
    } finally {
      adapter.exec("DETACH DATABASE bak");
    }
    fs.renameSync(partial, dest);
    return dest;
  } catch (e) {
    console.warn(`[DB][backup] clone failed, copying rows instead: ${e.message}`);
    return null;
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(partial + suffix, { force: true });
  }
}

export function backupDb(adapter, destDir, srcFile = DATA_FILE) {
  return backupDbClone(adapter, destDir, path.join(destDir, "data.sqlite"), srcFile)
    ?? backupDbLite(adapter, destDir);
}

// Lightweight DB backup via ATTACH: create an empty sqlite file, copy every
// table EXCEPT the excluded ones into it. Avoids duplicating the huge
// observability log, so the backup stays small regardless of DB size.
export function backupDbLite(adapter, destDir, destName = "data.sqlite") {
  const dest = path.join(destDir, destName);
  try { fs.rmSync(dest, { force: true }); } catch {}
  const escaped = dest.replace(/'/g, "''");

  adapter.exec(`ATTACH DATABASE '${escaped}' AS bak`);
  try {
    const excluded = new Set(BACKUP_EXCLUDE_TABLES);
    const tables = adapter
      .all(`SELECT name, sql FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
      .filter((t) => !excluded.has(t.name));

    adapter.transaction(() => {
      for (const t of tables) {
        // Recreate table structure in backup DB, then copy rows.
        const createSql = t.sql.replace(/CREATE TABLE\s+/i, "CREATE TABLE bak.");
        adapter.exec(createSql);
        adapter.exec(`INSERT INTO bak.${t.name} SELECT * FROM main.${t.name}`);
      }
    });
  } finally {
    try { adapter.exec("DETACH DATABASE bak"); } catch {}
  }
  return dest;
}

// A killed clone leaves a .partial file that still holds the excluded tables.
// Delete it, and the directory if that was all it had.
function removePartialClones() {
  for (const e of fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    try {
      const dir = path.join(BACKUPS_DIR, e.name);
      const partials = fs.readdirSync(dir).filter((f) => f.startsWith("data.sqlite.partial"));
      for (const f of partials) fs.rmSync(path.join(dir, f), { force: true });
      if (partials.length && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch {}
  }
}

export function pruneOldBackups() {
  if (!fs.existsSync(BACKUPS_DIR)) return;
  removePartialClones();
  const entries = fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, full: path.join(BACKUPS_DIR, e.name), mtime: fs.statSync(path.join(BACKUPS_DIR, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  for (const old of entries.slice(KEEP_BACKUPS)) {
    try { fs.rmSync(old.full, { recursive: true, force: true }); } catch {}
  }
}
