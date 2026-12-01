import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "@zpi-dev/coding-agent";
import type { ProjectRecord } from "../shared/bridge.ts";
import type { HistoryIndex } from "./history-index.ts";
import type { TaskState } from "./state-store.ts";
import { attachTaskIndex } from "./task-index-migrations/runner.ts";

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
    // ZCode excludes derived agent children from the host task index.
    if (t.parentSessionId) return;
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
      created_at=?,updated_at=?,pinned=?,archived=?,deleted=?,title_overridden=?,meta_json=?,cli_title=?,cli_title_source=?,cli_created_at=?,cli_updated_at=max(coalesce(cli_updated_at,0),?),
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
    const created = this.db
      .prepare("INSERT OR IGNORE INTO task_index.task_group_admissions(workspace_key,task_id) VALUES(?,?)")
      .run(workspace, t.id).changes;
    const key = JSON.stringify([workspace, t.id]);
    if (deleted) {
      this.db
        .prepare("DELETE FROM task_index.task_group_members WHERE workspace_key=? AND task_id=?")
        .run(workspace, t.id);
      this.db
        .prepare("DELETE FROM task_index.task_group_view_node_orders WHERE node_type='task' AND node_key=?")
        .run(key);
      this.db
        .prepare(
          "UPDATE task_index.task_group_admissions SET user_organized=1 WHERE workspace_key=? AND task_id=?",
        )
        .run(workspace, t.id);
    } else if (created) {
      const now = Date.now();
      this.db
        .prepare(`INSERT INTO task_index.task_group_view_node_orders(node_type,node_key,sort_order,created_at,updated_at)
        VALUES('task',?,(SELECT coalesce(min(sort_order),0)-1 FROM task_index.task_group_view_node_orders),?,?)`)
        .run(key, now, now);
    }
  }
  syncGroups() {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO task_index.task_groups(group_id,title,color,created_at,updated_at)
      SELECT id,title,color,created_at,? FROM main.task_groups WHERE 1
      ON CONFLICT(group_id) DO UPDATE SET title=excluded.title,color=excluded.color,updated_at=excluded.updated_at
      WHERE title IS NOT excluded.title OR color IS NOT excluded.color`)
      .run(now);
    this.db.exec(`DELETE FROM task_index.task_group_members AS m WHERE EXISTS (
      SELECT 1 FROM main.tasks s WHERE s.id=m.task_id AND (s.deleted_at IS NOT NULL OR s.group_id IS NOT m.group_id))`);
    this.db
      .prepare(`INSERT INTO task_index.task_group_members(group_id,workspace_key,workspace_path,task_id,sort_order,added_at,created_at,updated_at)
      SELECT s.group_id,i.workspace_key,i.workspace_path,s.id,s.sort_key,?,?,? FROM main.tasks s JOIN task_index.tasks i ON s.id=i.task_id AND i.host_id='local'
      WHERE s.group_id IS NOT NULL AND s.parent_task_id IS NULL AND s.deleted_at IS NULL
      ON CONFLICT(workspace_key,task_id) DO UPDATE SET group_id=excluded.group_id,sort_order=excluded.sort_order,updated_at=excluded.updated_at
      WHERE group_id<>excluded.group_id OR sort_order IS NOT excluded.sort_order`)
      .run(now, now, now);
    this.db
      .prepare(`INSERT INTO task_index.task_group_view_node_orders(node_type,node_key,sort_order,created_at,updated_at)
      SELECT 'group',g.id,g.sort_key,?,? FROM main.task_groups g
      UNION ALL SELECT 'task',json_array(i.workspace_key,i.task_id),s.sort_key,?,? FROM main.tasks s JOIN task_index.tasks i
      ON s.id=i.task_id AND i.host_id='local' WHERE s.parent_task_id IS NULL AND s.deleted_at IS NULL AND s.group_id IS NULL
      ON CONFLICT(node_type,node_key) DO UPDATE SET sort_order=excluded.sort_order,updated_at=excluded.updated_at
      WHERE sort_order IS NOT excluded.sort_order`)
      .run(now, now, now, now);
  }
  search(query: string, workspace: string | null): string[] {
    return this.db
      .prepare(`SELECT i.task_id FROM task_index.tasks i JOIN main.tasks s ON s.id=i.task_id
      WHERE i.host_id='local' AND i.deleted=0 AND coalesce(i.cli_deleted,0)=0 AND i.archived=0 AND i.cli_created_at IS NOT NULL
      AND s.deleted_at IS NULL AND s.parent_task_id IS NULL AND NOT coalesce(json_extract(s.data,'$.draft'),0)
      AND (? IS NULL OR i.root_path=?)
      AND (instr(zpi_task_lower(CASE WHEN i.title_overridden=1 THEN i.title ELSE i.cli_title END),?)>0 OR instr(zpi_task_lower(i.searchable_text),?)>0)
      ORDER BY i.cli_updated_at DESC,i.cli_created_at DESC,i.task_id DESC LIMIT 80`)
      .all(workspace, workspace, query, query)
      .map((row) => String(row.task_id));
  }
  indexTranscript(
    task: Pick<TaskState, "id" | "parentSessionId">,
    index: Pick<HistoryIndex, "searchIndexText">,
  ) {
    if (task.parentSessionId) return;
    const text = index.searchIndexText();
    this.db
      .prepare(
        "UPDATE task_index.tasks SET searchable_text=? WHERE host_id='local' AND task_id=? AND searchable_text<>?",
      )
      .run(text, task.id, text);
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
      this.syncGroups();
    });
  }
}
