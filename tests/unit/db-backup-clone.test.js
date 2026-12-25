// Pre-schema backup: clone where possible, row copy otherwise. `cp` is faked so
// both branches run on any OS/filesystem.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const cp = vi.hoisted(() => ({ calls: [], mode: "clone", onData: null }));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig()),
  execFileSync: (cmd, args) => {
    cp.calls.push([cmd, args]);
    const [src, dest] = args.slice(-2);
    if (cp.mode === "unsupported") throw new Error("Operation not supported");
    if (path.basename(src) === "data.sqlite") cp.onData?.();
    fs.copyFileSync(src, dest);
    // Only a real clone keeps the source mtime.
    const { atime, mtime } = fs.statSync(src);
    fs.utimesSync(dest, atime, cp.mode === "clone" ? mtime : new Date());
  },
}));

const { backupDb } = await import("@/lib/db/backup.js");
const { createNodeSqliteAdapter } = await import("@/lib/db/adapters/nodeSqliteAdapter.js");

let root, file, dir, adapter, sql;
const realPlatform = process.platform;
const setPlatform = (p) => Object.defineProperty(process, "platform", { value: p });

beforeEach(async () => {
  Object.assign(cp, { calls: [], mode: "clone", onData: null });
  setPlatform("darwin");
  // Spaces and a leading dash must survive: no shell is involved.
  root = fs.mkdtempSync(path.join(os.tmpdir(), "-9r backup "));
  file = path.join(root, "data.sqlite");
  dir = path.join(root, "-bak dir's");
  fs.mkdirSync(dir);
  const real = await createNodeSqliteAdapter(file);
  sql = [];
  adapter = { ...real, exec: (s) => { sql.push(s); return real.exec(s); } };
  adapter.exec(`CREATE TABLE keep(id INTEGER PRIMARY KEY, v TEXT);
    CREATE TABLE requestDetails(v TEXT); CREATE TABLE thinkingCache(v TEXT);
    INSERT INTO requestDetails VALUES ('SECRET-REQUEST-BODY')`);
  for (let i = 0; i < 100; i++) adapter.run("INSERT INTO keep(v) VALUES (?)", [`row ${i}`]);
});

afterEach(() => {
  setPlatform(realPlatform);
  adapter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const rowCopied = () => sql.some((s) => s.startsWith("INSERT INTO bak."));

function check(dest, rows = 100) {
  const db = new DatabaseSync(dest);
  try {
    expect(db.prepare("PRAGMA integrity_check").get().integrity_check).toBe("ok");
    expect(db.prepare("SELECT COUNT(*) c FROM keep").get().c).toBe(rows);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
    expect(names).toEqual(["keep"]);
  } finally {
    db.close();
  }
  expect(fs.readdirSync(dir)).toEqual(["data.sqlite"]);
}

describe("backupDb", () => {
  it.each([["darwin", "-c"], ["linux", "--reflink=always"]])("clones on %s without copying rows", (platform, flag) => {
    setPlatform(platform);
    const dest = backupDb(adapter, dir, file);
    expect(rowCopied()).toBe(false);
    expect(cp.calls.at(-1)).toEqual(["/bin/cp", [flag, "--", file, `${dest}.partial`]]);
    expect(fs.readFileSync(dest).includes("SECRET-REQUEST-BODY")).toBe(false);
    if (realPlatform !== "win32") expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
    check(dest);
  });

  it.each([["darwin", "copy"], ["linux", "unsupported"], ["win32", "clone"]])(
    "copies rows when %s cannot clone (%s)", (platform, mode) => {
      setPlatform(platform);
      cp.mode = mode;
      const dest = backupDb(adapter, dir, file);
      expect(rowCopied()).toBe(true);
      expect(cp.calls.some(([, args]) => args.at(-2) === file)).toBe(false);
      check(dest);
    });

  it("blocks a second writer while cloning", () => {
    const other = new DatabaseSync(file);
    let error;
    cp.onData = () => {
      try { other.exec("INSERT INTO keep(v) VALUES ('late')"); } catch (e) { error = e.message; }
    };
    const dest = backupDb(adapter, dir, file);
    other.close();
    expect(error).toMatch(/locked/);
    check(dest);
  });

  it("copies rows when a write lands between checkpoint and lock", () => {
    const other = new DatabaseSync(file);
    const exec = adapter.exec;
    adapter.exec = (s) => {
      if (s === "BEGIN IMMEDIATE") other.exec("INSERT INTO keep(v) VALUES ('raced')");
      return exec(s);
    };
    const dest = backupDb(adapter, dir, file);
    other.close();
    expect(rowCopied()).toBe(true);
    check(dest, 101);
  });

  it("copies rows when another process holds the write lock", () => {
    adapter.exec("PRAGMA busy_timeout = 50");
    const other = new DatabaseSync(file);
    other.exec("BEGIN IMMEDIATE; INSERT INTO keep(v) VALUES ('uncommitted')");
    const dest = backupDb(adapter, dir, file);
    other.close();
    check(dest);
  });

  it("removes what a killed clone left, without counting it as a backup", async () => {
    const data = process.env.DATA_DIR;
    process.env.DATA_DIR = root;
    vi.resetModules();
    const { pruneOldBackups } = await import("@/lib/db/backup.js");
    process.env.DATA_DIR = data;
    const backups = path.join(root, "db", "backups");
    for (const name of ["good1", "good2", "good3"]) {
      fs.mkdirSync(path.join(backups, name), { recursive: true });
      fs.writeFileSync(path.join(backups, name, "data.sqlite"), "x");
    }
    fs.mkdirSync(path.join(backups, "killed"));
    for (const s of ["", "-wal"]) fs.writeFileSync(path.join(backups, "killed", `data.sqlite.partial${s}`), "x");
    pruneOldBackups();
    expect(fs.readdirSync(backups).sort()).toEqual(["good1", "good2", "good3"]);
  });

  it("restores by copying the file back", async () => {
    const dest = backupDb(adapter, dir, file);
    adapter.exec("DELETE FROM keep");
    adapter.close();
    for (const s of ["-wal", "-shm"]) fs.rmSync(file + s, { force: true });
    fs.copyFileSync(dest, file);
    adapter = await createNodeSqliteAdapter(file);
    expect(adapter.get("SELECT COUNT(*) c FROM keep").c).toBe(100);
    adapter.run("INSERT INTO keep(v) VALUES ('after restore')");
  });
});
