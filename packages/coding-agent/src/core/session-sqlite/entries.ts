import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import manifest from "../../../package.json" with { type: "json" };
import { isSessionEntry, maxSessionEntryBytes } from "../record-validation.ts";
import type { SessionEntry, SessionHeader } from "../session-manager.ts";
import type { IndexedSessionEntry } from "../transcript-store.ts";
import { withTransaction } from "./database.ts";
import {
  currentSelection,
  decodeToolResult,
  type MessageReference,
  readCompaction,
  readMessage,
  recoverCompactions,
  removePendingWrite,
  stageAssistantCompletion,
  touchSession,
  writeCompaction,
  writeMessage,
  writeToolResult,
} from "./messages.ts";

const prefix = "zpi/transcript/";
const timeline = "type glob 'zpi/transcript/*'";
const timelineRows = `from session_entry indexed by session_entry_session_idx where session_id=? and ${timeline}`;
const entryKey = (sessionId: string, id: string) => JSON.stringify([sessionId, id]);

function slugify(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "session"
  );
}

export function sessionProjectId(cwd: string) {
  return `proj_${slugify(cwd).slice(0, 80)}`;
}

export function sdkChildSessionId(parentId: string, agentId: string): string {
  // The dot reserves this namespace outside the SDK's public [a-zA-Z0-9_-] IDs.
  return `child.${createHash("sha256")
    .update(JSON.stringify([parentId, agentId]))
    .digest("hex")}`;
}

export function createSession(
  db: DatabaseSync,
  header: SessionHeader,
  parentId?: string | null,
  taskType = "interactive",
  sdkAgentId?: string,
) {
  return withTransaction(db, () => {
    const time = Date.parse(header.timestamp);
    const { id: publicId, cwd, ...original } = header;
    const id = parentId && sdkAgentId !== undefined ? sdkChildSessionId(parentId, sdkAgentId) : publicId;
    db.prepare(`insert into session
      (id,project_id,parent_id,trace_id,task_type,slug,directory,path,title,title_source,version,permission,time_created,time_updated,time_title_updated)
      values(?,?,?,?,?,?,?,?,?,'first_input',?,?,?,?,?)`).run(
      id,
      sessionProjectId(cwd),
      parentId ?? null,
      randomUUID(),
      taskType,
      slugify(id),
      cwd,
      cwd,
      "Untitled session",
      manifest.version,
      JSON.stringify({ mode: "build" }),
      time,
      time,
      time,
    );
    db.prepare(
      "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,'zpi/header',?,?,?)",
    ).run(
      `${id}:zpi-header`,
      id,
      time,
      time,
      JSON.stringify({
        ...original,
        ...(id !== publicId ? { id: publicId } : {}),
        ...(sdkAgentId !== undefined && sdkAgentId !== publicId ? { sdkAgentId } : {}),
      }),
    );
    return id;
  });
}

export function readHeader(db: DatabaseSync, sessionId: string): SessionHeader | undefined {
  const row = db
    .prepare(`select s.directory, json_remove(e.data,'$.sdkAgentId') as data from session s
    join session_entry e on e.id=s.id||':zpi-header' and e.session_id=s.id where s.id=?`)
    .get(sessionId);
  return row ? { id: sessionId, ...JSON.parse(String(row.data)), cwd: String(row.directory) } : undefined;
}

function tail(db: DatabaseSync, sessionId: string) {
  return db
    .prepare(`select rowid,json_extract(data,'$.id') as id,json_extract(data,'$.seq') as seq
    ${timelineRows} order by rowid desc limit 1`)
    .get(sessionId);
}

export function tailSequence(db: DatabaseSync, sessionId: string): number {
  return Number(tail(db, sessionId)?.seq ?? 0);
}

function updateSessionMetadata(db: DatabaseSync, id: string, entry: SessionEntry, now: number) {
  if (entry.type === "session_info") {
    db.prepare("update session set title=?,title_source='custom',time_title_updated=? where id=?").run(
      entry.name,
      now,
      id,
    );
  } else if (entry.type === "model_change" || entry.type === "thinking_level_change") {
    const key = `${id}:runtime-model-selection`;
    let selection: NonNullable<ReturnType<typeof currentSelection>>;
    if (entry.type === "model_change") selection = { providerId: entry.provider, modelId: entry.modelId };
    else {
      const previous = currentSelection(db, id);
      if (!previous) return;
      selection = { ...previous, options: { ...previous.options, reasoningLevel: entry.thinkingLevel } };
    }
    db.prepare(`insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,'runtime/model_selection',?,?,?)
      on conflict(id) do update set time_updated=excluded.time_updated,data=json_set(session_entry.data,'$.modelSelection',json_extract(excluded.data,'$.modelSelection'))`).run(
      key,
      id,
      now,
      now,
      JSON.stringify({ modelSelection: selection }),
    );
  }
}

