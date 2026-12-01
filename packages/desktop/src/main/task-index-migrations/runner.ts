// Synchronous desktop startup counterpart of ZCode's packages/shared/src/sqlite-migrations/runner.ts.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withTransaction } from "@zpi-dev/coding-agent";
import { createMigrationBackup } from "../../../../coding-agent/src/core/session-sqlite/backup.ts";
import type { SqliteMigration } from "../../../../coding-agent/src/core/session-sqlite/migrations.ts";
import { projectMigrations, taskMigrations } from "./local.ts";

function migrate(
  db: DatabaseSync,
  migrations: readonly SqliteMigration[],
  tasks: boolean,
  directory: string,
) {
  const journal = tasks ? '"tasks_schema_migration"' : '"schema_migration"';
  const applied = tasks ? '"time_applied"' : '"applied_at"';
  const version = tasks ? "" : "app_version,";
  const checksum = (sql: string) => createHash("sha256").update(sql.trim()).digest("hex");
  function lookup(id: string, sql: string) {
    const row = db.prepare(`SELECT checksum FROM ${journal} WHERE id=?`).get(id);
    if (row && row.checksum !== checksum(sql))
      throw new Error(`storage: SQLite migration checksum mismatch for ${id}`);
    return !!row;
  }
  if (
    tasks &&
    db.prepare("select 1 from sqlite_master where type='table' and name='tasks_schema_migration'").get() &&
    migrations.every((item) => lookup(item.id, item.sql))
  )
    return;
  withTransaction(db, () => {
    db.exec(
      `create table if not exists ${journal} (id text primary key, checksum text not null, ${tasks ? "" : "app_version text,"} ${applied} integer not null)`,
    );
    const pending = migrations.filter((item) => !lookup(item.id, item.sql));
    if (pending.length)
      createMigrationBackup(db, pending, {
        database: tasks ? "tasks_schema" : "tasks_index",
        ...(tasks ? { journalTable: "tasks_schema_migration" as const } : {}),
        backupDirectories: [directory],
      });
    for (const item of pending) {
      db.exec(item.sql);
      db.prepare(
        `insert into ${journal}(id,checksum,${version}${applied}) values(?,?${tasks ? "" : ",?"},?)`,
      ).run(item.id, checksum(item.sql), ...(tasks ? [] : [item.appVersion]), Date.now());
    }
  });
}
export function attachTaskIndex(connection: DatabaseSync, path: string) {
  const memory = path === ":memory:";
  const target = memory ? `file:zpi-index-${randomUUID()}?mode=memory&cache=shared` : path;
  if (!memory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(target);
  const temporary = memory ? mkdtempSync(join(tmpdir(), "zpi-task-migration-")) : undefined;
  const base = basename(dirname(path)) === "v2" ? dirname(dirname(path)) : dirname(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL",
    );
    migrate(db, taskMigrations, true, temporary ?? join(base, "backup"));
    migrate(db, projectMigrations, false, temporary ?? join(base, "backup"));
    connection.prepare("ATTACH DATABASE ? AS task_index").run(target);
    connection.exec("PRAGMA task_index.synchronous=NORMAL");
  } finally {
    db.close();
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
