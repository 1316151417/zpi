import type { DatabaseSync } from "node:sqlite";
import type { PromptSystemMessage } from "../transcript-store.ts";

export function forkSessionTitle(title: string): string {
  return title.replace(/(?:\((\d+)\))?$/, (_suffix, n: string | undefined) => `(${BigInt(n ?? 1) + 1n})`);
}
function save(db: DatabaseSync, sessionId: string, id: string, type: string, data: unknown) {
  const now = Date.now();
  db.prepare(`insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,?,?,?,?)
    on conflict(id) do update set data=excluded.data,time_updated=excluded.time_updated`).run(
    id,
    sessionId,
    type,
    now,
    now,
    JSON.stringify(data),
  );
}
export function initializeForkMetadata(db: DatabaseSync, id: string, parentId?: string, taskType?: string) {
  if (!parentId || (taskType !== "fork" && taskType !== "selection_side_chat")) return;
  const prompt = db
    .prepare("select data from session_entry where id=? and json_extract(data,'$.system') is not null")
    .get(parentId + ":runtime-prompt-snapshot");
  if (prompt)
    save(db, id, id + ":runtime-prompt-snapshot", "runtime/prompt_snapshot", JSON.parse(String(prompt.data)));
  const parent = db.prepare("select title from session where id=?").get(parentId);
  if (parent)
    db.prepare("update session set title=?,title_source='generated' where id=?").run(
      taskType === "fork" ? forkSessionTitle(String(parent.title)) : "Selection side chat",
      id,
    );
}
export function readForkCommand(db: DatabaseSync, parent: string, commandId: string): string | undefined {
  const row = db
    .prepare(
      "select json_extract(data,'$.ack.result.sessionId') as id from session_entry where id=? and session_id=? and type='v4/command_fact'",
    )
    .get(`v4_command_fact:child:${parent}:${commandId}`, parent);
  if (!row) return undefined;
  if (
    typeof row.id !== "string" ||
    !db
      .prepare("select 1 from session where id=? and parent_id=? and time_deleted is null")
      .get(row.id, parent)
  )
    throw new Error("Missing session referenced by fork command");
  return row.id;
}

export function recordForkCommand(
  db: DatabaseSync,
  parent: string,
  child: string,
  targetEntry: string | undefined,
  commandId: string,
  kind: "forkAssistant" | "createSelectionSideSession",
) {
  const target = targetEntry
    ? db
        .prepare(
          "select json_extract(data,'$.messageId') as id from session_entry where id=? and session_id=?",
        )
        .get(JSON.stringify([parent, targetEntry]), parent)?.id
    : undefined;
  save(db, parent, `v4_command_fact:child:${parent}:${commandId}`, "v4/command_fact", {
    source: "child",
    ack: {
      commandId,
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: kind, sessionId: child },
    },
    metadata: { forkOrigin: { parentSessionId: parent, ...(target ? { targetMessageId: target } : {}) } },
  });
}
export function promptSnapshot(
  db: DatabaseSync,
  id: string,
  provider: string,
  model: string,
  system: PromptSystemMessage[],
) {
  const row = db
    .prepare(
      "select s.task_type,e.data from session s left join session_entry e on e.id=s.id||':runtime-prompt-snapshot' where s.id=?",
    )
    .get(id);
  if (!row || !["interactive", "fork", "selection_side_chat"].includes(String(row.task_type))) return system;
  const saved = row.data ? JSON.parse(String(row.data)) : undefined;
  if (saved?.model?.providerId === provider && saved.model.modelId === model && Array.isArray(saved.system))
    return saved.system as PromptSystemMessage[];
  save(db, id, id + ":runtime-prompt-snapshot", "runtime/prompt_snapshot", {
    model: { providerId: provider, modelId: model },
    system,
  });
  return system;
}
export function clearPromptSnapshot(db: DatabaseSync, id: string) {
  db.prepare(
    "update session_entry set data=?,time_updated=? where id=? and session_id=? and json_type(data,'$.system')='array'",
  ).run(JSON.stringify({ cleared: true }), Date.now(), id + ":runtime-prompt-snapshot", id);
}