class EntryConflict extends Error {}

function dropUnpublishedUser(db: DatabaseSync, sessionId: string, id: string) {
  db.prepare(
    "delete from message where id=? and session_id=? and json_type(data,'$.zpiUnpublishedEntry')='object'",
  ).run(id, sessionId);
  removePendingWrite(db, id);
}

export function appendEntry(
  db: DatabaseSync,
  sessionId: string,
  entry: SessionEntry,
  activeAssistantId?: string,
  recovering = false,
  restoredMessage?: MessageReference,
): number {
  if (!isSessionEntry(entry) || Buffer.byteLength(JSON.stringify(entry)) > maxSessionEntryBytes)
    throw new Error("Invalid session entry or exceeds 8 MiB");
  const nextSequence = () => {
    if (db.prepare("select 1 from session_entry where id=?").get(entryKey(sessionId, entry.id)))
      throw new EntryConflict("Duplicate session entry IDs");
    const last = tail(db, sessionId);
    if ((last?.id ?? null) !== entry.parentId)
      throw new EntryConflict("Invalid session entry chain: parent changed");
    return Number(last?.seq ?? 0) + 1;
  };
  // Live assistant output is written part by part before the terminal info update. Forks, migration,
  // and compact bundles already own their transaction. The public entry becomes visible with completion.
  let reference = restoredMessage;
  if (
    !db.isTransaction &&
    entry.type === "message" &&
    entry.message.role === "user" &&
    !entry.message.synthetic
  ) {
    nextSequence();
    const { message: _body, ...envelope } = entry;
    reference = writeMessage(db, sessionId, entry.message, envelope);
  }
  let complete: (() => MessageReference) | undefined;
  if (activeAssistantId && entry.type === "message" && entry.message.role === "assistant") {
    nextSequence();
    complete = stageAssistantCompletion(db, sessionId, entry.message, activeAssistantId, recovering);
  }
  try {
    return withTransaction(db, () => {
      const seq = nextSequence();
      const time = Date.parse(entry.timestamp);
      const { type, id, parentId, timestamp, ...body } = entry;
      let payload: object;
      if (entry.type === "message") {
        const { message: _message, ...rest } = body as { message: unknown };
        payload = {
          ...rest,
          ...(reference ?? (complete ? complete() : writeMessage(db, sessionId, entry.message))),
        };
        if (entry.message.role === "user" && !entry.message.synthetic) {
          const text =
            typeof entry.message.content === "string"
              ? entry.message.content
              : entry.message.content
                  .filter((block) => block.type === "text")
                  .map((block) => block.text)
                  .join(" ");
          const compact = text.trim().replace(/\s+/g, " ");
          if (compact)
            db.prepare(`update session set title=?,time_title_updated=?,title_message_id=?
          where id=? and title_source='first_input' and title_message_id is null`).run(
              compact.length > 60 ? `${compact.slice(0, 57)}...` : compact,
              time,
              (payload as MessageReference).messageId!,
              sessionId,
            );
        }
      } else if (entry.type === "compaction") payload = writeCompaction(db, sessionId, entry);
      else payload = body;
      db.prepare(
        "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,?,?,?,?)",
      ).run(
        entryKey(sessionId, id),
        sessionId,
        prefix + type,
        time,
        time,
        JSON.stringify({ ...payload, id, parentId, timestamp, seq }),
      );
      if (reference?.messageId) {
        removePendingWrite(db, reference.messageId);
        db.prepare(
          "update message set data=json_remove(data,'$.zpiUnpublishedEntry') where id=? and session_id=?",
        ).run(reference.messageId, sessionId);
      }
      updateSessionMetadata(db, sessionId, entry, time);
      touchSession(db, sessionId, time);
      return seq;
    });
  } catch (error) {
    // Two independent writers may stage bodies against the same parent. Only the published
    // winner owns the next SDK sequence. Remove this writer's provisional native rows.
    if (error instanceof EntryConflict && reference?.messageId && !restoredMessage) {
      const id = reference.messageId;
      withTransaction(db, () => dropUnpublishedUser(db, sessionId, id));
    }
    throw error;
  }
}

