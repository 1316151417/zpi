import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, isJsonObject, type UserMessage } from "@zpi-dev/ai";
import manifest from "../../../package.json" with { type: "json" };
import { isSessionEntry, maxSessionEntryBytes, validateMessage } from "../record-validation.ts";
import type { SessionEntry, SessionHeader } from "../session-manager.ts";
import { interruptedToolResult } from "../streaming-tool-journal.ts";
import type { IndexedSessionEntry } from "../transcript-store.ts";
import { entryKey, statement, withTransaction } from "./database.ts";
import {
  currentSelection,
  decodeToolResult,
  type MessageReference,
  type PendingWriter,
  readCompaction,
  readMessage,
  recoverCompactions,
  removePendingWrite,
  restoreCheckpointTools,
  stageAssistantCompletion,
  type ToolResultParts,
  touchSession,
  trackToolJournal,
  writeCompaction,
  writeMessage,
  writerFileId,
  writeToolResult,
} from "./messages.ts";

import { historyReference } from "./pinned-history.ts";
import { saveModelSelection } from "./runtime-entries.ts";

const prefix = "zpi/transcript/";
const timeline = "type glob 'zpi/transcript/*'";
const timelineRows = `from session_entry indexed by session_entry_session_idx where session_id=? and ${timeline}`;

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
    statement(
      db,
      `insert into session
      (id,project_id,parent_id,trace_id,task_type,slug,directory,path,title,title_source,version,permission,time_created,time_updated,time_title_updated)
      values(?,?,?,?,?,?,?,?,?,'first_input',?,?,?,?,?)`,
    ).run(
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
    statement(
      db,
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
  const row = statement(
    db,
    `select s.directory, json_remove(e.data,'$.sdkAgentId') as data from session s
    join session_entry e on e.id=s.id||':zpi-header' and e.session_id=s.id where s.id=?`,
  ).get(sessionId);
  return row ? { id: sessionId, ...JSON.parse(String(row.data)), cwd: String(row.directory) } : undefined;
}

function tail(db: DatabaseSync, sessionId: string) {
  return statement(
    db,
    `select rowid,json_extract(data,'$.id') as id,json_extract(data,'$.seq') as seq
    ${timelineRows} order by rowid desc limit 1`,
  ).get(sessionId);
}

// The first local side-chat entry follows the pinned prefix, even after a writer exits.
function logicalTail(db: DatabaseSync, sessionId: string) {
  const local = tail(db, sessionId);
  if (local) return local;
  const pin = historyReference(db, sessionId);
  return { id: pin?.lastId ?? null, seq: pin?.endSeq ?? 0 };
}

export function tailSequence(db: DatabaseSync, sessionId: string): number {
  return Number(logicalTail(db, sessionId).seq);
}

function firstInputTitle(message: UserMessage) {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(" ");
  const compact = text.trim().replace(/\s+/g, " ");
  return compact.length > 60 ? `${compact.slice(0, 57)}...` : compact;
}

function updateSessionMetadata(db: DatabaseSync, id: string, entry: SessionEntry, now: number) {
  if (entry.type === "session_info") {
    statement(db, "update session set title=?,title_source='custom',time_title_updated=? where id=?").run(
      entry.name,
      now,
      id,
    );
  } else if (entry.type === "model_change" || entry.type === "thinking_level_change") {
    let selection: NonNullable<ReturnType<typeof currentSelection>>;
    if (entry.type === "model_change") selection = { providerId: entry.provider, modelId: entry.modelId };
    else {
      const previous = currentSelection(db, id);
      if (!previous) return;
      selection = { ...previous, options: { ...previous.options, reasoningLevel: entry.thinkingLevel } };
    }
    saveModelSelection(db, id, selection, now);
  }
}

class EntryConflict extends Error {}

function dropUnpublishedUser(db: DatabaseSync, sessionId: string, id: string) {
  statement(
    db,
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
    const conflict = statement(
      db,
      `select 1 from session_entry where id=? union all
      select 1 from session_entry p join session_entry e on e.id=json_array(p.data->>'$.source',?)
      where p.id=? and e.data->>'$.seq'<=p.data->>'$.endSeq' limit 1`,
    ).get(entryKey(sessionId, entry.id), entry.id, `${sessionId}:pinned-history`);
    if (conflict) throw new EntryConflict("Duplicate session entry IDs");
    const last = logicalTail(db, sessionId);
    if (last.id !== entry.parentId) throw new EntryConflict("Invalid session entry chain: parent changed");
    return Number(last.seq) + 1;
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
    const message = entry.message;
    const stage = () =>
      writeMessage(db, sessionId, message, envelope, () => {
        if (hasActiveWriter(db, sessionId, activeAssistantId)) throw new ActiveWriterError();
      });
    // A string input has one indivisible content block. Commit it with its recovery marker
    // before publication. Multipart inputs retain their separately recoverable prefixes.
    reference = typeof message.content === "string" ? withTransaction(db, stage) : stage();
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
          const title = firstInputTitle(entry.message);
          if (title)
            statement(
              db,
              `update session set title=?,time_title_updated=?,title_message_id=?
          where id=? and title_source='first_input' and title_message_id is null`,
            ).run(title, time, (payload as MessageReference).messageId!, sessionId);
        }
      } else if (entry.type === "compaction") payload = writeCompaction(db, sessionId, entry);
      else payload = body;
      statement(
        db,
        "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,?,?,?,?)",
      ).run(
        entryKey(sessionId, id),
        sessionId,
        prefix + type,
        time,
        time,
        JSON.stringify({ ...payload, id, parentId, timestamp, seq }),
      );
      if (entry.type === "custom" && entry.customType === "zpi.streaming_tools")
        trackToolJournal(db, sessionId, activeAssistantId, entry);
      if (reference?.messageId) {
        removePendingWrite(db, reference.messageId);
        statement(
          db,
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
function decode(
  db: DatabaseSync,
  sessionId: string,
  row: Row,
  toolParts?: ToolResultParts,
): IndexedSessionEntry {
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
        message: readMessage(db, sessionId, { role, messageId, toolPartId, stringContent }, toolParts),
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
  const row = statement(
    db,
    `select type,data from session_entry where id=? and session_id=? and ${timeline}`,
  ).get(entryKey(sessionId, id), sessionId);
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
  const first = statement(
    db,
    `select rowid,data->>'$.seq' as seq ${timelineRows} order by rowid limit 1`,
  ).get(sessionId);
  if (!first || seq < Number(first.seq)) return undefined;
  let low = Number(first.rowid) + seq - Number(first.seq);
  let high = Number(last.rowid) - (Number(last.seq) - seq);
  const seek = statement(
    db,
    `select rowid,json_extract(data,'$.seq') as seq ${timelineRows}
    and rowid between ? and ? order by rowid limit 1`,
  );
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
  const row = statement(db, "select type,data from session_entry where rowid=? and session_id=?").get(
    position,
    sessionId,
  );
  return row ? decode(db, sessionId, row as unknown as Row) : undefined;
}

export function* readRange(
  db: DatabaseSync,
  sessionId: string,
  start: number,
  end: number,
  types?: readonly SessionEntry["type"][],
  toolParts?: ToolResultParts,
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
  for (const row of rows) yield decode(db, sessionId, row as unknown as Row, toolParts);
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
  const current = statement(db, "select data from part where id=? and session_id=?").get(partId, sessionId);
  if (!current) return;
  const part = JSON.parse(String(current.data));
  if (!part.zpiProvisionalResult && !["running", "pending"].includes(part.state.status)) return;
  const message = part.zpiProvisionalResult
    ? decodeToolResult(partId, part)
    : interruptedToolResult(part.callID, part.tool);
  const ref = writeToolResult(db, sessionId, message, { partId });
  appendEntry(
    db,
    sessionId,
    {
      type: "message",
      id: randomUUID(),
      parentId: logicalTail(db, sessionId).id as string | null,
      timestamp: new Date().toISOString(),
      message,
    },
    undefined,
    true,
    ref,
  );
}

function pendingWrites(db: DatabaseSync, sessionId: string): (PendingWriter | string)[] {
  return statement(db, "select data from session_entry where session_id=? and type='zpi/pending_write'")
    .all(sessionId)
    .map((row) => JSON.parse(String(row.data)));
}

function ownsWrite(db: DatabaseSync, writer: PendingWriter | undefined, nativePid?: number) {
  const pid = writer?.ownerPid ?? nativePid;
  return (!writer || writer.fileId === writerFileId(db)) && (pid === undefined || processIsAlive(pid));
}

export class ActiveWriterError extends Error {
  constructor() {
    super("storage: Session has an active writer. Reopen it after the turn ends.");
  }
}

/** Native recovery has already removed interrupted legacy (string) markers at this point. */
export function hasActiveWriter(
  db: DatabaseSync,
  sessionId: string,
  ownMessageId?: string,
  failedUserEntryId?: string,
) {
  return pendingWrites(db, sessionId).some((writer) => {
    const messageId = typeof writer === "string" ? writer : writer.messageId;
    if (ownMessageId && messageId === ownMessageId) return false;
    // A failed user publication can leave its provisional row. Only its author
    // may still settle admissions. The entry ID was minted by that manager.
    if (
      failedUserEntryId &&
      statement(
        db,
        "select 1 from message where id=? and session_id=? and data->>'$.zpiUnpublishedEntry.id'=?",
      ).get(messageId, sessionId, failedUserEntryId)
    )
      return false;
    return typeof writer === "string" || ownsWrite(db, writer);
  });
}

/** Return whether a live writer still owns this transcript. Readers must not commit its journal. */
export function recoverAssistantSteps(db: DatabaseSync, sessionId: string) {
  recoverCompactions(db, sessionId, processIsAlive);
  const dirty =
    "select coalesce(data->>'$.messageId',data->>'$') from session_entry where session_id=? and type='zpi/pending_write'";
  const markers = pendingWrites(db, sessionId);
  if (!markers.length) return false;
  const writers = new Map<string, PendingWriter>();
  const active = new Set<string>();
  for (const writer of markers) {
    if (typeof writer === "string") continue;
    writers.set(writer.messageId, writer);
    if (writer.ownerPid !== undefined && ownsWrite(db, writer)) active.add(writer.messageId);
  }
  // Older databases and steps without a tool journal only have per-message PID markers.
  function isActive(messageId: string, pid: number) {
    const writer = writers.get(messageId);
    if (writer?.ownerPid === undefined && ownsWrite(db, writer, pid)) active.add(messageId);
    return active.has(messageId);
  }
  const unpublished = statement(
    db,
    `select id,json_extract(data,'$.zpiUnpublishedEntry') as marker from message where id in (${dirty}) and json_type(data,'$.zpiUnpublishedEntry')='object' order by sequence`,
  ).all(sessionId);
  for (const row of unpublished) {
    const { ownerPid, stringContent, ...envelope } = JSON.parse(String(row.marker));
    if (isActive(String(row.id), Number(ownerPid))) continue;
    withTransaction(db, () => {
      if (
        !statement(
          db,
          "select 1 from message where id=? and json_type(data,'$.zpiUnpublishedEntry')='object'",
        ).get(row.id)
      )
        return;
      if (
        logicalTail(db, sessionId).id !== envelope.parentId ||
        statement(db, "select 1 from session_entry where id=?").get(entryKey(sessionId, envelope.id)) ||
        // Older writers could exit before the only text part committed. There is no prefix
        // to publish, even for an empty string. Never apply this to a published message.
        (stringContent && !statement(db, "select 1 from part where message_id=? limit 1").get(row.id))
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

  const rows = statement(
    db,
    `select id,json_extract(data,'$.zpi.writingPid') as pid from message
    where id in (${dirty}) and json_extract(data,'$.zpi.writingPid') is not null order by sequence`,
  ).all(sessionId);
  for (const row of rows) {
    if (isActive(String(row.id), Number(row.pid))) continue;
    withTransaction(db, () => {
      const messageId = String(row.id);
      if (
        !statement(db, "select 1 from message where id=? and json_extract(data,'$.zpi.writingPid')=?").get(
          messageId,
          row.pid,
        )
      )
        return;
      const writer = writers.get(messageId);
      let completed: AssistantMessage | undefined;
      if (writer?.checkpointId) {
        const checkpoint = readEntryById(db, sessionId, writer.checkpointId)?.entry;
        if (
          checkpoint?.type !== "custom" ||
          checkpoint.customType !== "zpi.streaming_tools" ||
          !isJsonObject(checkpoint.data) ||
          checkpoint.data.id !== writer.journalId ||
          checkpoint.data.responseComplete !== true
        )
          throw new Error("Missing streaming tool checkpoint");
        const declaration: unknown = checkpoint.data.assistant;
        validateMessage(declaration);
        if (declaration.role !== "assistant") throw new Error("Invalid streaming tool checkpoint");
        completed = declaration;
        restoreCheckpointTools(db, sessionId, messageId, declaration);
      }
      const message = readMessage(db, sessionId, { role: "assistant", messageId });
      if (message.role !== "assistant") throw new Error("Invalid interrupted assistant step");
      const timestamp = new Date().toISOString();
      appendEntry(
        db,
        sessionId,
        {
          type: "message",
          id: randomUUID(),
          parentId: logicalTail(db, sessionId).id as string | null,
          timestamp,
          // Aborted declarations are dropped from provider context, orphaning completed tool effects.
          message: completed
            ? { ...completed, content: message.content }
            : writer?.journalId && message.content.some((block) => block.type === "toolCall")
              ? { ...message, stopReason: "toolUse" }
              : { ...message, stopReason: "aborted", errorMessage: "Assistant step interrupted" },
        },
        messageId,
        true,
      );
      const tools = statement(
        db,
        "select id from part where message_id=? and json_extract(data,'$.type')='tool' order by coalesce(data->>'$.blockIndex',sequence),sequence",
      ).all(messageId);
      for (const tool of tools) publishInterruptedTool(db, sessionId, String(tool.id));
    });
  }
  // The runtime can exit after publishing the assistant declaration or persisting a tool output
  // but before publishing its separate SDK toolResult entry. Use native facts at that boundary.
  const unfinished = statement(
    db,
    `select p.id,p.message_id,coalesce(json_extract(p.data,'$.zpiResultPid'),json_extract(m.data,'$.zpi.toolWriterPid')) as pid
    from part p join message m on m.id=p.message_id where p.message_id in (${dirty}) and json_extract(p.data,'$.type')='tool'
      and (json_extract(p.data,'$.zpiProvisionalResult')=1 or
        (json_extract(m.data,'$.zpi.toolWriterPid') is not null and json_extract(p.data,'$.state.status') in ('pending','running')))
    order by m.sequence,coalesce(p.data->>'$.blockIndex',p.sequence),p.sequence`,
  ).all(sessionId);
  for (const row of unfinished) {
    if (isActive(String(row.message_id), Number(row.pid))) continue;
    withTransaction(db, () => publishInterruptedTool(db, sessionId, String(row.id)));
  }
  return active.size > 0;
}
