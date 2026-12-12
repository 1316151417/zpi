import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AssistantMessage, ToolCall, ToolResultMessage, UserMessage } from "@zpi-dev/ai";
import type { SessionEntry, SessionHeader } from "./session-manager.ts";
import { preservePinnedHistory } from "./session-sqlite/copy.ts";
import { entryKey, openSessionDatabase, withTransaction } from "./session-sqlite/database.ts";
import {
  ActiveWriterError,
  appendEntry,
  createSession,
  hasActiveWriter,
  readEntry,
  readEntryById,
  readHeader,
  readRange,
  recoverAssistantSteps,
  sessionProjectId,
  tailSequence,
} from "./session-sqlite/entries.ts";
import {
  beginAssistantStep,
  beginCompaction,
  decodeAssistant,
  failCompaction,
  settleAssistantTool,
  startAssistantTool,
} from "./session-sqlite/messages.ts";
import { inheritedEntry, pinnedHistory, pinnedState } from "./session-sqlite/pinned-history.ts";
import {
  clearPromptSnapshot,
  initializeForkMetadata,
  promptSnapshot,
} from "./session-sqlite/runtime-entries.ts";
import type {
  IndexedSessionEntry,
  TranscriptSnapshot,
  TranscriptState,
  TranscriptStore,
} from "./transcript-store.ts";

export function sessionDatabasePath(sessionDir = join(homedir(), ".zpi", "agent", "sessions")): string {
  const dir = resolve(sessionDir);
  const product = join(homedir(), ".zpi");
  if ([join(product, "agent", "sessions"), join(product, "sdk", "sessions")].includes(dir))
    return join(product, "cli", "db", "db.sqlite");
  return join(dir, "db", "db.sqlite");
}

export function sessionLocator(dbPath: string, sessionId: string): string {
  return `sqlite:${pathToFileURL(resolve(dbPath)).href}#${encodeURIComponent(sessionId)}`;
}
export function parseSessionLocator(locator: string) {
  if (!locator.startsWith("sqlite:file:")) return undefined;
  const url = new URL(locator.slice(7));
  if (!url.hash) throw new Error("Missing SQLite session ID");
  const sessionId = decodeURIComponent(url.hash.slice(1));
  url.hash = "";
  return { dbPath: fileURLToPath(url), sessionId };
}

const connections = new Map<string, WeakRef<DatabaseSync>>();
const collected = new FinalizationRegistry<string>((path) => {
  if (!connections.get(path)?.deref()) connections.delete(path);
});
export function sessionDatabase(path: string): DatabaseSync {
  path = resolve(path);
  const existing = connections.get(path)?.deref();
  if (existing?.isOpen && existsSync(path)) return existing;
  const db = openSessionDatabase(path);
  connections.set(path, new WeakRef(db));
  collected.register(db, path);
  return db;
}

