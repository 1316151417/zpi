import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { withTransaction } from "@zpi-dev/coding-agent";
import type { ProjectRecord } from "../shared/bridge.ts";
import {
  taskSearchResultLimit,
  taskSearchTextLimit,
  unassignedTaskWorkspace,
} from "../shared/task-search.ts";
import type { HistoryIndex } from "./history-index.ts";
import type { TaskState } from "./state-store.ts";
import { attachTaskIndex } from "./task-index-schema.ts";

export const taskIndexDatabasePath = (productRoot: string) => join(productRoot, "v2", "tasks-index.sqlite");

/** The CLI owns session content. Host list queries join its shell-specific fields to the task projection. */
export class TaskIndexStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync, path: string) {
    this.db = db;
    attachTaskIndex(db, path);
    db.function("zpi_task_lower", { deterministic: true }, (value) =>
      typeof value === "string" ? value.toLocaleLowerCase() : null,
    );
  }

  private historyCache?: string;
  bindHistoryCache(path: string) {
    if (this.historyCache === path) return;
    const url = pathToFileURL(path);
    url.searchParams.set("mode", "ro");
    this.db.prepare("ATTACH DATABASE ? AS history_cache").run(url.href);
    this.historyCache = path;
  }
  project(p: ProjectRecord, position: number) {
    const collision = this.db.prepare(
      "SELECT 1 FROM task_index.projects WHERE host_id='local' AND name=? AND project_id<>? AND deleted=0",
    );
    let name = p.name;
    for (let suffix = 2; collision.get(name, p.id); suffix++) name = `${p.name} (${suffix})`;
    this.db
      .prepare(`INSERT INTO task_index.projects(project_id,host_id,name,position,created_at,updated_at) VALUES(?,'local',?,?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET name=excluded.name,position=excluded.position,updated_at=excluded.updated_at,deleted=0,deleted_at=NULL`)
      .run(p.id, name, position, p.updatedAt, p.updatedAt);
    this.db
      .prepare("DELETE FROM task_index.project_roots WHERE project_id=? AND root_path<>?")
      .run(p.id, p.path);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO task_index.project_roots(project_id,root_path,position,is_primary) VALUES(?,?,0,1)",
      )
      .run(p.id, p.path);
  }
  reserve(id: string, workspace: string, projectId: string | null) {
    this.db
      .prepare(`INSERT INTO task_index.tasks(workspace_key,workspace_path,task_id,created_at,updated_at,host_id,root_path,project_id,handoff_pending)
      VALUES(?,?,?,0,0,'local',?,?,8) ON CONFLICT(workspace_key,task_id) DO NOTHING`)
      .run(workspace, workspace, id, workspace, projectId);
  }
  task(t: TaskState, deleted: boolean, previous?: TaskState) {
    // The public task index excludes child sessions and the private assistant catalog.
    if (t.parentSessionId || t.assistant) return;
    const reserved = this.db
      .prepare("SELECT workspace_key FROM task_index.tasks WHERE host_id='local' AND task_id=?")
      .get(t.id);
    const workspace = String(reserved?.workspace_key ?? t.worktree?.sourceCwd ?? t.cwd ?? "");
    const root = t.worktree?.path ?? t.cwd ?? workspace;
    this.reserve(t.id, workspace, t.projectId);
    const status = t.status === "aborted" ? "interrupted" : t.status;
    const outcome = status && ["completed", "error", "interrupted"].includes(status) ? status : null;
    const selection = t.currentSelection;
    const cliTitleSource =
      t.titleState === "manual" ? "custom" : t.titleState === "generated" ? "generated" : "default";
    const meta = {
      taskId: t.id,
      traceId: `zpi-${t.id}`,
      title: t.title,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      workspacePath: workspace,
      mode: "build",
      provider: selection?.provider,
      model: selection?.modelId,
      forkedFromTaskId: t.fork?.sessionId,
      unreadAt: t.unreadAt,
    };
    this.db
      .prepare(`UPDATE task_index.tasks SET root_path=?,worktree_root=?,project_id=?,title=?,task_status=?,provider=?,model=?,forked_from_task_id=?,
      created_at=?,updated_at=?,pinned=?,archived=?,deleted=?,title_overridden=?,meta_json=json_patch(?,json_object('zpiSearchVersion',meta_json->>'$.zpiSearchVersion')),cli_title=?,cli_title_source=?,cli_created_at=?,cli_updated_at=max(coalesce(cli_updated_at,0),?),
      cli_last_outcome=coalesce(?,cli_last_outcome),cli_deleted=? WHERE workspace_key=? AND task_id=?`)
      .run(
        root,
        t.worktree?.path ?? null,
        t.projectId,
        t.title,
        status ?? null,
        selection?.provider ?? null,
        selection?.modelId ?? null,
        t.fork?.sessionId ?? null,
        t.createdAt,
        t.updatedAt,
        Number(t.pinnedAt != null),
        Number(t.archivedAt != null),
        Number(deleted),
        Number(cliTitleSource === "custom"),
        JSON.stringify(meta),
        t.title,
        cliTitleSource,
        t.createdAt,
        t.updatedAt,
        outcome,
        Number(deleted),
        workspace,
        t.id,
      );
    if (previous?.unreadAt !== t.unreadAt)
      this.db
        .prepare(
          "UPDATE task_index.tasks SET unread_at=?,last_unread_at=max(last_unread_at,coalesce(unread_at,0),?) WHERE workspace_key=? AND task_id=?",
        )
        .run(t.unreadAt ?? null, t.unreadAt ?? 0, workspace, t.id);
  }
  search(query: string, workspace: string | null) {
    // A prefix can end one character short because the last separator is not stored.
    // Byte length is a conservative bound on UTF-16 length, including for old projections.
    const candidates = this.db
      .prepare(`SELECT i.task_id,
      instr(zpi_task_lower(CASE WHEN i.title_overridden=1 THEN i.title ELSE i.cli_title END),:query)>0 AS title_match,
      :query<>'' AND octet_length(i.searchable_text)>=:threshold AS long_history
      FROM task_index.tasks i JOIN main.tasks s ON s.id=i.task_id
      WHERE i.host_id='local' AND i.deleted=0 AND coalesce(i.cli_deleted,0)=0 AND i.archived=0 AND i.cli_created_at IS NOT NULL
      AND s.deleted_at IS NULL AND s.parent_task_id IS NULL AND NOT coalesce(json_extract(s.data,'$.draft'),0)
      AND (:workspace IS NULL OR CASE WHEN :unassigned THEN i.project_id IS NULL ELSE i.root_path=:workspace END)
      AND (:query='' OR title_match OR long_history OR instr(zpi_task_lower(i.searchable_text),:query)>0)
      ORDER BY i.cli_updated_at DESC,i.cli_created_at DESC,i.task_id DESC LIMIT :rowLimit`)
      .iterate({
        workspace,
        unassigned: Number(workspace === unassignedTaskWorkspace),
        query,
        threshold: taskSearchTextLimit - 1,
        rowLimit: query ? -1 : taskSearchResultLimit,
      });
    const results = [];
    let confirmed = 0;
    for (const row of candidates) {
      const full = row.long_history === 1;
      const title = row.title_match === 1;
      results.push({ id: String(row.task_id), full, title });
      // Long nonmatches must not displace older real matches.
      if ((!full || title) && ++confirmed === taskSearchResultLimit) break;
    }
    return results;
  }
  searchGenerations(tasks: readonly { id: string }[]) {
    const rows = this.db
      .prepare(`SELECT s.id,h.generation FROM main.tasks s
        JOIN history_cache.transcript_state h ON h.path=s.data->>'$.sessionFile'
        WHERE s.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(tasks.map(({ id }) => id)));
    return new Map(rows.map((row) => [String(row.id), String(row.generation)]));
  }
  /** Repair only unpublished search projections, including after a crash between the two commits. */
  pendingSearchProjections(): { id: string; path: string; missing: boolean }[] {
    return this.db
      .prepare(`WITH candidates AS MATERIALIZED (
        SELECT s.id,h.path,h.generation||':'||h.seq AS version,i.meta_json->>'$.zpiSearchVersion' AS published,
          CASE WHEN h.path IS NULL THEN 1 WHEN n.time_updated >= h.modified THEN
            h.seq <> coalesce((SELECT e.data->>'$.seq' FROM agent_db.session_entry e INDEXED BY session_entry_session_idx
              WHERE e.session_id=s.id AND e.type GLOB 'zpi/transcript/*' ORDER BY e.rowid DESC LIMIT 1),0)
            OR h.inode <> coalesce((SELECT g.data->>'$' FROM agent_db.session_entry g WHERE g.session_id=s.id AND g.type='zpi/generation'),
              (SELECT head.data->>'$.generation' FROM agent_db.session_entry head WHERE head.id=s.id||':zpi-header' AND json_valid(head.data)),s.id)
            ELSE 0 END AS stale
        FROM main.tasks s JOIN task_index.tasks i ON i.host_id='local' AND i.task_id=s.id
        LEFT JOIN history_cache.transcript_state h ON h.path=s.data->>'$.sessionFile'
        LEFT JOIN agent_db.session n ON n.id=s.id
        WHERE s.deleted_at IS NULL AND s.parent_task_id IS NULL AND i.deleted=0 AND i.archived=0
        AND NOT coalesce(s.data->>'$.draft',0))
      SELECT id,path,stale FROM candidates WHERE stale OR version IS NOT published`)
      .all()
      .map((r) => ({ id: String(r.id), path: String(r.path ?? ""), missing: Boolean(r.stale) }));
  }
  indexTranscript(
    task: Pick<TaskState, "id" | "parentSessionId" | "assistant">,
    index: Pick<HistoryIndex, "searchIndexText" | "path">,
  ) {
    if (task.parentSessionId || task.assistant) return;
    const version = this.historyCache
      ? this.db
          .prepare("SELECT generation||':'||seq AS version FROM history_cache.transcript_state WHERE path=?")
          .get(index.path)?.version
      : null;
    const text = index.searchIndexText();
    this.db
      .prepare(`UPDATE task_index.tasks SET searchable_text=?,meta_json=json_set(meta_json,'$.zpiSearchVersion',?)
      WHERE host_id='local' AND task_id=? AND (searchable_text<>? OR meta_json->>'$.zpiSearchVersion' IS NOT ?)`)
      .run(text, version ?? null, task.id, text, version ?? null);
  }
  reconcile() {
    // A previous process may have stopped after CLI/session commit and before indexing the task.
    withTransaction(this.db, () => {
      for (const p of this.db.prepare("SELECT data,sort_key FROM main.projects").all())
        this.project(JSON.parse(String(p.data)), Number(p.sort_key));
      for (const row of this.db
        .prepare(`SELECT s.* FROM main.tasks s LEFT JOIN task_index.tasks i ON i.host_id='local' AND i.task_id=s.id
        WHERE s.parent_task_id IS NULL AND (i.task_id IS NULL OR i.updated_at<>s.updated_at OR i.deleted<>(s.deleted_at IS NOT NULL))`)
        .all())
        this.task(
          {
            ...JSON.parse(String(row.data)),
            id: String(row.id),
            projectId: row.project_id,
            title: row.title,
            updatedAt: row.updated_at,
          },
          row.deleted_at != null,
        );
    });
  }
}