interface Row {
  type: string;
  data: string;
}
function decode(db: DatabaseSync, sessionId: string, row: Row): IndexedSessionEntry {
  const { seq, ...fields } = JSON.parse(row.data);
  const type = row.type.slice(prefix.length);
  if (type === "message") {
    const {
      role,
      messageId,
      toolPartId,
      provider: _provider,
      model: _model,
      stringContent,
      ...identity
    } = fields;
    return {
      seq,
      entry: {
        ...identity,
        type,
        message: readMessage(db, sessionId, { role, messageId, toolPartId, stringContent }),
      },
    };
  }
  if (type === "compaction") {
    const { messageId, ...identity } = fields;
    return { seq, entry: { ...identity, ...readCompaction(db, sessionId, messageId), type } };
  }
  return { seq, entry: { ...fields, type } };
}

export function readEntryById(
  db: DatabaseSync,
  sessionId: string,
  id: string,
): IndexedSessionEntry | undefined {
  const row = db
    .prepare(`select type,data from session_entry where id=? and session_id=? and ${timeline}`)
    .get(entryKey(sessionId, id), sessionId);
  return row ? decode(db, sessionId, row as unknown as Row) : undefined;
}

/** Locate a dense logical sequence on the existing (session_id,rowid) index. Other sessions
 * and runtime facts can create gaps in the physical rowids. Binary search avoids reading or
 * parsing all earlier entries when opening an old history page. */
function physicalRow(
  db: DatabaseSync,
  sessionId: string,
  seq: number,
  last = tail(db, sessionId),
): number | undefined {
  if (!last || seq < 1 || seq > Number(last.seq)) return undefined;
  if (seq === last.seq) return Number(last.rowid);
  const first = db.prepare(`select rowid ${timelineRows} order by rowid limit 1`).get(sessionId);
  if (!first) return undefined;
  let low = Number(first.rowid) + seq - 1;
  let high = Number(last.rowid) - (Number(last.seq) - seq);
  const seek = db.prepare(`select rowid,json_extract(data,'$.seq') as seq ${timelineRows}
    and rowid between ? and ? order by rowid limit 1`);
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const found = seek.get(sessionId, mid, high);
    if (found && found.seq === seq) return Number(found.rowid);
    if (!found || Number(found.seq) > seq) high = mid - 1;
    else low = Number(found.rowid) + (seq - Number(found.seq));
  }
  return low === high ? low : undefined;
}

export function readEntry(db: DatabaseSync, sessionId: string, seq: number): IndexedSessionEntry | undefined {
  const position = physicalRow(db, sessionId, seq);
  if (position === undefined) return undefined;
  const row = db
    .prepare("select type,data from session_entry where rowid=? and session_id=?")
    .get(position, sessionId);
  return row ? decode(db, sessionId, row as unknown as Row) : undefined;
}

