import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type {
  AssistantMessage,
  ImageContent,
  JsonObject,
  Message,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@zpi-dev/ai";
import { isJsonObject } from "@zpi-dev/ai";
import type { CompactionEntry, SessionEntry } from "../session-manager.ts";
import { compactSummaryContent } from "../session-manager.ts";

import { entryKey, statement, withTransaction } from "./database.ts";

import { pinnedHistory } from "./pinned-history.ts";
import type { NativeModelSelection } from "./runtime-entries.ts";

type Block = TextContent | ImageContent | ToolCall | ThinkingContent;
type StoredPart =
  | { type: "text" | "reasoning"; text: string; zpi?: object }
  | { type: "file"; mime: string; url: string; filename?: string; zpi?: object }
  | ToolPart;

interface ToolPart {
  type: "tool";
  tool: string;
  callID: string;
  zpiProviderCallId?: string;
  blockIndex?: number;
  zpi?: object;
  state: {
    status: "pending" | "running" | "completed" | "error";
    input: JsonObject;
    raw?: string;
    title?: string;
    output?: string;
    error?: string;
    metadata?: {
      zpi: { fields: object; layout: Array<{ length: number; extra?: object } | { attachment: number }> };
    };
    attachments?: StoredPart[];
    time?: { start: number; end: number };
  };
}

function extra(fields: object) {
  return Object.keys(fields).length ? { zpi: fields } : {};
}

function nativePart(block: Block, timestamp: number, index?: number) {
  const time = { start: timestamp, end: timestamp };
  const order = index === undefined ? {} : { blockIndex: index };
  switch (block.type) {
    case "text": {
      const { type, text, ...fields } = block;
      return { type, text, time, ...order, ...extra(fields) };
    }
    case "thinking": {
      const { type: _type, thinking, ...fields } = block;
      return { type: "reasoning", text: thinking, time, ...order, ...extra(fields) };
    }
    case "toolCall": {
      const { type: _type, name, id, arguments: input, ...fields } = block;
      return {
        type: "tool",
        tool: name,
        callID: id,
        state: { status: "pending", input, raw: "" },
        ...order,
        ...extra(fields),
      };
    }
    case "image": {
      const { type: _type, name, data, mimeType, ...fields } = block;
      return {
        type: "file",
        mime: mimeType,
        filename: name,
        url: `data:${mimeType};base64,${data}`,
        ...extra(fields),
      };
    }
  }
}

function decodePart(part: StoredPart): Block {
  if (part.type === "tool")
    return {
      ...part.zpi,
      type: "toolCall",
      name: part.tool,
      id: part.zpiProviderCallId ?? part.callID,
      arguments: part.state.input,
    };
  if (part.type === "file")
    return {
      ...part.zpi,
      type: "image",
      ...(part.filename === undefined ? {} : { name: part.filename }),
      data: part.url.slice(part.url.indexOf(";base64,") + 8),
      mimeType: part.mime,
    };
  if (part.type === "reasoning") return { ...part.zpi, type: "thinking", thinking: part.text };
  return { ...part.zpi, type: "text", text: part.text };
}

function sortableId(prefix: "msg" | "part") {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID()}`;
}

function pendingWriteId(messageId: string) {
  return `zpi:pending-write:${messageId}`;
}
export function removePendingWrite(db: DatabaseSync, messageId: string) {
  statement(db, "delete from session_entry where id=?").run(pendingWriteId(messageId));
}

// VACUUM INTO retains live PIDs, but the copied file has no writer. Resolve aliases by
// file identity once per connection, without storing the path in the transcript.
const fileIds = new WeakMap<DatabaseSync, string>();
export function writerFileId(db: DatabaseSync) {
  const cached = fileIds.get(db);
  if (cached) return cached;
  const path = db.location();
  if (!path) return "memory";
  const { dev, ino } = statSync(path, { bigint: true });
  const id = ino ? `${dev}:${ino}` : createHash("sha256").update(path).digest("hex");
  fileIds.set(db, id);
  return id;
}

export interface PendingWriter {
  messageId: string;
  fileId: string;
  journalId?: string;
  ownerPid?: number;
  checkpointId?: string;
}

/** Keep the existing native marker until the journal commit, even after the last result. */
export function trackToolJournal(
  db: DatabaseSync,
  sessionId: string,
  messageId: string | undefined,
  entry: Extract<SessionEntry, { type: "custom" }>,
) {
  const { data } = entry;
  if (!isJsonObject(data) || typeof data.id !== "string") return;
  if (data.committed === true) {
    const row = statement(
      db,
      `update session_entry set data=json_quote(data->>'$.messageId')
      where session_id=? and type='zpi/pending_write' and data->>'$.journalId'=? returning data->>'$' as messageId`,
    ).get(sessionId, data.id);
    if (row) removeFinishedWrite(db, String(row.messageId));
    return;
  }
  if (!messageId || !Array.isArray(data.results) || data.results.length) return;
  const checkpoint = data.responseComplete === true ? entry.id : null;
  statement(
    db,
    `update session_entry set data=json_set(data,'$.journalId',?,'$.ownerPid',?,'$.checkpointId',?)
    where id=? and session_id=? and (data->>'$.journalId' is null or ? is not null)`,
  ).run(data.id, process.pid, checkpoint, pendingWriteId(messageId), sessionId, checkpoint);
}

function removeFinishedWrite(db: DatabaseSync, messageId: string) {
  if (
    statement(
      db,
      "select 1 from message where id=? and (json_type(data,'$.zpi.writingPid') is not null or json_type(data,'$.zpi.toolWriterPid') is not null)",
    ).get(messageId)
  )
    return;
  if (
    statement(
      db,
      "select 1 from part where message_id=? and json_extract(data,'$.zpiProvisionalResult')=1 limit 1",
    ).get(messageId)
  )
    return;
  statement(db, "delete from session_entry where id=? and data->>'$.journalId' is null").run(
    pendingWriteId(messageId),
  );
}
export function touchSession(db: DatabaseSync, sessionId: string, time: number) {
  statement(db, "update session set time_updated=max(time_updated,?) where id=?").run(time, sessionId);
}

function insertMessage(
  db: DatabaseSync,
  sessionId: string,
  time: number,
  data: object,
  recoverable = false,
): string {
  if (recoverable)
    return withTransaction(db, () => {
      const id = insertMessage(db, sessionId, time, data);
      // A snapshot can be taken before user publication or the first tool journal record.
      const marker: PendingWriter = { messageId: id, fileId: writerFileId(db) };
      statement(
        db,
        "insert into session_entry (id,session_id,type,time_created,time_updated,data) values(?,?,'zpi/pending_write',?,?,?)",
      ).run(pendingWriteId(id), sessionId, time, time, JSON.stringify(marker));
      return id;
    });
  const id = sortableId("msg");
  statement(
    db,
    `insert into message(id,session_id,time_created,time_updated,data,sequence)
    values(?,?,?,?,?,(select coalesce(max(sequence),-1)+1 from message where session_id=?))`,
  ).run(id, sessionId, time, time, JSON.stringify(data), sessionId);
  touchSession(db, sessionId, time);
  return id;
}

function insertPart(db: DatabaseSync, sessionId: string, messageId: string, time: number, data: object) {
  return withTransaction(db, () => {
    const id = sortableId("part");
    const updated = Date.now();
    statement(
      db,
      `insert into part(id,session_id,message_id,time_created,time_updated,data,sequence)
    values(?,?,?,?,?,?,(select coalesce(max(sequence),-1)+1 from part where message_id=?))`,
    ).run(id, sessionId, messageId, time, updated, JSON.stringify(data), messageId);
    touchSession(db, sessionId, updated);
    return id;
  });
}

function visibility(origin: string, kind: string, visible: boolean) {
  return {
    origin,
    kind,
    uiVisibility: visible ? "visible" : "hidden",
    providerVisibility: "visible",
    transcriptVisibility: visible ? "visible" : "hidden",
  };
}

export function currentSelection(db: DatabaseSync, id: string): NativeModelSelection | undefined {
  const selection = statement(
    db,
    "select json_extract(data,'$.modelSelection') as model from session_entry where id=?",
  ).get(`${id}:runtime-model-selection`)?.model;
  return selection ? JSON.parse(String(selection)) : undefined;
}

function userInfo(db: DatabaseSync, id: string, time: number) {
  const modelSelection = currentSelection(db, id);
  return {
    role: "user",
    time: { created: time },
    agent: "zpi-agent",
    modelSelection,
    model: modelSelection
      ? {
          providerID: modelSelection.providerId,
          modelID: modelSelection.modelId,
          variant: modelSelection.options?.reasoningLevel,
        }
      : {},
  };
}

function assistantInfo(db: DatabaseSync, sessionId: string, message: AssistantMessage) {
  const { role, timestamp, provider, model, stopReason, usage, content: _content, ...fields } = message;
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoning, ...usageFields } = usage;
  const parent = statement(
    db,
    `select id from message where session_id=? and json_extract(data,'$.role')='user'
    order by sequence desc limit 1`,
  ).get(sessionId);
  const cwd = statement(db, "select directory from session where id=?").get(sessionId)?.directory;
  return {
    role,
    time: { created: timestamp, completed: timestamp },
    parentID: parent?.id,
    providerId: provider,
    modelId: model,
    mode: "build",
    agent: "zpi-agent",
    path: { cwd, root: cwd },
    cost: usage.cost.total,
    tokens: {
      input,
      output,
      total: totalTokens,
      reasoning: reasoning ?? 0,
      cache: { read: cacheRead, write: cacheWrite },
    },
    reasoningLevel: message.thinkingLevel,
    finish: stopReason,
    semantics: visibility("agent_runtime", "assistant_response", true),
    zpi: { ...fields, usageFields, hasReasoning: reasoning !== undefined },
  };
}

export interface MessageReference {
  messageId?: string;
  toolPartId?: string;
  role: Message["role"];
  stringContent?: boolean;
  provider?: string;
  model?: string;
}

/** Each agent step has a durable assistant row before any output is available. */
export function beginAssistantStep(db: DatabaseSync, sessionId: string, message: AssistantMessage): string {
  return insertAssistantStep(db, sessionId, assistantInfo(db, sessionId, message));
}
function insertAssistantStep(db: DatabaseSync, sessionId: string, info: ReturnType<typeof assistantInfo>) {
  const { finish: _finish, ...partial } = info;
  const id = insertMessage(
    db,
    sessionId,
    info.time.created,
    {
      ...partial,
      time: { created: info.time.created },
      zpi: { ...partial.zpi, writingPid: process.pid },
    },
    true,
  );
  insertPart(db, sessionId, id, Date.now(), { type: "step-start" });
  return id;
}

function findToolPart(db: DatabaseSync, sessionId: string, messageId: string, callId: string) {
  return statement(
    db,
    "select id,data,message_id,time_created from part where message_id=? and session_id=? and json_extract(data,'$.callID')=? order by sequence desc limit 1",
  ).get(messageId, sessionId, callId);
}

export function startAssistantTool(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  call: ToolCall,
  blockIndex?: number,
) {
  const existing = findToolPart(db, sessionId, messageId, call.id);
  const now = Date.now();
  if (existing) {
    statement(
      db,
      "update part set data=json_set(data,'$.state.status','running','$.state.time',json_object('start',?)),time_updated=? where id=? and json_extract(data,'$.state.status')='pending'",
    ).run(now, now, existing.id);
    touchSession(db, sessionId, now);
    return;
  }
  const part = nativePart(call, now, blockIndex);
  insertPart(db, sessionId, messageId, now, {
    ...part,
    state: { status: "running", input: call.arguments, time: { start: now } },
  });
}

export function settleAssistantTool(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  message: ToolResultMessage,
) {
  withTransaction(db, () => writeToolResult(db, sessionId, message, { streamingFor: messageId }));
}

function writeAssistantBlock(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  timestamp: number,
  block: Block,
  index: number,
) {
  const part = nativePart(block, timestamp, index);
  const existing = block.type === "toolCall" ? findToolPart(db, sessionId, messageId, block.id) : undefined;
  if (existing) {
    const old = JSON.parse(String(existing.data));
    statement(db, "update part set data=?,time_updated=? where id=?").run(
      JSON.stringify({ ...old, ...part, state: { ...old.state, input: (block as ToolCall).arguments } }),
      Date.now(),
      existing.id,
    );
  } else insertPart(db, sessionId, messageId, timestamp, part);
}

/** The final journal lists only tools. Keep any text and reasoning already staged in their slots. */
export function restoreCheckpointTools(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  checkpoint: AssistantMessage,
) {
  const occupied = new Set(
    statement(
      db,
      `select data->>'$.blockIndex' as idx from part
    where message_id=? and data->>'$.type'!='tool' and data->>'$.blockIndex' is not null`,
    )
      .all(messageId)
      .map((row) => Number(row.idx)),
  );
  let index = 0;
  for (const block of checkpoint.content) {
    if (block.type !== "toolCall") throw new Error("Invalid streaming tool declaration");
    while (occupied.has(index)) index++;
    writeAssistantBlock(db, sessionId, messageId, checkpoint.timestamp, block, index++);
  }
}

export function stageAssistantCompletion(
  db: DatabaseSync,
  sessionId: string,
  message: AssistantMessage,
  activeId?: string,
  recovering = false,
): () => MessageReference {
  const info = assistantInfo(db, sessionId, message);
  const pending =
    activeId &&
    statement(
      db,
      "select time_created from message where id=? and session_id=? and json_extract(data,'$.zpi.writingPid') is not null",
    ).get(activeId, sessionId);
  // Imports and complete SDK messages are already inside the publication transaction.
  // A provisional writer and its cleanup are only needed for live, separately committed steps.
  const completeMessage = !activeId && db.isTransaction;
  let messageId: string;
  if (completeMessage) {
    const completed = Date.now();
    messageId = insertMessage(db, sessionId, message.timestamp, {
      ...info,
      time: { created: message.timestamp, completed },
    });
    insertPart(db, sessionId, messageId, completed, { type: "step-start" });
  } else messageId = pending && activeId ? activeId : insertAssistantStep(db, sessionId, info);
  const created = pending ? Number(pending.time_created) : message.timestamp;
  if (!recovering) {
    const blocks = message.content.map((block, index) => ({ block, index }));
    // ZCode writes returned reasoning before visible text. blockIndex retains the model block order.
    const ranked = (kind: string) => (kind === "thinking" ? 0 : kind === "text" ? 1 : 2);
    blocks.sort((a, b) => ranked(a.block.type) - ranked(b.block.type));
    for (const { block, index } of blocks)
      writeAssistantBlock(db, sessionId, messageId, message.timestamp, block, index);
  }
  if (completeMessage) {
    insertPart(db, sessionId, messageId, Date.now(), {
      type: "step-finish",
      reason: info.finish,
      cost: info.cost,
      tokens: info.tokens,
    });
    return () => ({ role: "assistant", messageId, provider: message.provider, model: message.model });
  }
  const waitForTools =
    Boolean(activeId) &&
    message.content.some((block) => block.type === "toolCall") &&
    Boolean(unsettledTool(db, messageId));
  if (!waitForTools) saveStepFinish(db, sessionId, messageId, info.finish, info.cost, info.tokens);
  return () => {
    const completed = Date.now();
    statement(db, "update message set data=?,time_updated=? where id=? and session_id=?").run(
      JSON.stringify({
        ...info,
        finish: waitForTools ? undefined : info.finish,
        zpi: {
          ...info.zpi,
          ...(created === message.timestamp ? {} : { timestamp: message.timestamp }),
          ...(waitForTools ? { pendingToolFinish: info.finish, toolWriterPid: process.pid } : {}),
        },
        time: { created, completed: waitForTools ? undefined : completed },
      }),
      completed,
      messageId,
      sessionId,
    );
    touchSession(db, sessionId, completed);
    removeFinishedWrite(db, messageId);
    return { role: "assistant", messageId, provider: message.provider, model: message.model };
  };
}

function unsettledTool(db: DatabaseSync, messageId: string) {
  return statement(
    db,
    "select 1 from part where message_id=? and json_extract(data,'$.state.status') in ('pending','running') limit 1",
  ).get(messageId);
}

function saveStepFinish(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  reason: string,
  cost: number,
  tokens: unknown,
) {
  const finish = statement(
    db,
    "select id from part where message_id=? and json_extract(data,'$.type')='step-finish' limit 1",
  ).get(messageId);
  if (!finish)
    insertPart(db, sessionId, messageId, Date.now(), { type: "step-finish", reason, cost, tokens });
}

function finishSettledStep(db: DatabaseSync, sessionId: string, messageId: string) {
  const row = statement(
    db,
    "select data from message where id=? and session_id=? and json_extract(data,'$.zpi.pendingToolFinish') is not null",
  ).get(messageId, sessionId);
  if (!row || unsettledTool(db, messageId)) return;
  const info = JSON.parse(String(row.data));
  const finish = info.zpi.pendingToolFinish;
  delete info.zpi.pendingToolFinish;
  delete info.zpi.toolWriterPid;
  const now = Date.now();
  saveStepFinish(db, sessionId, messageId, finish, info.cost, info.tokens);
  statement(db, "update message set time_updated=?,data=? where id=? and session_id=?").run(
    now,
    JSON.stringify({ ...info, time: { ...info.time, completed: now }, finish }),
    messageId,
    sessionId,
  );
}

export function writeMessage(
  db: DatabaseSync,
  sessionId: string,
  message: Message,
  unpublishedEntry?: { id: string; parentId: string | null; timestamp: string; type: "message" },
  beforeClaim?: () => void,
): MessageReference {
  const { role, content, timestamp, ...fields } = message;
  if (role === "toolResult") return writeToolResult(db, sessionId, message);
  if (role === "assistant") return stageAssistantCompletion(db, sessionId, message)();
  const info = {
    ...userInfo(db, sessionId, timestamp),
    zpiUnpublishedEntry: unpublishedEntry && {
      ...unpublishedEntry,
      ownerPid: process.pid,
      stringContent: typeof content === "string",
    },
    ...extra(fields),
    synthetic: role === "system" ? true : message.synthetic,
    semantics:
      role === "system"
        ? visibility("agent_runtime", "system_reminder", false)
        : visibility("real_user", "user_prompt", true),
  };
  const messageId = unpublishedEntry
    ? withTransaction(db, () => {
        beforeClaim?.();
        return insertMessage(db, sessionId, timestamp, info, true);
      })
    : insertMessage(db, sessionId, timestamp, info);
  const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
  for (const block of blocks) insertPart(db, sessionId, messageId, timestamp, nativePart(block, timestamp));
  return { role, messageId, ...(typeof content === "string" ? { stringContent: true } : {}) };
}

export function writeToolResult(
  db: DatabaseSync,
  sessionId: string,
  message: ToolResultMessage,
  { streamingFor, partId }: { streamingFor?: string; partId?: string } = {},
): MessageReference {
  const { role, toolCallId, toolName, timestamp, content, isError, ...fields } = message;
  // Recovery knows the durable part ID. A newer turn may already have reused its provider call ID.
  const existing = partId
    ? statement(db, "select id,data,message_id,time_created from part where id=? and session_id=?").get(
        partId,
        sessionId,
      )
    : streamingFor
      ? findToolPart(db, sessionId, streamingFor, toolCallId)
      : statement(
          db,
          `select id,data,message_id,time_created from part where session_id=?
        and json_extract(data,'$.callID')=? and (json_extract(data,'$.state.status') in ('running','pending') or json_extract(data,'$.zpiProvisionalResult')=1)
        order by rowid desc limit 1`,
        ).get(sessionId, toolCallId);
  let toolPartId: string;
  let part: ToolPart;
  if (existing) {
    toolPartId = String(existing.id);
    part = JSON.parse(String(existing.data));
  } else {
    if (streamingFor) return { role };
    if (partId) throw new Error("Missing interrupted tool part");
    // Some published SDK transcripts contain stand-alone results. Give that result its own owner.
    const owner = insertMessage(db, sessionId, timestamp, {
      ...userInfo(db, sessionId, timestamp),
      synthetic: true,
    });
    part = { type: "tool", tool: toolName, callID: toolCallId, state: { status: "pending", input: {} } };
    toolPartId = insertPart(db, sessionId, owner, timestamp, part);
  }
  const text: string[] = [];
  const attachments: object[] = [];
  const layout = content.map((block) => {
    if (block.type === "image") {
      const index = attachments.length;
      attachments.push(nativePart(block, timestamp));
      return { attachment: index };
    }
    const { text: value, type: _type, ...rest } = block;
    text.push(value);
    return { length: value.length, ...(Object.keys(rest).length ? { extra: rest } : {}) };
  });
  const output = text.join("\n");
  const state = {
    status: isError ? "error" : "completed",
    input: part.state.input,
    ...(isError ? { error: output } : { output, title: toolName }),
    time: { start: Number(existing?.time_created ?? timestamp), end: timestamp },
    metadata: { zpi: { fields: { ...fields, ...(toolName !== part.tool ? { toolName } : {}) }, layout } },
    ...(attachments.length ? { attachments } : {}),
  };
  statement(db, "update part set data=?,time_updated=? where id=? and session_id=?").run(
    JSON.stringify({
      ...part,
      state,
      zpiProvisionalResult: streamingFor ? true : undefined,
      zpiResultPid: streamingFor ? process.pid : undefined,
    }),
    Date.now(),
    toolPartId,
    sessionId,
  );
  touchSession(db, sessionId, Date.now());
  if (existing) {
    const owner = String(existing.message_id);
    finishSettledStep(db, sessionId, owner);
    if (!streamingFor) removeFinishedWrite(db, owner);
  }
  return { role, toolPartId };
}

export function decodeToolResult(
  partId: string,
  { callID, zpiProviderCallId, tool, state }: ToolPart,
): ToolResultMessage {
  if (!state.metadata || !state.time) throw new Error(`Incomplete tool result part ${partId}`);
  const output = state.output ?? state.error ?? "";
  let offset = 0;
  const content = state.metadata.zpi.layout.map((item): TextContent | ImageContent => {
    if ("attachment" in item) return decodePart(state.attachments![item.attachment]) as ImageContent;
    const text = output.slice(offset, offset + item.length);
    offset += item.length + 1;
    return { ...item.extra, type: "text", text };
  });
  return {
    role: "toolResult",
    toolCallId: zpiProviderCallId ?? callID,
    toolName: tool,
    isError: state.status === "error",
    timestamp: state.time.end,
    ...state.metadata.zpi.fields,
    content,
  };
}

interface MessageData {
  time: { created: number };
  providerId: string;
  modelId: string;
  tokens: {
    input: number;
    output: number;
    total: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  finish: AssistantMessage["stopReason"];
  zpi?: {
    timestamp?: number;
    writingPid?: number;
    pendingToolFinish?: AssistantMessage["stopReason"];
    toolWriterPid?: number;
    usageFields?: Pick<Usage, "cost" | "cacheWrite1h">;
    hasReasoning?: boolean;
  };
}
export type ToolResultParts = Map<string, ToolPart>;
export function readMessage(
  db: DatabaseSync,
  sessionId: string,
  ref: MessageReference,
  toolParts?: ToolResultParts,
): Message {
  if (ref.toolPartId) {
    const cached = toolParts?.get(ref.toolPartId);
    if (cached && toolParts) {
      toolParts.delete(ref.toolPartId);
      return decodeToolResult(ref.toolPartId, cached);
    }
    const row = statement(db, "select data from part where id=? and session_id=?").get(
      ref.toolPartId,
      sessionId,
    );
    if (!row) throw new Error(`Missing tool result part ${ref.toolPartId}`);
    return decodeToolResult(ref.toolPartId, JSON.parse(String(row.data)));
  }
  if (!ref.messageId) throw new Error("Missing transcript message reference");
  const row = statement(db, "select data from message where id=? and session_id=?").get(
    ref.messageId,
    sessionId,
  );
  if (!row) throw new Error(`Missing transcript message ${ref.messageId}`);
  const data = JSON.parse(String(row.data)) as MessageData;
  // Most messages have one content block. Read each JSON body once, retaining native
  // sequence order for ties and honoring explicit block positions on streamed calls.
  toolParts?.clear();
  const blocks = statement(
    db,
    `select id,data,sequence from part indexed by part_message_sequence_idx
    where message_id=? and session_id=? order by sequence,time_created,id`,
  )
    .all(ref.messageId, sessionId)
    .map((row) => {
      const part = JSON.parse(String(row.data));
      if (part.type === "tool") toolParts?.set(String(row.id), part);
      return { part, sequence: row.sequence };
    })
    .filter(({ part }) => ["text", "reasoning", "tool", "file"].includes(part.type));
  if (blocks.length > 1)
    blocks.sort(
      (a, b) =>
        (a.part.blockIndex ?? a.sequence ?? -Infinity) - (b.part.blockIndex ?? b.sequence ?? -Infinity) ||
        Number(a.sequence === null) - Number(b.sequence === null),
    );
  if (ref.role !== "assistant") {
    // Even an empty string has one text part. Only multipart inputs can have an empty prefix.
    const first = blocks[0]?.part;
    if (ref.stringContent && (blocks.length !== 1 || first.type !== "text" || typeof first.text !== "string"))
      throw new Error(`Missing or invalid text part for transcript message ${ref.messageId}`);
    return {
      role: ref.role,
      ...data.zpi,
      timestamp: data.time.created,
      content: ref.stringContent ? first.text : blocks.map(({ part }) => decodePart(part)),
    } as Message;
  }
  return decodeAssistant(
    data,
    blocks.map(({ part }) => decodePart(part)),
  );
}

export function decodeAssistant(data: MessageData, content: Block[]): AssistantMessage {
  const {
    hasReasoning,
    usageFields,
    writingPid: _pid,
    toolWriterPid: _toolPid,
    pendingToolFinish,
    timestamp,
    ...fields
  } = data.zpi ?? {};
  const { input, output, total, reasoning, cache } = data.tokens;
  return {
    role: "assistant",
    ...fields,
    provider: data.providerId,
    model: data.modelId,
    timestamp: timestamp ?? data.time.created,
    stopReason: data.finish ?? pendingToolFinish ?? "aborted",
    usage: {
      ...usageFields,
      input,
      output,
      cacheRead: cache.read,
      cacheWrite: cache.write,
      totalTokens: total,
      ...(hasReasoning ? { reasoning } : {}),
    },
    content,
  } as AssistantMessage;
}

type CompactOperation = ReturnType<typeof beginCompaction>;

function compactionKey(sessionId: string, id: string) {
  return JSON.stringify(["compact", sessionId, id]);
}

export function beginCompaction(
  db: DatabaseSync,
  sessionId: string,
  operationId: string,
  trigger: "manual" | "auto" | "reactive",
  midTurn = false,
) {
  return withTransaction(db, () => {
    const started = Date.now();
    const last = statement(
      db,
      "select id from message where session_id=? order by sequence desc limit 1",
    ).get(sessionId);
    const cwd = statement(db, "select directory from session where id=?").get(sessionId)?.directory;
    const selection = currentSelection(db, sessionId);
    const messageId = insertMessage(db, sessionId, started, {
      role: "assistant",
      time: { created: started },
      parentID: last?.id,
      modelId: selection?.modelId,
      providerId: selection?.providerId,
      mode: "build",
      agent: "zpi-agent",
      path: { cwd, root: cwd },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: "started",
      semantics: {
        origin: "system",
        kind: "timeline_event",
        uiVisibility: "visible",
        providerVisibility: "hidden",
        transcriptVisibility: "visible",
      },
    });
    const phase =
      trigger === "manual"
        ? "standalone_turn"
        : trigger === "reactive"
          ? "reactive"
          : midTurn
            ? "mid_turn"
            : "pre_request";
    const compactReason =
      trigger === "manual"
        ? "user_requested"
        : trigger === "reactive"
          ? "provider_overflow"
          : "context_limit";
    const common = { operationId, trigger, phase, compactReason, time: { start: started } };
    const timelineId = insertPart(db, sessionId, messageId, started, {
      ...common,
      type: "timeline",
      timelineType: "context_compaction",
      status: "started",
      display: "separator",
    });
    const partId = insertPart(db, sessionId, messageId, started, {
      ...common,
      type: "compaction",
      auto: trigger !== "manual",
      timelineStatus: "started",
      timelineDisplay: "separator",
    });
    const op = {
      id: operationId,
      ownerPid: process.pid,
      fileId: writerFileId(db),
      messageId,
      timelineId,
      partId,
      started,
      trigger,
      phase,
      compactReason,
    };
    statement(
      db,
      "insert into session_entry(id,session_id,time_created,time_updated,type,data) values(?,?,?,?,'zpi/compacting',?)",
    ).run(compactionKey(sessionId, operationId), sessionId, started, started, JSON.stringify(op));
    return op;
  });
}

function endCompaction(
  db: DatabaseSync,
  sessionId: string,
  op: CompactOperation,
  status: "completed" | "interrupted" | "failed",
  result: object,
) {
  const now = Date.now();
  statement(
    db,
    "update message set data=json_set(data,'$.finish',?,'$.time.completed',?),time_updated=? where id=? and session_id=?",
  ).run(status, now, now, op.messageId, sessionId);
  for (const [id, label] of [
    [op.partId, "timelineStatus"],
    [op.timelineId, "status"],
  ]) {
    statement(db, "update part set data=json_patch(data,?),time_updated=? where id=? and session_id=?").run(
      JSON.stringify({ ...result, [label]: status, time: { end: now } }),
      now,
      id,
      sessionId,
    );
  }
  statement(db, "delete from session_entry where id=? and session_id=?").run(
    compactionKey(sessionId, op.id),
    sessionId,
  );
}

export function failCompaction(db: DatabaseSync, sessionId: string, id: string, reason: string) {
  withTransaction(db, () => {
    const row = statement(db, "select data from session_entry where session_id=? and id=?").get(
      sessionId,
      compactionKey(sessionId, id),
    );
    if (row) endCompaction(db, sessionId, JSON.parse(String(row.data)), "failed", { reason });
  });
}

export function recoverCompactions(db: DatabaseSync, sessionId: string, alive: (pid: number) => boolean) {
  for (const row of statement(
    db,
    "select id,data from session_entry where session_id=? and type='zpi/compacting'",
  ).all(sessionId)) {
    const op: CompactOperation = JSON.parse(String(row.data));
    // A snapshot retains the source PID. Older markers only have that PID.
    if ((typeof op.fileId === "string" && op.fileId !== writerFileId(db)) || !alive(op.ownerPid))
      withTransaction(db, () => {
        // Another connection may have started a new operation with the same key.
        if (statement(db, "select 1 from session_entry where id=? and data=?").get(row.id, row.data))
          endCompaction(db, sessionId, op, "interrupted", {});
      });
  }
}

export function writeCompaction(db: DatabaseSync, sessionId: string, entry: CompactionEntry) {
  const {
    id,
    parentId: _parentId,
    timestamp,
    type: _type,
    summary,
    firstKeptEntryId,
    tokensBefore,
    ...fields
  } = entry;
  const time = Date.parse(timestamp);
  const pending = statement(
    db,
    "select data from session_entry where session_id=? and type='zpi/compacting' and json_extract(data,'$.ownerPid')=? order by rowid desc limit 1",
  ).get(sessionId, process.pid);
  const operation: CompactOperation = pending
    ? JSON.parse(String(pending.data))
    : beginCompaction(db, sessionId, randomUUID(), "manual");
  let owner = sessionId;
  const findKept = statement(
    db,
    "select rowid,data->>'$.seq' seq,json_extract(data,'$.messageId') as id from session_entry where id=?",
  );
  let firstKept = findKept.get(entryKey(owner, firstKeptEntryId));
  if (!firstKept)
    for (const pin of pinnedHistory(db, sessionId)) {
      const row = findKept.get(entryKey(pin.source, firstKeptEntryId));
      if (row && Number(row.seq) <= pin.endSeq) {
        firstKept = row;
        owner = pin.source;
      }
    }
  if (!firstKept) throw new Error("Invalid compaction boundary");
  const previous = statement(
    db,
    `select json_extract(data,'$.messageId') as id from session_entry
    where session_id=? and rowid<? and json_extract(data,'$.messageId') is not null order by rowid desc limit 1`,
  ).get(owner, Number(firstKept.rowid) + (entry.details?.keptMessageCount === 0 ? 1 : 0));
  const messageId = insertMessage(db, sessionId, time, {
    ...userInfo(db, sessionId, time),
    summary: { title: "Compact summary", body: summary, diffs: [] },
    semantics: visibility("agent_runtime", "compact_summary", false),
  });
  insertPart(db, sessionId, messageId, time, {
    type: "text",
    text: compactSummaryContent(entry),
    synthetic: true,
    time: { start: time, end: time },
  });
  insertPart(db, sessionId, messageId, time, {
    type: "compaction",
    auto: operation.trigger !== "manual",
    trigger: operation.trigger,
    phase: operation.phase,
    compactReason: operation.compactReason,
    operationId: operation.id,
    tail_start_id: previous?.id,
    compactBoundary: {
      boundaryId: id,
      trigger: entry.details?.trigger ?? operation.trigger,
      phase: operation.phase,
      compactReason: operation.compactReason,
      summarySource: "model",
      preCompactTokenCount: tokensBefore,
      postCompactTokenCount: entry.details?.postCompactTokenCount,
      truePostCompactTokenCount: entry.details?.truePostCompactTokenCount,
      autoCompactThreshold: entry.details?.threshold,
      willRetriggerNextTurn: entry.details?.willRetriggerNextTurn,
      keptMessageCount: entry.details?.keptMessageCount,
      summarizedMessageCount: entry.details?.summarizedMessageCount,
      lastSummarizedMessageId: previous?.id,
      summaryMessageIds: [messageId],
    },
    ...extra(fields),
  });
  endCompaction(db, sessionId, operation, "completed", {
    summaryMessageId: messageId,
    boundaryId: id,
    preCompactTokenCount: tokensBefore,
    replace: true,
  });
  return { messageId, firstKeptEntryId };
}

export function readCompaction(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
): Partial<SessionEntry> {
  const row = statement(
    db,
    `select json_extract(m.data,'$.summary.body') as summary,p.data as data from message m
    join part p on p.message_id=m.id where m.id=? and m.session_id=? and json_extract(p.data,'$.type')='compaction'`,
  ).get(messageId, sessionId);
  if (!row) throw new Error(`Missing compaction boundary for ${messageId}`);
  const part = JSON.parse(String(row.data));
  return {
    ...part.zpi,
    summary: row.summary,
    ...(part.compactBoundary.preCompactTokenCount !== undefined
      ? { tokensBefore: part.compactBoundary.preCompactTokenCount }
      : {}),
  };
}
