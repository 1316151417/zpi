import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteTranscriptStore } from "../sqlite-transcript.ts";
import type { TranscriptSnapshot, TranscriptState } from "../transcript-store.ts";
import { entryKey, withTransaction } from "./database.ts";
import type { PinnedHistory } from "./pinned-history.ts";
import { clearPromptSnapshot, type NativeModelSelection, saveModelSelection } from "./runtime-entries.ts";
export type SnapshotPaths = Partial<
  Record<"beforeFile" | "afterFile" | "patchFile" | "reason", string | null>
>;

export type HistoryConfiguration = Pick<
  TranscriptState,
  "model" | "thinkingLevel" | "lastThinkingLevel" | "hasThinkingEntry"
>;
export interface TranscriptCopySource {
  snapshot: TranscriptSnapshot;
  modelSelection?: NativeModelSelection;
  checkpoints?: { seq: number; config: HistoryConfiguration }[];
  attachmentPaths?: Record<string, string>;
  artifacts: Record<string, SnapshotPaths>;
}

interface CopyRow {
  source: string;
  id: string;
  owner?: string;
  sequence: number;
  set: Record<string, unknown>;
  remove: string[];
}

const batchSize = 128;

// Only identities and JSON edits cross the JS boundary. CROSS JOIN keeps the small plan
// on the outside of the loop so SQLite seeks each source by its primary key.
function copyRows(
  db: DatabaseSync,
  table: "part" | "message",
  parent: string,
  child: string,
  rows: CopyRow[],
) {
  const groups = new Map<string, CopyRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([Object.keys(row.set), row.remove]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  for (const group of groups.values()) {
    const { set, remove } = group[0];
    const paths = Object.keys(set);
    let data = "source.data";
    if (remove.length) data = `json_remove(${data},${remove.map(() => "?").join(",")})`;
    for (let offset = 0; offset < paths.length; offset += batchSize) {
      const argumentsSql = paths
        .slice(offset, offset + batchSize)
        .map((_, i) => `?, plan.value -> '$.values[${offset + i}]'`)
        .join(",");
      data = `json_set(${data},${argumentsSql})`;
    }
    const part = table === "part";
    const insert =
      db.prepare(`insert into ${table}(id,session_id,${part ? "message_id," : ""}sequence,time_created,time_updated,data)
      select plan.value->>'$.id',?,${part ? "plan.value->>'$.owner'," : ""}plan.value->>'$.sequence',source.time_created,source.time_updated,${data}
      from json_each(?) plan cross join ${table} source on source.id=plan.value->>'$.source' where source.session_id=?`);
    for (let i = 0; i < group.length; i += batchSize) {
      const batch = group.slice(i, i + batchSize).map((row) => ({
        source: row.source,
        id: row.id,
        owner: row.owner,
        sequence: row.sequence,
        values: Object.values(row.set),
      }));
      if (insert.run(child, ...remove, ...paths, JSON.stringify(batch), parent).changes !== batch.length)
        throw new Error("storage: Fork source changed");
    }
  }
}

function required(map: Map<string, string>, id: string): string {
  const value = map.get(id);
  if (!value) throw new Error("storage: Fork references a missing record");
  return value;
}

function transcriptPlan(db: DatabaseSync, parent: string, snapshot: TranscriptSnapshot, mode: CopyMode) {
  const entries = db
    .prepare(`select type,data->>'$.id' as id,data->>'$.parentId' as parentId,data->>'$.timestamp' as timestamp,
    data->>'$.customType' as customType, data->>'$.data.agentId' as agentId,data->>'$.provider' as provider,data->>'$.modelId' as modelId,data->>'$.thinkingLevel' as level,
    case when type='zpi/transcript/microcompact' then data->'$.data' end as microcompact,
    case when data->>'$.customType'='zpi.streaming_tools' then data->>'$.data.anchorId' end as anchorId,
    data->>'$.seq' as seq,data->>'$.messageId' as messageId,data->>'$.toolPartId' as toolPartId,data->>'$.firstKeptEntryId' as firstKeptEntryId
    from session_entry indexed by session_entry_session_idx where session_id=? and type glob 'zpi/transcript/*' order by rowid limit ?`)
    .all(parent, snapshot.endSeq) as unknown as {
    type: string;
    id: string;
    parentId: string | null;
    timestamp: string;
    seq: number;
    messageId: string | null;
    toolPartId: string | null;
    firstKeptEntryId: string | null;
    anchorId: string | null;
    customType: string | null;
    agentId: string | null;
    microcompact: string | null;
    provider: string | null;
    modelId: string | null;
    level: string | null;
  }[];
  if (entries.length !== snapshot.endSeq) throw new Error("storage: Incomplete fork history");
  const entryIds = new Map<string, string>();
  const resultIds = new Set<string>();
  const owners = new Set<string>();
  const summaries = new Set<string>();
  let modelSelection: TranscriptCopySource["modelSelection"];
  const retained: typeof entries = [];
  let targetEntry: string | undefined;
  let previous: string | null = null;
  for (const [i, data] of entries.entries()) {
    if (data.seq !== i + 1 || data.parentId !== previous || entryIds.has(data.id))
      throw new Error("storage: Broken side chat history");
    if (data.firstKeptEntryId && !entryIds.has(data.firstKeptEntryId))
      throw new Error("storage: Invalid compaction boundary");
    previous = data.id;
    if (
      mode === "sdk" &&
      data.customType &&
      ["sdk.user", "sdk.result", "zpi.streaming_tools"].includes(data.customType)
    )
      continue;
    entryIds.set(data.id, mode === "archive" ? data.id : randomUUID());
    retained.push(data);
    if (data.type === "zpi/transcript/model_change" && data.provider && data.modelId)
      modelSelection = { providerId: data.provider, modelId: data.modelId };
    if (data.type === "zpi/transcript/thinking_level_change" && data.level && modelSelection)
      modelSelection.options = { reasoningLevel: data.level };
    if (data.messageId) owners.add(data.messageId);
    if (data.toolPartId) resultIds.add(data.toolPartId);
    if (data.type === "zpi/transcript/compaction" && data.messageId) summaries.add(data.messageId);
    if (data.type === "zpi/transcript/message") targetEntry = data.id;
  }
  return {
    entries: retained,
    modelSelection,
    entryIds,
    resultIds,
    owners,
    summaries,
    targetEntry,
    lastId: retained.length ? required(entryIds, retained[retained.length - 1].id) : null,
  };
}

function partMetadata(db: DatabaseSync, parent: string, owners: string) {
  return db
    .prepare(`select p.id,message_id,sequence,data->>'$.type' as kind,data->>'$.operationId' as operation,
    data->>'$.summaryMessageId' as summary,data->>'$.boundaryId' as boundary,data->>'$.compactBoundary.boundaryId' as compactBoundary,data->>'$.zpi.details.failedAttemptEntryId' as failedAttempt,
    data->'$.compactBoundary.summaryMessageIds' as summaryIds,
    case when json_type(data,'$.state.attachments')='array' then json_array_length(data,'$.state.attachments') end as attachmentCount,
    data->>'$.tail_start_id' as tail,data->>'$.compactBoundary.lastSummarizedMessageId' as lastSummary,
    data->>'$.callID' as callId,data->>'$.zpiProviderCallId' as providerCall,
    json_type(data,'$.zpiResultPid') as resultPid,json_type(data,'$.zpiProvisionalResult') as provisional
    from json_each(?) owner cross join part p indexed by part_message_sequence_idx on p.message_id=owner.value
    where p.session_id=? order by owner.key,sequence is null,sequence,time_created,p.id`)
    .all(owners, parent);
}

function copyMessages(db: DatabaseSync, parent: string, child: string, owners: string, mode: CopyMode) {
  const messages = db
    .prepare(`select m.id,data->>'$.parentID' as parentId,data->>'$.zpi.pendingToolFinish' as pendingFinish
    from json_each(?) owner cross join message m on m.id=owner.value where m.session_id=? order by sequence is null,sequence,time_created,m.rowid`)
    .all(owners, parent);
  const messageIds = new Map(messages.map((m) => [String(m.id), `msg_${randomUUID()}`]));
  const msgRows = messages.map((m, sequence) => {
    const set: Record<string, unknown> = {
      "$.metadata.forkOrigin": { sessionId: parent, messageId: m.id },
      ...(mode === "side-chat"
        ? {
            "$.visibility": "model-only",
            "$.semantics.uiVisibility": "hidden",
            "$.semantics.providerVisibility": "visible",
            "$.semantics.transcriptVisibility": "hidden",
          }
        : {}),
    };
    const remove = [
      "$.zpi.writingPid",
      "$.zpi.toolWriterPid",
      "$.zpi.pendingToolFinish",
      "$.zpiUnpublishedEntry",
    ];
    if (mode === "sdk") remove.push("$.zpi.inputId");
    if (m.pendingFinish) set["$.finish"] = m.pendingFinish;
    if (m.parentId) {
      const id = messageIds.get(String(m.parentId));
      if (id) set["$.parentID"] = id;
      else remove.push("$.parentID");
    }
    return { source: String(m.id), id: required(messageIds, String(m.id)), sequence, set, remove };
  });
  copyRows(db, "message", parent, child, msgRows);
  return messageIds;
}

function copyParts(
  db: DatabaseSync,
  parent: string,
  child: string,
  parts: ReturnType<typeof partMetadata>,
  messageIds: Map<string, string>,
  plan: ReturnType<typeof transcriptPlan>,
  artifacts: TranscriptCopySource["artifacts"],
  mode: CopyMode,
) {
  const { resultIds, entryIds } = plan;
  const partIds = new Map<string, string>();
  const calls = new Map<string, string>();
  const completed = new Set<string>();
  if (mode === "sdk") {
    const declared = new Set(
      plan.entries.filter((e) => e.type === "zpi/transcript/message" && e.messageId).map((e) => e.messageId),
    );
    for (const p of parts) {
      if (p.kind === "tool" && declared.has(String(p.message_id)))
        calls.set(String(p.providerCall ?? p.callId), randomUUID());
    }
  }
  const operations = new Map<string, string>();
  const partRows: CopyRow[] = [];
  let previousOwner: string | undefined;
  let nextSequence = 0;
  for (const p of parts) {
    const owner = messageIds.get(String(p.message_id));
    if (!owner) throw new Error("storage: Missing fork message owner");
    if (owner !== previousOwner) {
      nextSequence = 0;
      previousOwner = owner;
    }
    // Native blockIndex and sequence jointly determine the SDK content order. Keep
    // existing (possibly sparse) positions; number legacy NULL positions after them.
    const sequence = p.sequence === null ? nextSequence : Number(p.sequence);
    nextSequence = sequence + 1;
    const id = `part_${randomUUID()}`;
    partIds.set(String(p.id), id);
    const set: Record<string, unknown> = {};
    const remove: string[] = [];
    if (p.resultPid) remove.push("$.zpiResultPid");
    if (p.provisional) remove.push("$.zpiProvisionalResult");
    if (p.kind === "tool" && p.callId) {
      // Provider transcripts must replay the original call/result pair (including signed blocks).
      const providerCall = String(p.providerCall ?? p.callId);
      if (mode === "sdk") {
        set["$.callID"] = calls.get(providerCall) ?? providerCall;
        remove.push("$.zpiProviderCallId");
      } else {
        set["$.callID"] = randomUUID();
        set["$.zpiProviderCallId"] = providerCall;
      }
      if (resultIds.has(String(p.id))) {
        if (mode === "sdk") {
          completed.add(providerCall);
          remove.push("$.state.metadata.zpi.fields.details.fileChange");
        }
        for (let i = 0; i < Number(p.attachmentCount); i++) {
          const attachment = `$.state.attachments[${i}]`;
          set[`${attachment}.id`] = `part_${randomUUID()}`;
          set[`${attachment}.sessionID`] = child;
          set[`${attachment}.messageID`] = owner;
        }
      } else {
        set["$.state.status"] = "pending";
        remove.push(
          "$.state.output",
          "$.state.error",
          "$.state.metadata",
          "$.state.attachments",
          "$.state.time",
          "$.state.title",
        );
      }
    }
    if ((p.kind === "compaction" || p.kind === "timeline") && p.operation) {
      const op = String(p.operation);
      if (!operations.has(op)) operations.set(op, randomUUID());
      set["$.operationId"] = operations.get(op);
    }
    if ((p.kind === "timeline" || p.kind === "compaction") && p.summary)
      set["$.summaryMessageId"] = required(messageIds, String(p.summary));
    if (p.boundary) set["$.boundaryId"] = required(entryIds, String(p.boundary));
    if (p.compactBoundary) {
      set["$.compactBoundary.boundaryId"] = required(entryIds, String(p.compactBoundary));
      if (p.failedAttempt)
        set["$.zpi.details.failedAttemptEntryId"] = required(entryIds, String(p.failedAttempt));
      if (p.summaryIds)
        set["$.compactBoundary.summaryMessageIds"] = (JSON.parse(String(p.summaryIds)) as string[]).map(
          (id) => required(messageIds, id),
        );
    }
    if (p.tail) set["$.tail_start_id"] = required(messageIds, String(p.tail));
    if (p.lastSummary)
      set["$.compactBoundary.lastSummarizedMessageId"] = required(messageIds, String(p.lastSummary));
    const files = artifacts[String(p.id)];
    if (files) {
      for (const [key, value] of Object.entries(files)) {
        const field = `$.state.metadata.zpi.fields.details.fileChange.${key}`;
        if (value === null) remove.push(field);
        else set[field] = value;
      }
    }
    partRows.push({ source: String(p.id), id, owner, sequence, set, remove });
  }
  copyRows(db, "part", parent, child, partRows);
  return { partIds, calls, completed };
}

function copyEntries(
  db: DatabaseSync,
  parent: string,
  child: string,
  plan: ReturnType<typeof transcriptPlan>,
  messageIds: Map<string, string>,
  partIds: Map<string, string>,
  checkpoints: TranscriptCopySource["checkpoints"],
  calls: Map<string, string>,
) {
  const { entries, entryIds } = plan;
  let checkpoint = 0;
  const mapEntry = (data: (typeof entries)[number], i: number) => {
    while (checkpoints && checkpoint + 1 < checkpoints.length && checkpoints[checkpoint + 1].seq <= data.seq)
      checkpoint++;
    const id = required(entryIds, data.id);
    const identity = {
      id,
      parentId: i === 0 ? null : required(entryIds, entries[i - 1].id),
      timestamp: data.timestamp,
      seq: i + 1,
    };
    const inheritedConfig =
      data.type !== "zpi/transcript/message" && data.type !== "zpi/transcript/compaction"
        ? checkpoints?.[checkpoint].config
        : undefined;
    const refs: Record<string, unknown> = { seq: i + 1 };
    if (calls.size && data.customType === "sdk.child_usage" && data.agentId && calls.has(data.agentId))
      refs.data = { agentId: calls.get(data.agentId) };
    if (calls.size && data.microcompact) {
      const boundary = JSON.parse(data.microcompact);
      const remap = (ids: string[]) => ids.map((id) => calls.get(id) ?? id);
      refs.data = {
        clearedToolCallIds: remap(boundary.clearedToolCallIds),
        keptToolCallIds: remap(boundary.keptToolCallIds),
      };
    }
    if (!checkpoints && id !== data.id && data.anchorId)
      refs.data = { anchorId: required(entryIds, data.anchorId) };
    if (data.messageId) refs.messageId = required(messageIds, data.messageId);
    if (data.toolPartId) refs.toolPartId = required(partIds, data.toolPartId);
    if (data.firstKeptEntryId) refs.firstKeptEntryId = required(entryIds, data.firstKeptEntryId);
    return {
      source: entryKey(parent, data.id),
      key: entryKey(child, id),
      id,
      parentId: identity.parentId,
      refs,
      boundary: inheritedConfig
        ? {
            ...identity,
            customType: "zpi.context_boundary",
            data: { historyConfiguration: inheritedConfig },
          }
        : undefined,
    };
  };
  // The rowid order is the transcript order. Keep envelopes in sequence across batches,
  // including interleaved synthetic boundaries; body and unknown envelope fields stay in SQLite.
  const insert = db.prepare(`insert into session_entry(id,session_id,type,time_created,time_updated,data)
    select plan.value->>'$.key',?,case when plan.value->'$.boundary' is null then source.type else 'zpi/transcript/custom' end,
      source.time_created,source.time_updated,coalesce(plan.value->'$.boundary',
        json_patch(json_set(source.data,'$.id',plan.value->>'$.id','$.parentId',plan.value->>'$.parentId'),plan.value->'$.refs'))
    from json_each(?) plan cross join session_entry source on source.id=plan.value->>'$.source' where source.session_id=? order by plan.key`);
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const batch = entries.slice(offset, offset + batchSize).map((data, i) => mapEntry(data, offset + i));
    if (insert.run(child, JSON.stringify(batch), parent).changes !== batch.length)
      throw new Error("storage: Missing fork entry");
  }
}