const prefix = "zpi/transcript/";
export class SqliteTranscriptStore implements TranscriptStore {
  readonly db: DatabaseSync;
  readonly sessionId: string;
  readonly dbPath: string;
  constructor(db: DatabaseSync, sessionId: string, dbPath: string) {
    this.db = db;
    this.sessionId = sessionId;
    this.dbPath = dbPath;
  }
  static create(
    db: DatabaseSync,
    header: SessionHeader,
    dbPath: string,
    parentId?: string,
    taskType?: string,
    sdkAgentId?: string,
  ) {
    const id = withTransaction(db, () => {
      const id = createSession(db, header, parentId, taskType, sdkAgentId);
      initializeForkMetadata(db, id, parentId, taskType);
      return id;
    });
    return new SqliteTranscriptStore(db, id, dbPath);
  }
  getFile() {
    return sessionLocator(this.dbPath, this.sessionId);
  }
  getHeader() {
    const header = readHeader(this.db, this.sessionId);
    if (!header) throw Object.assign(new Error("Session not found"), { code: "ENOENT" });
    return header;
  }
  private generationQuery?: StatementSync;
  generation(): string | undefined {
    this.generationQuery ??= this.db.prepare(`select coalesce(
      (select json_extract(data,'$') from session_entry where session_id=? and type='zpi/generation'),
      json_extract(data,'$.generation'), ?) as generation from session_entry where id=? and type='zpi/header'`);
    const row = this.generationQuery.get(this.sessionId, this.sessionId, `${this.sessionId}:zpi-header`);
    return row && String(row.generation);
  }
  snapshot(): TranscriptSnapshot {
    return {
      generation: this.generation() ?? this.sessionId,
      endSeq: tailSequence(this.db, this.sessionId),
    };
  }
  private check(view: TranscriptSnapshot) {
    const current = this.snapshot();
    if (current.generation !== view.generation || view.endSeq > current.endSeq || view.endSeq < 0)
      throw new Error("Stale transcript snapshot");
    return current;
  }
  private *entries(
    start: number,
    end: number,
    view: TranscriptSnapshot,
    types?: readonly SessionEntry["type"][],
  ): Iterable<IndexedSessionEntry> {
    this.check(view);
    end = Math.min(end, view.endSeq);
    // A tool call and its result share a native part. Decode it once per sequential read.
    const parts = new Map();
    for (const pin of pinnedHistory(this.db, this.sessionId)) {
      if (start <= pin.endSeq) {
        // Historical desktop run/setting records become model-only context boundaries.
        const filter = types?.includes("custom") ? undefined : types;
        for (const row of readRange(this.db, pin.source, start, Math.min(end, pin.endSeq), filter, parts)) {
          const inherited = inheritedEntry(pin, row);
          if (!types || types.includes(inherited.entry.type)) yield inherited;
        }
        start = pin.endSeq + 1;
      }
    }
    yield* readRange(this.db, this.sessionId, start, end, types, parts);
  }
  readRange(start: number, end: number, view: TranscriptSnapshot, types?: readonly SessionEntry["type"][]) {
    return this.entries(start, end, view, types);
  }
  readContextRange(start: number, view: TranscriptSnapshot) {
    return this.entries(start, view.endSeq, view, ["message", "microcompact"]);
  }
  readEntryById(id: string, view: TranscriptSnapshot) {
    this.check(view);
    const local = readEntryById(this.db, this.sessionId, id);
    if (local) return local.seq <= view.endSeq ? local : undefined;
    for (const pin of pinnedHistory(this.db, this.sessionId)) {
      const row = readEntryById(this.db, pin.source, id);
      if (row && row.seq <= Math.min(view.endSeq, pin.endSeq)) return inheritedEntry(pin, row);
    }
    return undefined;
  }
  getTail(view: TranscriptSnapshot) {
    this.check(view);
    for (const pin of pinnedHistory(this.db, this.sessionId))
      if (view.endSeq <= pin.endSeq) {
        const row = readEntry(this.db, pin.source, view.endSeq);
        return row && inheritedEntry(pin, row);
      }
    return readEntry(this.db, this.sessionId, view.endSeq);
  }
  pinnedStateAt(endSeq: number) {
    for (const pin of pinnedHistory(this.db, this.sessionId))
      if (pin.endSeq) return pinnedState(this.db, pin, endSeq);
    return undefined;
  }
  assistantUsageSince(
    start: number,
    view: TranscriptSnapshot,
  ):
    | { entry: Extract<SessionEntry, { type: "message" }>; cacheRead: number; cacheInput: number }
    | undefined {
    this.check(view);
    // SQLite selects the envelope and message from the unique maximum sequence. No part bodies are needed.
    for (const pin of pinnedHistory(this.db, this.sessionId)) {
      if (start > pin.endSeq || !pin.endSeq) break;
      const owner = new SqliteTranscriptStore(this.db, pin.source, this.dbPath);
      const inherited = owner.localAssistantUsage(start, Math.min(view.endSeq, pin.endSeq));
      if (view.endSeq <= pin.endSeq) return inherited;
      const local = this.localAssistantUsage(pin.endSeq + 1, view.endSeq);
      if (!inherited || !local) return local ?? inherited;
      return {
        entry: local.entry,
        cacheRead: inherited.cacheRead + local.cacheRead,
        cacheInput: inherited.cacheInput + local.cacheInput,
      };
    }
    return this.localAssistantUsage(start, view.endSeq);
  }
  private localAssistantUsage(start: number, end: number) {
    const row = this.db
      .prepare(`select max(e.data->>'$.seq') as seq, e.data as envelope, m.data as message,
      sum(iif(m.data->>'$.zpi.cacheUsageAvailable',m.data->>'$.tokens.cache.read',0)) as hits,
      sum(iif(m.data->>'$.zpi.cacheUsageAvailable',(m.data->>'$.tokens.input')+
        (m.data->>'$.tokens.cache.read')+(m.data->>'$.tokens.cache.write'),0)) as input
      from session_entry e join message m on m.id=e.data->>'$.messageId' and m.session_id=e.session_id
      where e.session_id=? and e.type='zpi/transcript/message' and e.data->>'$.role'='assistant'
      and e.data->>'$.seq' between ? and ? and m.data->>'$.finish' not in ('error','aborted')
      and coalesce(m.data->>'$.zpi.usageAvailable',m.data->>'$.tokens.total'>0)`)
      .get(this.sessionId, start, end);
    if (!row?.seq) return undefined;
    const { id, parentId, timestamp } = JSON.parse(String(row.envelope));
    const entry: SessionEntry = {
      type: "message",
      id,
      parentId,
      timestamp,
      message: decodeAssistant(JSON.parse(String(row.message)), []),
    };
    return { entry, cacheRead: Number(row.hits), cacheInput: Number(row.input) };
  }
  private latest(
    view: TranscriptSnapshot,
    types: SessionEntry["type"][],
    predicate = "",
    args: SQLInputValue[] = [],
  ) {
    const row = this.db
      .prepare(`select data from session_entry where session_id=? and type in (${types.map(() => "?").join(",")})
      and json_extract(data,'$.seq')<=? ${predicate} order by rowid desc limit 1`)
      .get(this.sessionId, ...types.map((type) => prefix + type), view.endSeq, ...args);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  getStateAt(view: TranscriptSnapshot): TranscriptState {
    const current = this.check(view);
    // Desktop v2 kept composer choices in its catalog. At the current tail the native
    // session facts own those choices, even before the first assistant response.
    const desktop =
      view.endSeq === current.endSeq
        ? this.db
            .prepare(`select s.title,s.title_source,e.data from session s
      join session_entry h on h.id=s.id||':zpi-header' and json_extract(h.data,'$.version')=2
      left join session_entry e on e.id=s.id||':runtime-model-selection' where s.id=?`)
            .get(this.sessionId)
        : undefined;
    const selection = desktop?.data ? JSON.parse(String(desktop.data)).modelSelection : undefined;
    const model = this.latest(
      view,
      ["model_change", "message"],
      "and (type=? or json_extract(data,'$.role')='assistant')",
      [`${prefix}model_change`],
    );
    const level = this.latest(view, ["thinking_level_change"]);
    const inherited = this.pinnedStateAt(view.endSeq);
    const thinking = selection?.options?.reasoningLevel ?? level?.thinkingLevel ?? inherited?.thinkingLevel;
    return {
      model:
        selection?.providerId && selection?.modelId
          ? { provider: selection.providerId, modelId: selection.modelId }
          : model
            ? { provider: model.provider, modelId: model.modelId ?? model.model }
            : (inherited?.model ?? null),
      thinkingLevel: thinking ?? "off",
      lastThinkingLevel:
        thinking === "off"
          ? (this.latest(view, ["thinking_level_change"], "and json_extract(data,'$.thinkingLevel')!='off'")
              ?.thinkingLevel ??
            inherited?.lastThinkingLevel ??
            "medium")
          : (thinking ?? "medium"),
      hasThinkingEntry: Boolean(selection?.options?.reasoningLevel || level || inherited?.hasThinkingEntry),
      lastMessageSeq: this.latest(view, ["message"])?.seq ?? inherited?.lastMessageSeq ?? 0,
      lastCompactionSeq: this.latest(view, ["compaction"])?.seq ?? inherited?.lastCompactionSeq ?? 0,
      name:
        desktop && ["generated", "custom"].includes(String(desktop.title_source))
          ? String(desktop.title)
          : this.latest(view, ["session_info"])?.name,
    };
  }
  getContextPlan(view: TranscriptSnapshot) {
    this.check(view);
    const meta = this.latest(view, ["compaction"]);
    if (!meta) {
      for (const pin of pinnedHistory(this.db, this.sessionId))
        if (pin.endSeq) {
          const owner = new SqliteTranscriptStore(this.db, pin.source, this.dbPath);
          const inherited = owner.localContextPlan(Math.min(view.endSeq, pin.endSeq));
          return { ...inherited, snapshot: view };
        }
      return { snapshot: view, firstKeptSeq: 1 };
    }
    return { ...this.compactionPlan(meta, view), snapshot: view };
  }
  private localContextPlan(endSeq: number) {
    const view = { generation: this.generation() ?? this.sessionId, endSeq };
    const meta = this.latest(view, ["compaction"]);
    return meta ? this.compactionPlan(meta, view) : { firstKeptSeq: 1 };
  }
  private compactionPlan(meta: { id: string; firstKeptEntryId: string }, view: TranscriptSnapshot) {
    const compaction = readEntryById(this.db, this.sessionId, meta.id);
    // The plan needs only the retained sequence. The context reader loads the boundary message.
    const boundary = this.db
      .prepare(
        "select data->>'$.seq' as seq from session_entry where id=? and session_id=? and type glob 'zpi/transcript/*'",
      )
      .get(entryKey(this.sessionId, meta.firstKeptEntryId), this.sessionId);
    const firstKeptSeq = Number(boundary?.seq ?? this.readEntryById(meta.firstKeptEntryId, view)?.seq);
    if (!firstKeptSeq || !compaction || firstKeptSeq >= compaction.seq)
      throw new Error("Invalid compaction boundary");
    return { snapshot: view, firstKeptSeq, compaction };
  }
  *readUnresolvedToolJournals(view: TranscriptSnapshot): Iterable<SessionEntry[]> {
    this.check(view);
    const rows = this.db
      .prepare(`select json_extract(data,'$.data.id') as journal,
      json_extract(data,'$.data.committed') as committed, json_extract(data,'$.data.anchorId') as anchor
      from session_entry where session_id=? and type=? and json_extract(data,'$.customType')='zpi.streaming_tools'
      and json_extract(data,'$.seq')<=? order by rowid`)
      .iterate(this.sessionId, `${prefix}custom`, view.endSeq);
    const pending = new Map<string, string | null>();
    for (const row of rows) {
      if (row.committed) pending.delete(String(row.journal));
      else if (!pending.has(String(row.journal)))
        pending.set(String(row.journal), row.anchor === null ? null : String(row.anchor));
    }
    if (!pending.size) return;
    const first = Math.min(
      ...Array.from(pending.values(), (id) => (id && this.readEntryById(id, view)?.seq) || 1),
    );
    yield Array.from(this.readRange(first, view.endSeq, view), ({ entry }: IndexedSessionEntry) => entry);
  }
  // The desktop history worker writes this store directly. Check ownership at
  // the source, after the write lock, before publishing or changing native rows.
  private write<T>(operation: () => T, owner?: string, entry?: SessionEntry): T {
    const run = () => {
      if (hasActiveWriter(this.db, this.sessionId, owner)) throw new ActiveWriterError();
      return operation();
    };
    // Preserve independently committed message parts. An unqueued user claims
    // its marker inside appendEntry's first transaction. A live assistant holds one.
    const message = entry?.type === "message" ? entry.message : undefined;
    if (
      (message?.role === "user" && !message.synthetic && !message.inputId) ||
      (message?.role === "assistant" && owner && hasActiveWriter(this.db, this.sessionId))
    )
      return run();
    return withTransaction(this.db, run);
  }
  promptSnapshot(
    provider: string,
    model: string,
    system: import("./transcript-store.ts").PromptSystemMessage[],
  ) {
    return this.write(
      () => promptSnapshot(this.db, this.sessionId, provider, model, system),
      this.assistantId,
    );
  }
  beginCompaction(id: string, trigger: "auto" | "manual" | "reactive", midTurn?: boolean) {
    this.write(() => beginCompaction(this.db, this.sessionId, id, trigger, midTurn), this.assistantId);
  }
  failCompaction(id: string, reason: string) {
    this.write(() => failCompaction(this.db, this.sessionId, id, reason), this.assistantId);
  }
  private assistantId?: string;
  get activeAssistantId() {
    return this.assistantId;
  }
  recoverAssistantSteps() {
    recoverAssistantSteps(this.db, this.sessionId);
  }
  beginAssistantStep(message: AssistantMessage) {
    this.assistantId = this.write(() => beginAssistantStep(this.db, this.sessionId, message));
  }
  startAssistantTool(call: ToolCall, index?: number) {
    const id = this.assistantId;
    if (id) this.write(() => startAssistantTool(this.db, this.sessionId, id, call, index), id);
  }
  settleAssistantTool(result: ToolResultMessage) {
    const id = this.assistantId;
    if (id) this.write(() => settleAssistantTool(this.db, this.sessionId, id, result), id);
  }
  admitInput(message: UserMessage, delivery: "startNow" | "guide" | "queue") {
    const id = message.inputId;
    if (!id) throw new Error("Missing input ID");
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("\n");
    const now = Date.now();
    this.db
      .prepare(`insert into session_input(id,session_id,kind,delivery,payload,admitted_sequence,status,time_created,time_updated)
      values(?,?,'sendText',?,?,(select coalesce(max(admitted_sequence),-1)+1 from session_input where session_id=?),'admitted',?,?)
      on conflict(id) do update set delivery=case when excluded.delivery='startNow' then session_input.delivery else excluded.delivery end,time_updated=excluded.time_updated
      where session_input.session_id=excluded.session_id and session_input.status='admitted'`)
      .run(
        id,
        this.sessionId,
        delivery,
        JSON.stringify({ text, ...(Array.isArray(message.content) ? { content: message.content } : {}) }),
        this.sessionId,
        now,
        now,
      );
    const row = this.db.prepare("select session_id,status from session_input where id=?").get(id);
    if (row?.session_id !== this.sessionId || row.status !== "admitted")
      throw new Error("Input ID already consumed");
  }
  pendingInputs() {
    return this.db
      .prepare(
        "select id from session_input where session_id=? and status='admitted' order by admitted_sequence",
      )
      .all(this.sessionId)
      .map((row) => String(row.id));
  }
  settleInputs(ids: readonly string[], status: "cancelled" | "discarded" | "failed", reason?: string) {
    if (!ids.length) return;
    withTransaction(this.db, () => {
      // A turn can start after the desktop reads its resume candidates.
      if (reason === "session_resumed" && hasActiveWriter(this.db, this.sessionId))
        throw new ActiveWriterError();
      const stmt = this.db.prepare(
        "update session_input set status=?,status_reason=?,time_updated=? where session_id=? and id=? and status='admitted'",
      );
      for (const id of ids) stmt.run(status, reason ?? null, Date.now(), this.sessionId, id);
    });
  }
  append(entry: SessionEntry) {
    if (!existsSync(this.dbPath) && this.dbPath !== ":memory:")
      throw new Error("Session database no longer exists");
    const input =
      entry.type === "message" && entry.message.role === "user" ? entry.message.inputId : undefined;
    this.write(
      () => {
        appendEntry(this.db, this.sessionId, entry, this.assistantId);
        if (entry.type === "compaction") clearPromptSnapshot(this.db, this.sessionId);
        if (!input) return;
        const messageID = this.latest(this.snapshot(), ["message"])?.messageId;
        const promotion = this.db
          .prepare(`update session_input set status='promoted',promoted_message_id=?,promoted_sequence=(
        select coalesce(max(promoted_sequence),-1)+1 from session_input where session_id=?),time_updated=?
        where session_id=? and id=? and status='admitted'`)
          .run(messageID ?? entry.id, this.sessionId, Date.now(), this.sessionId, input);
        // Imported history can carry IDs without admissions. If an admission
        // exists, promotion and publication must succeed in the same transaction.
        if (
          !promotion.changes &&
          this.db
            .prepare("select 1 from session_input where session_id=? and id=?")
            .get(this.sessionId, input)
        )
          throw new Error("Input ID already consumed");
      },
      this.assistantId,
      entry,
    );
  }
  private assertRewindable() {
    if (
      this.db
        .prepare(
          "select 1 from session_entry where session_id=? and type in ('zpi/pending_write','zpi/compacting') limit 1",
        )
        .get(this.sessionId)
    )
      throw new Error("Cannot rewind a session with an active writer");
  }
  /** Rewind a desktop run at its start marker. Keep native identities in the surviving prefix. */
  truncateRun(view: TranscriptSnapshot, startId: string, runId: string, generation: string = randomUUID()) {
    const db = this.db,
      id = this.sessionId;
    withTransaction(db, () => {
      if (this.check(view).endSeq !== view.endSeq) throw new Error("Stale transcript snapshot");
      const start = db
        .prepare(`select rowid,data->>'$.seq' seq from session_entry where id=? and session_id=?
        and type='zpi/transcript/custom' and data->>'$.customType'='zpi.run'
        and data->>'$.data.phase'='start' and data->>'$.data.runId'=?`)
        .get(entryKey(id, startId), id, runId);
      if (
        !start ||
        db
          .prepare(`select 1 from session_entry where session_id=? and rowid>? and
        type='zpi/transcript/custom' and data->>'$.customType'='zpi.run' and data->>'$.data.phase'='start' limit 1`)
          .get(id, start.rowid)
      )
        throw new Error("Stale run boundary");
      this.assertRewindable();
      preservePinnedHistory(this, Number(start.seq));
      clearPromptSnapshot(db, id);
      // A result can be published separately from its assistant declaration. Strip the result
      // state even if the owning declaration survives this boundary.
      db.prepare(`update part set data=json_remove(json_set(data,'$.state.status','pending'),
        '$.state.output','$.state.error','$.state.metadata','$.state.attachments','$.state.time','$.state.title')
        where session_id=? and id in (select data->>'$.toolPartId' from session_entry
        where session_id=? and rowid>=? and type='zpi/transcript/message' and data->>'$.toolPartId' is not null)`).run(
        id,
        id,
        start.rowid,
      );
      db.prepare(
        "delete from session_entry where session_id=? and rowid>=? and type glob 'zpi/transcript/*'",
      ).run(id, start.rowid);
      // Standalone tool results and the native compaction timeline have implicit message owners.
      db.prepare(`with retained as materialized (
        select data->>'$.messageId' as mid,data->>'$.toolPartId' as pid,type from session_entry
        where session_id=? and type in ('zpi/transcript/message','zpi/transcript/compaction')
      ), owners as materialized (
        select mid from retained where mid is not null union select p.message_id from retained r
        cross join part p on p.id=r.pid where p.session_id=? union select message_id from part
        where session_id=? and data->>'$.summaryMessageId' in (select mid from retained where type='zpi/transcript/compaction')
      ) delete from message where session_id=? and id not in (select * from owners)`).run(id, id, id, id);
      const now = Date.now();
      db.prepare(`update session_input set status='discarded',status_reason='transcript_replaced',promoted_message_id=null,time_updated=?
        where session_id=? and status='promoted' and not exists (select 1 from message where id=promoted_message_id and session_id=?)`).run(
        now,
        id,
        id,
      );
      db.prepare(`update session set title_message_id=null,title=case when title_source='first_input' then 'Untitled session' else title end
        where id=? and title_message_id is not null and not exists (select 1 from message where id=title_message_id and session_id=?)`).run(
        id,
        id,
      );
      db.prepare("update session set time_compacting=null,time_updated=? where id=?").run(now, id);
      db.prepare("delete from session_entry where session_id=? and type='zpi/generation'").run(id);
      db.prepare(
        "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,'zpi/generation',?,?,?)",
      ).run(randomUUID(), id, now, now, JSON.stringify(generation));
    });
    this.assistantId = undefined;
  }
  replace(header: SessionHeader, entries: Iterable<SessionEntry>) {
    if (header.id !== this.getHeader().id) throw new Error("Cannot replace another session's transcript");
    withTransaction(this.db, () => {
      this.assertRewindable();
      // A rewind can read its own source. Finish that read before replacing any rows.
      this.db.exec(
        "create temp table if not exists zpi_replace_entries (seq integer primary key, data text not null)",
      );
      this.db.exec("delete from temp.zpi_replace_entries");
      const stage = this.db.prepare("insert into temp.zpi_replace_entries(data) values(?)");
      for (const entry of entries) stage.run(JSON.stringify(entry));
      preservePinnedHistory(this);
      // A replacement supplies the entire logical transcript, including any inherited prefix.
      this.db
        .prepare("update session_entry set data=json_set(data,'$.endSeq',0,'$.lastId',null) where id=?")
        .run(`${this.sessionId}:pinned-history`);
      // Prior projections may refer to messages or system prompts removed by the replacement.
      clearPromptSnapshot(this.db, this.sessionId);
      this.db.prepare("delete from message where session_id=?").run(this.sessionId);
      this.db
        .prepare(
          "delete from session_entry where session_id=? and (type glob 'zpi/transcript/*' or type in ('runtime/model_selection','zpi/generation','zpi/compacting','zpi/pending_write'))",
        )
        .run(this.sessionId);
      // Moving a draft changes workspace identity. Editing history in its existing workspace does not.
      this.db
        .prepare("update session set path=?, directory=?, project_id=? where id=? and directory<>?")
        .run(header.cwd, header.cwd, sessionProjectId(header.cwd), this.sessionId, header.cwd);
      this.db
        .prepare(`update session set time_updated=?, time_compacting=null, title_message_id=null,
          title=case when title_source in ('custom','first_input') then 'Untitled session' else title end,
          title_source=case when title_source='custom' then 'first_input' else title_source end where id=?`)
        .run(Date.now(), this.sessionId);
      this.db
        .prepare("update session_input set promoted_message_id=null where session_id=? and status='promoted'")
        .run(this.sessionId);
      for (const row of this.db.prepare("select data from temp.zpi_replace_entries order by seq").iterate()) {
        const entry: SessionEntry = JSON.parse(String(row.data));
        appendEntry(this.db, this.sessionId, entry);
        if (entry.type === "message" && entry.message.role === "user" && entry.message.inputId)
          this.db
            .prepare(
              "update session_input set promoted_message_id=(select json_extract(data,'$.messageId') from session_entry where id=?) where session_id=? and id=? and status='promoted'",
            )
            .run(entryKey(this.sessionId, entry.id), this.sessionId, entry.message.inputId);
      }
      this.db
        .prepare(`update session_input set status='discarded',status_reason='transcript_replaced',time_updated=?
        where session_id=? and status='promoted' and promoted_message_id is null`)
        .run(Date.now(), this.sessionId);
      this.db.exec("delete from temp.zpi_replace_entries");
      const now = Date.now();
      this.db
        .prepare(
          "insert into session_entry(id,session_id,type,time_created,time_updated,data) values(?,?,'zpi/generation',?,?,?)",
        )
        .run(randomUUID(), this.sessionId, now, now, JSON.stringify(randomUUID()));
    });
  }
}