export function* readRange(
  db: DatabaseSync,
  sessionId: string,
  start: number,
  end: number,
  types?: readonly SessionEntry["type"][],
): Generator<IndexedSessionEntry, undefined> {
  start = Math.max(1, start);
  if (start > end || (types && !types.length)) return;
  const bounds = tail(db, sessionId);
  if (!bounds) return;
  const first = physicalRow(db, sessionId, start, bounds);
  if (first === undefined) return;
  const last = physicalRow(db, sessionId, Math.min(end, Number(bounds.seq)), bounds);
  if (last === undefined) return;
  const filter = types ? ` and type in (${types.map(() => "?").join(",")})` : "";
  const rows = db
    .prepare(`select type,data ${timelineRows}
    and rowid between ? and ? ${filter} order by rowid`)
    .iterate(sessionId, first, last, ...(types?.map((type) => prefix + type) ?? []));
  for (const row of rows) yield decode(db, sessionId, row as unknown as Row);
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function publishInterruptedTool(db: DatabaseSync, sessionId: string, partId: string) {
  const current = db.prepare("select data from part where id=? and session_id=?").get(partId, sessionId);
  if (!current) return;
  const part = JSON.parse(String(current.data));
  if (!part.zpiProvisionalResult && !["running", "pending"].includes(part.state.status)) return;
  const message = part.zpiProvisionalResult
    ? decodeToolResult(partId, part)
    : {
        role: "toolResult" as const,
        toolCallId: part.callID,
        toolName: part.tool,
        timestamp: Date.now(),
        isError: true,
        content: [{ type: "text" as const, text: "Tool execution interrupted" }],
      };
  const ref = writeToolResult(db, sessionId, message, { partId });
  appendEntry(
    db,
    sessionId,
    {
      type: "message",
      id: randomUUID(),
      parentId: (tail(db, sessionId)?.id ?? null) as string | null,
      timestamp: new Date().toISOString(),
      message,
    },
    undefined,
    true,
    ref,
  );
}

/** Reconcile only steps whose writer exited. A history reader may open a still-running session. */
export function recoverAssistantSteps(db: DatabaseSync, sessionId: string) {
  recoverCompactions(db, sessionId, processIsAlive);
  const dirty =
    "select json_extract(data,'$') from session_entry where session_id=? and type='zpi/pending_write'";
  if (!db.prepare(`${dirty} limit 1`).get(sessionId)) return;
  const unpublished = db
    .prepare(
      `select id,json_extract(data,'$.zpiUnpublishedEntry') as marker from message where id in (${dirty}) and json_type(data,'$.zpiUnpublishedEntry')='object' order by sequence`,
    )
    .all(sessionId);
  for (const row of unpublished) {
    const { ownerPid, stringContent, ...envelope } = JSON.parse(String(row.marker));
    if (processIsAlive(Number(ownerPid))) continue;
    withTransaction(db, () => {
      if (
        !db
          .prepare("select 1 from message where id=? and json_type(data,'$.zpiUnpublishedEntry')='object'")
          .get(row.id)
      )
        return;
      if (
        (tail(db, sessionId)?.id ?? null) !== envelope.parentId ||
        db.prepare("select 1 from session_entry where id=?").get(entryKey(sessionId, envelope.id))
      ) {
        dropUnpublishedUser(db, sessionId, String(row.id));
        return;
      }
      const reference: MessageReference = { role: "user", messageId: String(row.id), stringContent };
      appendEntry(
        db,
        sessionId,
        {
          ...envelope,
          message: readMessage(db, sessionId, reference),
        },
        undefined,
        true,
        reference,
      );
    });
  }

  const rows = db
    .prepare(`select id,json_extract(data,'$.zpi.writingPid') as pid from message
    where id in (${dirty}) and json_extract(data,'$.zpi.writingPid') is not null order by sequence`)
    .all(sessionId);
  for (const row of rows) {
    if (processIsAlive(Number(row.pid))) continue;
    withTransaction(db, () => {
      const messageId = String(row.id);
      if (
        !db
          .prepare("select 1 from message where id=? and json_extract(data,'$.zpi.writingPid')=?")
          .get(messageId, row.pid)
      )
        return;
      const message = readMessage(db, sessionId, { role: "assistant", messageId });
      if (message.role !== "assistant") throw new Error("Invalid interrupted assistant step");
      const timestamp = new Date().toISOString();
      appendEntry(
        db,
        sessionId,
        {
          type: "message",
          id: randomUUID(),
          parentId: (tail(db, sessionId)?.id ?? null) as string | null,
          timestamp,
          message: { ...message, stopReason: "aborted", errorMessage: "Assistant step interrupted" },
        },
        messageId,
        true,
      );
      const tools = db
        .prepare(
          "select id from part where message_id=? and json_extract(data,'$.type')='tool' order by sequence",
        )
        .all(messageId);
      for (const tool of tools) publishInterruptedTool(db, sessionId, String(tool.id));
    });
  }
  // The runtime can exit after publishing the assistant declaration or persisting a tool output
  // but before publishing its separate SDK toolResult entry. Use native facts at that boundary.
  const unfinished = db
    .prepare(`select p.id,coalesce(json_extract(p.data,'$.zpiResultPid'),json_extract(m.data,'$.zpi.toolWriterPid')) as pid
    from part p join message m on m.id=p.message_id where p.message_id in (${dirty}) and json_extract(p.data,'$.type')='tool'
      and (json_extract(p.data,'$.zpiProvisionalResult')=1 or
        (json_extract(m.data,'$.zpi.toolWriterPid') is not null and json_extract(p.data,'$.state.status') in ('pending','running')))
    order by m.sequence,p.sequence`)
    .all(sessionId);
  for (const row of unfinished) {
    if (processIsAlive(Number(row.pid))) continue;
    withTransaction(db, () => publishInterruptedTool(db, sessionId, String(row.id)));
  }
}