// Patch only the attachment path. Re-encoding the entire array would lose unknown metadata.
function relocateAttachmentMetadata(db: DatabaseSync, child: string, paths: Record<string, string>) {
  for (const [table, field, filter] of [
    [
      "session_entry",
      "$.data.attachments",
      "s.type='zpi/transcript/custom' and s.data->>'$.customType'='zpi.run'",
    ],
    ["message", "$.zpi.userGuide.attachments", "s.data->>'$.role'='user'"],
  ] as const) {
    const rows = db
      .prepare(`select s.id,a.key,a.value->>'$.path' as path from ${table} s,json_each(s.data,?) a
      where session_id=? and ${filter} and a.type='object' and a.value->>'$.path' is not null`)
      .all(field, child);
    const update = db.prepare(`update ${table} set data=json_set(data,?,?) where id=? and session_id=?`);
    for (const row of rows)
      if (Object.hasOwn(paths, String(row.path)))
        update.run(`${field}[${row.key}].path`, paths[String(row.path)], row.id, child);
  }
}

type CopyMode = "side-chat" | "fork" | "sdk" | "archive";
/** The caller owns BEGIN IMMEDIATE through child creation, transcript copy and publication. */
export function copyTranscriptPrefix(
  targetStore: SqliteTranscriptStore,
  parent: string,
  source: TranscriptCopySource,
  mode: CopyMode,
) {
  const { db, dbPath, sessionId: child } = targetStore;
  const { snapshot } = source;
  const current = new SqliteTranscriptStore(db, parent, dbPath).snapshot();
  if (
    mode !== "archive" &&
    !db.prepare("select 1 from session where id=? and time_deleted is null").get(parent)
  )
    throw new Error("storage: Missing side chat parent");
  if (
    !db.isTransaction ||
    !Number.isSafeInteger(snapshot.endSeq) ||
    snapshot.endSeq < 0 ||
    current.generation !== snapshot.generation ||
    snapshot.endSeq > current.endSeq
  )
    throw new Error("storage: Stale side chat source");
  const target = db
    .prepare("select parent_id,task_type from session where id=? and time_deleted is null")
    .get(child);
  if (
    !target ||
    parent === child ||
    (target.parent_id !== parent && !(mode === "sdk" && target.task_type === "subagent_child")) ||
    db
      .prepare("select 1 from session_entry where session_id=? and type glob 'zpi/transcript/*' limit 1")
      .get(child)
  )
    throw new Error("storage: Invalid fork target");
  if (mode === "side-chat" && !source.checkpoints?.length)
    throw new Error("storage: Missing side chat checkpoints");
  const plan = transcriptPlan(db, parent, snapshot, mode);
  // A tool-only result has no message envelope. A compaction can additionally own a pair of timeline parts.
  if (plan.resultIds.size)
    for (const row of db
      .prepare(
        `select p.message_id from json_each(?) ids cross join part p on p.id=ids.value where p.session_id=?`,
      )
      .all(JSON.stringify([...plan.resultIds]), parent))
      plan.owners.add(String(row.message_id));
  if (plan.summaries.size)
    for (const row of db
      .prepare(
        `select distinct message_id from part where session_id=? and data->>'$.type' in ('timeline','compaction') and data->>'$.summaryMessageId' in (select value from json_each(?))`,
      )
      .all(parent, JSON.stringify([...plan.summaries])))
      plan.owners.add(String(row.message_id));
  const owners = JSON.stringify([...plan.owners]);
  const parts = partMetadata(db, parent, owners);
  const messageIds = copyMessages(db, parent, child, owners, mode);
  // SDK subagents have independent first-input or explicit titles.
  if (mode === "sdk" && target.task_type === "subagent_child") {
    const title = db
      .prepare("select title,title_source,title_message_id,time_title_updated from session where id=?")
      .get(parent);
    if (title) {
      db.prepare(
        "update session set title=?,title_source=?,title_message_id=?,time_title_updated=? where id=?",
      ).run(
        title.title,
        title.title_source,
        messageIds.get(String(title.title_message_id)) ?? null,
        title.time_title_updated,
        child,
      );
    }
  }
  const { partIds, calls, completed } = copyParts(
    db,
    parent,
    child,
    parts,
    messageIds,
    plan,
    source.artifacts,
    mode,
  );
  copyEntries(
    db,
    parent,
    child,
    plan,
    messageIds,
    partIds,
    mode === "side-chat" ? source.checkpoints : undefined,
    calls,
  );
  if (source.attachmentPaths && Object.keys(source.attachmentPaths).length)
    relocateAttachmentMetadata(db, child, source.attachmentPaths);
  if (mode !== "side-chat" && plan.summaries.size) clearPromptSnapshot(db, child);
  const modelSelection = source.modelSelection ?? plan.modelSelection;
  if (modelSelection) saveModelSelection(db, child, modelSelection, Date.now());
  return { lastId: plan.lastId, targetEntry: plan.targetEntry, calls, completed };
}

