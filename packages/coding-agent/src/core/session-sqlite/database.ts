import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createMigrationBackup } from "./backup.ts";
import { SQLITE_MIGRATIONS } from "./migrations.ts";

// Prepared statements are scoped to their connection. Only static SQL belongs in this cache.
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
export function statement(db: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(db);
  if (!cache) {
    cache = new Map();
    statements.set(db, cache);
  }
  let prepared = cache.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

export const entryKey = (sessionId: string, entryId: string) => JSON.stringify([sessionId, entryId]);

const timeoutMs = 5_000;

export function withTransaction<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction) return operation();
  db.exec("begin immediate");
  try {
    const result = operation();
    db.exec("commit");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

const checksums = new Map(
  SQLITE_MIGRATIONS.map(({ id, sql }) => [id, createHash("sha256").update(sql.trim()).digest("hex")]),
);

function migrate(db: DatabaseSync, path: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
    id TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    app_version TEXT,
    time_applied INTEGER NOT NULL
  )`);
  const read = db.prepare("select checksum from schema_migration where id = ?");
  const insert = db.prepare(
    "insert into schema_migration(id,checksum,app_version,time_applied) values(?,?,?,?)",
  );
  const pending = [];
  for (const migration of SQLITE_MIGRATIONS) {
    const row = read.get(migration.id);
    if (!row) pending.push(migration);
    else if (row.checksum !== checksums.get(migration.id))
      throw new Error(`SQLite migration checksum mismatch for ${migration.id} in ${path}`);
  }
  if (pending.length) {
    const directory = dirname(path);
    const root =
      basename(directory) === "db" && basename(dirname(directory)) === "cli"
        ? dirname(dirname(directory))
        : directory;
    createMigrationBackup(db, pending, {
      database: "cli",
      backupDirectories: [join(root, "backup")],
      onBackupSkipped: () => process.emitWarning(`SQLite migration backup skipped: ${path}`),
    });
  }
  for (const migration of pending) {
    db.exec(migration.sql);
    insert.run(migration.id, checksums.get(migration.id)!, migration.appVersion, Date.now());
  }
}

/** The synchronous SessionManager API cannot yield while it holds a connection transaction. */
export function openSessionDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    const deadline = Date.now() + timeoutMs;
    db.exec("pragma foreign_keys = on; pragma busy_timeout = 25");
    let delay = 10;
    for (;;) {
      try {
        const current = db.prepare("pragma journal_mode").get()?.journal_mode;
        if (current !== "wal" && !(path === ":memory:" && current === "memory")) {
          if (db.prepare("pragma journal_mode=wal").get()?.journal_mode !== "wal")
            throw new Error(`SQLite refused WAL for ${path}`);
        }
        db.exec("begin immediate");
        break;
      } catch (error) {
        const remaining = deadline - Date.now();
        if (
          remaining <= 0 ||
          !(error instanceof Error && "errcode" in error && (Number(error.errcode) & 255) === 5)
        )
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(delay, remaining));
        delay = Math.min(200, delay * 2);
      }
    }
    migrate(db, path);
    db.exec(`commit; pragma busy_timeout = ${timeoutMs}`);
    return db;
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    db.close();
    throw error;
  }
}
