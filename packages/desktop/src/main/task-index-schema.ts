// Local task/project objects from ZCode a4b4445141eb7d3b3e99eada9292775383bfc44e.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withTransaction } from "@zpi-dev/coding-agent";
import { schemaDefinitions } from "./state-schema.ts";

const taskIndexSchema = `
CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        migration_source TEXT,
        forked_from_task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        last_unread_at INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '', cron_automation_id TEXT, off_peak_task_id TEXT, host_id TEXT, root_path TEXT, project_id TEXT, execution_directories TEXT, sort_order INTEGER, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0, cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER, worktree_root TEXT,
        PRIMARY KEY (workspace_key, task_id)
      );
CREATE INDEX idx_tasks_workspace_archived_updated
      ON tasks (workspace_key, archived, updated_at DESC)
      WHERE deleted = 0;
CREATE INDEX idx_tasks_workspace_pinned_updated
      ON tasks (workspace_key, pinned, updated_at DESC)
      WHERE deleted = 0;
CREATE UNIQUE INDEX idx_tasks_host_task ON tasks(host_id,task_id);
CREATE INDEX idx_tasks_host_worktree ON tasks(host_id, worktree_root) WHERE worktree_root IS NOT NULL;
CREATE INDEX idx_tasks_project ON tasks(project_id,archived,cli_updated_at DESC) WHERE deleted=0;
CREATE TABLE hosts (
 host_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_json TEXT, membership_id TEXT,
 position INTEGER NOT NULL DEFAULT 0, last_connection_status TEXT, last_connection_error TEXT, last_opened_at INTEGER);
CREATE TABLE projects (
 project_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id), name TEXT NOT NULL,
 name_overridden INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
 pinned_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE project_roots (
 project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
 root_path TEXT NOT NULL, position INTEGER NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(project_id,root_path));
CREATE UNIQUE INDEX idx_projects_host_name ON projects(host_id,name) WHERE deleted=0;
INSERT INTO hosts(host_id,kind) VALUES ('local','local');
`;

let expected: Map<string, string> | undefined;
// These bookkeeping tables can remain in already initialized indexes.
const indexJournals = new Set(["tasks_schema_migration", "schema_migration"]);

function currentDefinitions(): Map<string, string> {
  if (!expected) {
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec(taskIndexSchema);
      expected = schemaDefinitions(reference);
    } finally {
      reference.close();
    }
  }
  return expected;
}

function initializeTaskIndex(db: DatabaseSync): void {
  withTransaction(db, () => {
    const actual = schemaDefinitions(db);
    if (!actual.size) {
      db.exec(taskIndexSchema);
      return;
    }
    const schema = currentDefinitions();
    for (const [name, sql] of schema)
      if (actual.get(name) !== sql) throw new Error(`storage: invalid task index schema: ${name}`);
    for (const name of actual.keys())
      if (!schema.has(name) && !indexJournals.has(name))
        throw new Error(`storage: unexpected task index schema object: ${name}`);
  });
}

export function attachTaskIndex(connection: DatabaseSync, path: string): void {
  const memory = path === ":memory:";
  const target = memory ? `file:zpi-index-${randomUUID()}?mode=memory&cache=shared` : path;
  if (!memory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(target);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;",
    );
    initializeTaskIndex(db);
    connection.prepare("ATTACH DATABASE ? AS task_index").run(target);
    connection.exec("PRAGMA task_index.synchronous=NORMAL");
  } finally {
    db.close();
  }
}