/** Pin an append-only published prefix. Only a destructive change to its owner needs a private backing generation. */
export function pinSideHistory(child: SqliteTranscriptStore, owner: string, source: TranscriptCopySource) {
  const { db, dbPath, sessionId } = child;
  const parent = new SqliteTranscriptStore(db, owner, dbPath);
  const { snapshot, checkpoints } = source;
  const current = parent.snapshot();
  if (
    !db.isTransaction ||
    !checkpoints?.length ||
    !Number.isSafeInteger(snapshot.endSeq) ||
    snapshot.endSeq < 0 ||
    current.generation !== snapshot.generation ||
    snapshot.endSeq > current.endSeq ||
    !db.prepare("select 1 from session where id=? and time_deleted is null").get(owner)
  )
    throw new Error("storage: Stale side chat source");
  if (
    !db
      .prepare(
        "select 1 from session where id=? and parent_id=? and task_type='selection_side_chat' and time_deleted is null",
      )
      .get(sessionId, owner) ||
    child.snapshot().endSeq ||
    db.prepare("select 1 from session_entry where id=?").get(`${owner}:pinned-history`)
  )
    throw new Error("storage: Invalid side chat target or parent");
  const latest = (messages: boolean) =>
    db
      .prepare(`select data->>'$.id' id from session_entry where session_id=?
    and ${messages ? "type='zpi/transcript/message'" : "type glob 'zpi/transcript/*'"} and data->>'$.seq'<=? order by rowid desc limit 1`)
      .get(owner, snapshot.endSeq)?.id as string | undefined;
  const lastId = latest(false) ?? null;
  const pin: PinnedHistory = {
    source: owner,
    generation: snapshot.generation,
    endSeq: snapshot.endSeq,
    lastId,
    checkpoints,
  };
  const now = Date.now();
  db.prepare(
    "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,'desktop/pinned_history',?,?,?)",
  ).run(`${sessionId}:pinned-history`, sessionId, now, now, JSON.stringify(pin));
  if (source.modelSelection) saveModelSelection(db, sessionId, source.modelSelection, now);
  return { lastId, targetEntry: latest(true) };
}

export function preservePinnedHistory(parent: SqliteTranscriptStore, firstChangedSeq = 1) {
  const { db, sessionId: owner, dbPath } = parent;
  if (!db.isTransaction) throw new Error("History preservation requires a transaction");
  const children = db
    .prepare(`select e.id,e.data->>'$.endSeq' endSeq from session s join session_entry e on e.id=s.id||':pinned-history'
    where s.parent_id=? and e.data->>'$.source'=? and e.data->>'$.endSeq'>0`)
    .all(owner, owner);
  const endSeq = children.reduce((max, row) => Math.max(max, Number(row.endSeq)), 0);
  if (endSeq < firstChangedSeq) return;
  const archive = SqliteTranscriptStore.create(
    db,
    { ...parent.getHeader(), id: `snapshot.${randomUUID()}` },
    dbPath,
    owner,
    "history_snapshot",
  );
  const snapshot = { ...parent.snapshot(), endSeq };
  copyTranscriptPrefix(archive, owner, { snapshot, artifacts: {} }, "archive");
  db.prepare("update session set time_deleted=? where id=?").run(Date.now(), archive.sessionId);
  const redirect = db.prepare("update session_entry set data=json_set(data,'$.source',?) where id=?");
  for (const child of children) redirect.run(archive.sessionId, child.id);
}

export function deleteHistorySession(db: DatabaseSync, id: string, dbPath: string) {
  withTransaction(db, () => {
    const source = db
      .prepare("select data->>'$.source' source from session_entry where id=?")
      .get(`${id}:pinned-history`)?.source;
    preservePinnedHistory(new SqliteTranscriptStore(db, id, dbPath));
    db.prepare("delete from session where id=?").run(id);
    if (source)
      db.prepare(`delete from session where id=? and task_type='history_snapshot' and not exists (
      select 1 from session s join session_entry e on e.id=s.id||':pinned-history'
      where s.parent_id=session.parent_id and e.data->>'$.source'=session.id)`).run(source);
  });
}
