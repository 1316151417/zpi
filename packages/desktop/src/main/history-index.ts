import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@zpi-dev/ai";
import { contentText, isJsonObject, type UserMessage } from "@zpi-dev/ai";
import { visualizationReply } from "@zpi-dev/builtin-plugins/visualization-references";
import type {
  HistoryConfiguration,
  IndexedSessionEntry,
  PromptSystemMessage,
  SnapshotPaths,
  TranscriptContextPlan,
  TranscriptCopySource,
  TranscriptSnapshot,
  TranscriptState,
  TranscriptStore,
} from "@zpi-dev/coding-agent";
import {
  importTranscriptRecords,
  isUserGuide,
  maxSessionEntryBytes,
  openSessionDatabase,
  parseSessionLocator,
  type SessionEntry,
  type SessionHeader,
  SqliteTranscriptStore,
} from "@zpi-dev/coding-agent";
import type { CompactTrigger } from "../../../coding-agent/src/core/compact-active.ts";
import { hasActiveWriter } from "../../../coding-agent/src/core/session-sqlite/entries.ts";
import { taskSearchTextLimit } from "../shared/task-search.ts";
import { entryFileChange } from "./file-changes.ts";
import { HistoryPerformance } from "./history-performance.ts";
import { readTranscriptRecords } from "./transcript-copy.ts";
import { deleteTranscriptIndex, ensureTranscriptSchema, transcriptPathKey } from "./transcript-schema.ts";
import {
  decodeTranscriptEntry,
  encodeTranscriptEntry,
  type TranscriptHeader,
  validateTranscriptEntry,
  validateTranscriptHeader,
} from "./transcript-v2.ts";

export interface Span {
  start: number;
  end: number;
}
export type OnHistoryReplaced = (path: string, header: SessionHeader) => void;
export type DesktopForkType = "fork" | "selection_side_chat";
export interface RunBoundary {
  start: Span;
  end?: Span;
  ordinal: number;
  auxiliary?: boolean;
  runId: string;
}
interface IndexData {
  header: TranscriptHeader;
  parentId: string | null;
  size: number;
  hiddenEndSeq: number;
  inheritedState?: TranscriptState;
  inheritedUsage?: SessionEntry;
  cacheRead: number;
  cacheInput: number;
  lastActivityAt?: number;
}
export interface HistoryMetadata {
  path: string;
  data: IndexData;
  seq: number;
}
type Row = Record<string, string | number | null>;
// node:sqlite truncates TEXT (including scalar-function arguments) at an embedded NUL.
// Decode the complete bytes and normalize only the searchable copy.
export function decodeSearchText(bytes: SQLOutputValue) {
  if (!ArrayBuffer.isView(bytes)) throw new Error("storage: Invalid history search bytes");
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  const hasNul = raw.includes("\0");
  return { text: hasNul ? raw.replaceAll("\0", " ") : raw, hasNul };
}
const projectionVersion = "sqlite-session-v2";
function projectionGeneration(generation: string, hiddenEndSeq: number): string {
  const version = `${generation}:${projectionVersion}`;
  return hiddenEndSeq ? `${version}:local-after-${hiddenEndSeq}` : version;
}
const pageByteLimit = 2 * 1024 * 1024;
const initialState = (): TranscriptState => ({
  model: null,
  thinkingLevel: "off",
  lastThinkingLevel: "medium",
  hasThinkingEntry: false,
  lastMessageSeq: 0,
  lastCompactionSeq: 0,
});
const isThinkingLevel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && value === value.trim();

export function recordSideChatBoundary(
  db: DatabaseSync,
  id: string,
  endSeq: number,
  previousEnd?: number,
): void {
  const now = Date.now();
  db.prepare(`insert into session_entry(id,session_id,type,time_created,time_updated,data)
    values(?,?,'desktop/side_chat_boundary',?,?,?) on conflict(id) do nothing`).run(
    `${id}:side-chat-boundary`,
    id,
    now,
    now,
    JSON.stringify({ endSeq, previousEnd }),
  );
}

/** Desktop run boundaries and view projections can be rebuilt from the CLI session database. */
export class HistoryIndex implements TranscriptStore {
  data!: IndexData;
  readBytes = 0;
  private seq = 0;
  private currentRun = "";
  writeError?: Error;
  private state = initialState();
  path: string;
  readonly db: DatabaseSync;
  key: string;
  protected readonly onReplaced?: OnHistoryReplaced;
  private missingDerivedTables = false;
  private batchStatements?: Map<string, StatementSync>;
  private source!: SqliteTranscriptStore;
  private readonly sessionDb: DatabaseSync;
  private readonly sessionDbPath: string;
  private readonly ownsSessionDb: boolean;
  constructor(
    path: string,
    db: DatabaseSync,
    onReplaced?: OnHistoryReplaced,
    readOnly = false,
    sessions?: DatabaseSync,
  ) {
    this.onReplaced = onReplaced;
    this.path = path;
    this.db = db;
    this.key = transcriptPathKey(db, path);
    this.missingDerivedTables = ensureTranscriptSchema(db, readOnly);
    const location = parseSessionLocator(path);
    this.sessionDbPath =
      location?.dbPath ??
      sessions?.location() ??
      join(dirname(db.location() ?? path), "cli", "db", "db.sqlite");
    this.sessionDb = sessions ?? openSessionDatabase(this.sessionDbPath);
    this.ownsSessionDb = !sessions;
    if (location && this.sessionDb.prepare("SELECT 1 FROM session WHERE id=?").get(location.sessionId))
      this.source = new SqliteTranscriptStore(this.sessionDb, location.sessionId, this.sessionDbPath);
  }
  close(): void {
    if (this.ownsSessionDb) this.sessionDb.close();
  }
  private bindSource(source: SqliteTranscriptStore): void {
    this.source = source;
    this.path = source.getFile();
    this.key = transcriptPathKey(this.db, this.path);
  }
  publishedMetadata(): HistoryMetadata {
    if (this.writeError) throw this.writeError;
    return {
      path: this.path,
      data: this.data,
      seq: this.seq,
    };
  }
  protected adoptMetadata(value: HistoryMetadata): void {
    if (this.path !== value.path) this.key = transcriptPathKey(this.db, value.path);
    this.path = value.path;
    this.data = value.data;
    this.seq = value.seq;
    this.writeError = undefined;
  }
  private prepare(sql: string): StatementSync {
    if (!this.batchStatements) return this.db.prepare(sql);
    let statement = this.batchStatements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.batchStatements.set(sql, statement);
    }
    return statement;
  }
  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.prepare(sql).all(this.key, ...args) as Row[];
  }
  private one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.prepare(sql).get(this.key, ...args) as Row | undefined;
  }
  private run(sql: string, ...args: SQLInputValue[]): void {
    this.prepare(sql).run(this.key, ...args);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT transcript_write");
    try {
      const result = fn();
      this.db.exec("RELEASE transcript_write");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO transcript_write; RELEASE transcript_write");
      throw error;
    }
  }
  static create(
    path: string,
    db: DatabaseSync,
    header: SessionHeader,
    onReplaced?: OnHistoryReplaced,
    sessions?: DatabaseSync,
    parentId?: string,
    taskType?: string,
  ): HistoryIndex {
    const index = new HistoryIndex(path, db, onReplaced, false, sessions);
    index.bindSource(
      SqliteTranscriptStore.create(index.sessionDb, header, index.sessionDbPath, parentId, taskType),
    );
    index.refresh();
    return index;
  }
  private reset(header: TranscriptHeader, size: number, hiddenEndSeq: number, boundary?: SessionEntry): void {
    deleteTranscriptIndex(this.db, this.key);
    this.seq = hiddenEndSeq;
    this.currentRun = "";
    this.state = hiddenEndSeq ? this.inheritedStateAt(hiddenEndSeq) : initialState();
    this.data = {
      header,
      size,
      hiddenEndSeq,
      parentId: boundary?.id ?? null,
      inheritedState: hiddenEndSeq ? { ...this.state } : undefined,
      cacheRead: 0,
      cacheInput: 0,
      lastActivityAt: boundary ? Date.parse(boundary.timestamp) : undefined,
    };
    if (hiddenEndSeq) this.restoreInheritedUsage();
  }
  private inheritedStateAt(endSeq: number): TranscriptState {
    const pinned = this.source.pinnedStateAt(endSeq);
    if (pinned) {
      const last = this.sessionDb
        .prepare(
          "select data->>'$.seq' seq from session_entry where session_id=? and type='zpi/transcript/message' and data->>'$.seq'<=? order by rowid desc limit 1",
        )
        .get(this.source.sessionId, endSeq);
      return { ...pinned, lastMessageSeq: Number(last?.seq ?? pinned.lastMessageSeq) };
    }
    // The fork stores historical composer choices in context boundaries, independently of live selection.
    const id = this.source.sessionId;
    const latest = (type: string) =>
      Number(
        this.sessionDb
          .prepare(
            "select data->>'$.seq' as seq from session_entry where session_id=? and type=? and data->>'$.seq'<=? order by rowid desc limit 1",
          )
          .get(id, type, endSeq)?.seq ?? 0,
      );
    const row = this.sessionDb
      .prepare(`select data->'$.data.historyConfiguration' as config from session_entry
      where session_id=? and type='zpi/transcript/custom' and data->>'$.customType'='zpi.context_boundary'
      and data->>'$.seq'<=? order by rowid desc limit 1`)
      .get(id, endSeq);
    return {
      ...initialState(),
      ...(row?.config ? JSON.parse(String(row.config)) : {}),
      lastMessageSeq: latest("zpi/transcript/message"),
      lastCompactionSeq: latest("zpi/transcript/compaction"),
    };
  }
  private restoreInheritedUsage(): void {
    const summary = this.source.assistantUsageSince(this.state.lastCompactionSeq + 1, {
      ...this.snapshot(),
      endSeq: this.data.hiddenEndSeq,
    });
    this.data.inheritedUsage = summary?.entry;
    if (summary && this.seq === this.data.hiddenEndSeq) {
      this.data.cacheRead = summary.cacheRead;
      this.data.cacheInput = summary.cacheInput;
    }
  }
  async load(
    parentId?: string,
    taskType?: string,
    expectedId?: string,
    recover = true,
    hiddenEndSeq?: number,
  ): Promise<void> {
    if (expectedId && this.source && this.source.getHeader().id !== expectedId)
      throw new Error("storage: Session identity mismatch");
    const legacyKey = this.source ? undefined : this.key;
    if (!this.source) {
      if (!existsSync(this.path)) throw new Error("storage: Missing legacy session file");
      const records = readTranscriptRecords(this.path);
      try {
        const header = validateTranscriptHeader(records.next().value);
        if (expectedId && header.id !== expectedId) throw new Error("storage: Session identity mismatch");
        const sourcePath = this.path;
        function* entries(): Iterable<SessionEntry> {
          let seq = 0;
          let parentId: string | null = null;
          for (const row of records) {
            const entry = decodeTranscriptEntry(row);
            if (!isJsonObject(row) || row.seq !== ++seq || entry.parentId !== parentId)
              throw new Error("storage: Invalid legacy transcript sequence/chain");
            parentId = entry.id;
            yield entry;
          }
        }
        this.bindSource(
          importTranscriptRecords(this.sessionDb, this.sessionDbPath, sourcePath, header, entries(), {
            parentId,
            taskType,
          }),
        );
      } finally {
        records.return(undefined);
      }
    }
    if (recover) this.source.recoverAssistantSteps();
    this.trackWrite(() => this.refresh(legacyKey, hiddenEndSeq));
  }
  private refresh(legacyKey?: string, catalogBoundary?: number): void {
    const snapshot = this.source.snapshot();
    const header = validateTranscriptHeader({
      ...this.source.getHeader(),
      version: 2,
      generation: snapshot.generation,
    });
    const cached = this.one("SELECT * FROM transcript_state WHERE path=?");
    const tail = this.one(
      "SELECT seq,entry_id,offset,length FROM transcript_entries WHERE path=? ORDER BY seq DESC LIMIT 1",
    );
    const marker = this.sessionDb
      .prepare(`select data->>'$.endSeq' as seq, data->>'$.previousEnd' as previousEnd
      from session_entry where id=? and type='desktop/side_chat_boundary'`)
      .get(`${this.source.sessionId}:side-chat-boundary`);
    if (
      !marker &&
      catalogBoundary === undefined &&
      this.sessionDb
        .prepare("select 1 from session_entry where id=?")
        .get(`${this.source.sessionId}:pinned-history`)
    )
      throw new Error("storage: Missing side chat boundary");
    const hiddenEndSeq = Number(marker?.seq ?? catalogBoundary ?? 0);
    if (
      !Number.isSafeInteger(hiddenEndSeq) ||
      hiddenEndSeq < 0 ||
      hiddenEndSeq > snapshot.endSeq ||
      (catalogBoundary !== undefined && catalogBoundary !== hiddenEndSeq)
    )
      throw new Error("storage: Invalid side chat boundary");
    const boundary = hiddenEndSeq
      ? this.source.getTail({ ...snapshot, endSeq: hiddenEndSeq })?.entry
      : undefined;
    let baseSize = Number(marker?.previousEnd ?? Buffer.byteLength(JSON.stringify(header)) + 1);
    if (!marker && catalogBoundary !== undefined) {
      // Old durable input acknowledgements contain absolute byte watermarks. Keep their local offsets.
      const prior = this.db
        .prepare("SELECT offset+length AS end FROM transcript_entries WHERE path=? AND seq=? AND entry_id=?")
        .get(legacyKey ?? this.key, hiddenEndSeq, boundary?.id ?? null);
      if (prior) baseSize = Number(prior.end);
      recordSideChatBoundary(
        this.sessionDb,
        this.source.sessionId,
        hiddenEndSeq,
        prior ? baseSize : undefined,
      );
    }
    this.transaction(() => {
      const current =
        !this.missingDerivedTables &&
        cached &&
        cached.generation === projectionGeneration(snapshot.generation, hiddenEndSeq) &&
        cached.header === JSON.stringify(header) &&
        cached.seq === (tail?.seq ?? hiddenEndSeq) &&
        Number(cached.seq) <= snapshot.endSeq &&
        cached.parent_id === (tail?.entry_id ?? boundary?.id ?? null) &&
        cached.size === (tail ? Number(tail.offset) + Number(tail.length) : baseSize) &&
        // The tail can survive a gap. Count only the local keys on the covering (path,seq) index.
        this.one(
          "SELECT COUNT(*) AS n FROM transcript_entries WHERE path=? AND seq>? AND seq<=?",
          hiddenEndSeq,
          Number(cached.seq),
        )?.n ===
          Number(cached.seq) - hiddenEndSeq;
      if (current) {
        this.seq = Number(cached.seq);
        this.currentRun = String(cached.current_run);
        this.data = {
          header,
          hiddenEndSeq,
          inheritedState: hiddenEndSeq ? this.inheritedStateAt(hiddenEndSeq) : undefined,
          parentId: cached.parent_id as string | null,
          size: Number(cached.size),
          cacheRead: Number(cached.cache_read),
          cacheInput: Number(cached.cache_input),
          lastActivityAt: cached.activity === null ? undefined : Number(cached.activity),
        };
        try {
          this.state = this.getStateAt(this.snapshot());
          if (
            hiddenEndSeq &&
            this.state.lastCompactionSeq <= hiddenEndSeq &&
            !this.one("SELECT 1 FROM transcript_projections WHERE path=? AND key='usage'")
          )
            this.restoreInheritedUsage();
          if (this.seq === snapshot.endSeq && !legacyKey) return;
        } catch {
          // Invalid checkpoint JSON belongs only to the derived projection.
          this.reset(header, baseSize, hiddenEndSeq, boundary);
        }
      } else this.reset(header, baseSize, hiddenEndSeq, boundary);
      this.batchStatements = new Map();
      try {
        for (const { entry } of this.source.readRange(this.seq + 1, snapshot.endSeq, snapshot))
          this.ingest(entry);
        this.saveProjectionState();
        if (legacyKey && legacyKey !== this.key) deleteTranscriptIndex(this.db, legacyKey);
      } finally {
        this.batchStatements = undefined;
      }
    });
    this.missingDerivedTables = false;
  }
  private ingest(
    entry: SessionEntry,
    start = this.data.size,
    end = start + Buffer.byteLength(JSON.stringify(encodeTranscriptEntry(entry, this.seq + 1))) + 1,
  ): void {
    validateTranscriptEntry(entry);
    if (entry.parentId !== this.data.parentId) throw new Error("storage: Invalid append parent");
    const seq = this.seq + 1;
    const kept =
      entry.type === "compaction"
        ? (this.one(
            "SELECT seq FROM transcript_entries WHERE path=? AND entry_id=?",
            entry.firstKeptEntryId,
          ) ?? this.inheritedEntry(entry.firstKeptEntryId, this.snapshot()))
        : undefined;
    if (entry.type === "compaction" && !kept)
      throw new Error("storage: Missing compaction retained boundary");
    this.run(
      "INSERT INTO transcript_entries VALUES(?,?,?,?,?,?,?,?,?,?)",
      seq,
      entry.id,
      entry.type,
      entry.type === "message" ? entry.message.role : null,
      start,
      end - start,
      this.currentRun || null,
      entryFileChange(entry) ? 1 : 0,
      kept ? Number(kept.seq) : null,
    );
    this.seq = seq;
    this.data.parentId = entry.id;
    this.data.size = end;
    if (entry.type === "compaction") {
      this.state.lastCompactionSeq = seq;
      this.data.inheritedUsage = undefined;
      this.data.cacheRead = this.data.cacheInput = 0;
      this.run("DELETE FROM transcript_projections WHERE path=? AND key='usage'");
    }
    if (entry.type === "message") {
      this.state.lastMessageSeq = seq;
      const m = entry.message;
      if (
        m.role === "assistant" &&
        !["error", "aborted"].includes(m.stopReason) &&
        m.usageAvailable !== false &&
        (m.usageAvailable === true || m.usage.totalTokens > 0)
      ) {
        this.data.inheritedUsage = undefined;
        this.project("usage", seq, { ...entry, message: { ...m, content: [] } });
        if (m.cacheUsageAvailable === true) {
          this.data.cacheRead += m.usage.cacheRead;
          this.data.cacheInput += m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
        }
      }
    }
    if (entry.type === "compaction" || seq % 64 === 0)
      this.run("INSERT INTO transcript_checkpoints VALUES(?,?,?)", seq, JSON.stringify(this.state));
    if (entry.type === "custom" && isJsonObject(entry.data)) {
      const value = entry.data;
      if (entry.customType === "zpi.run")
        this.project(entry.customType, seq, {
          ...entry,
          data: {
            phase: value.phase ?? null,
            runId: value.runId ?? null,
            status: value.status ?? null,
            startedAt: value.startedAt ?? null,
            endedAt: value.endedAt ?? null,
            queueItemId: value.queueItemId ?? null,
          },
        });
      if (entry.customType === "zpi.run" && typeof value.runId === "string") {
        this.currentRun = value.runId;
        if (value.phase === "start") {
          this.run(
            "INSERT INTO transcript_anchors VALUES(?,?,?)",
            start,
            JSON.stringify({
              ...entry,
              data: {
                phase: "start",
                runId: value.runId,
                historyContinuation: true,
                startedAt: value.startedAt,
                ordinalStart: value.ordinalStart,
                modelLabel: typeof value.modelLabel === "string" ? value.modelLabel.slice(0, 512) : "",
              },
            }),
          );
          if (
            isJsonObject(value.modelConfig) &&
            typeof value.modelConfig.provider === "string" &&
            typeof value.modelConfig.modelId === "string"
          )
            this.state.model = { provider: value.modelConfig.provider, modelId: value.modelConfig.modelId };
          const level = value.thinkingLevel;
          if (isThinkingLevel(level)) {
            this.state.thinkingLevel = level;
            this.state.hasThinkingEntry = true;
            if (level !== "off") this.state.lastThinkingLevel = level;
          }
          this.run(
            "INSERT OR REPLACE INTO transcript_checkpoints VALUES(?,?,?)",
            seq,
            JSON.stringify(this.state),
          );
        }
        if (value.phase === "start")
          this.run(
            "INSERT INTO transcript_runs VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            value.runId,
            start,
            end,
            null,
            null,
            typeof value.ordinal === "number" ? value.ordinal : 0,
            value.local === true ? 1 : 0,
            null,
            null,
            typeof value.queueItemId === "string" ? value.queueItemId : null,
          );
        else if (value.phase === "accepted")
          this.prepare(
            "UPDATE transcript_runs SET accepted_seq=?,accepted_end=? WHERE path=? AND run_id=?",
          ).run(seq, end, this.key, value.runId);
        else if (value.phase === "end")
          this.prepare("UPDATE transcript_runs SET end=?,end_end=? WHERE path=? AND run_id=?").run(
            start,
            end,
            this.key,
            value.runId,
          );
      }
      if (
        (entry.customType === "zpi.context_boundary" || entry.customType === "zpi.run") &&
        isJsonObject(value.historyConfiguration)
      ) {
        const config = value.historyConfiguration;
        const model = config.model;
        if (
          model === null ||
          (isJsonObject(model) && typeof model.provider === "string" && typeof model.modelId === "string")
        )
          this.state.model = model as TranscriptState["model"];
        if (isThinkingLevel(config.thinkingLevel)) this.state.thinkingLevel = config.thinkingLevel;
        if (isThinkingLevel(config.lastThinkingLevel))
          this.state.lastThinkingLevel = config.lastThinkingLevel;
        if (typeof config.hasThinkingEntry === "boolean")
          this.state.hasThinkingEntry = config.hasThinkingEntry;
        this.run(
          "INSERT OR REPLACE INTO transcript_checkpoints VALUES(?,?,?)",
          seq,
          JSON.stringify(this.state),
        );
      }
      if (entry.customType === "zpi.agent_call") {
        if (value.phase === "start")
          this.run(
            "INSERT INTO transcript_calls VALUES(?,?,?,?,?,?,?)",
            seq,
            this.currentRun,
            typeof value.ordinal === "number" ? value.ordinal : 0,
            start,
            end,
            0,
          );
        else if (value.phase === "end")
          this.prepare(
            "UPDATE transcript_calls SET end=?,complete=1 WHERE path=? AND seq=(SELECT MAX(seq) FROM transcript_calls WHERE path=? AND run_id=?)",
          ).run(end, this.key, this.key, this.currentRun);
      }
      if (entry.customType === "zpi.streaming_tools" && typeof value.id === "string") {
        if (value.committed === true)
          this.run("DELETE FROM transcript_pending_journals WHERE path=? AND journal_id=?", value.id);
        else
          this.run(
            "INSERT INTO transcript_pending_journals VALUES(?,?,?,?) ON CONFLICT(path,journal_id) DO NOTHING",
            value.id,
            seq,
            typeof value.anchorId === "string" ? value.anchorId : null,
          );
        this.run(
          "INSERT INTO transcript_journals VALUES(?,?,?,?,?)",
          value.id,
          seq,
          typeof value.anchorId === "string" ? value.anchorId : null,
          value.committed === true ? 1 : 0,
        );
      }
    }
    this.prepare("UPDATE transcript_calls SET end=? WHERE path=? AND complete=0").run(end, this.key);
    if (entry.type === "message" || (entry.type === "custom" && entry.customType === "zpi.run")) {
      const at = Date.parse(entry.timestamp);
      if (Number.isFinite(at)) this.data.lastActivityAt = Math.max(this.data.lastActivityAt ?? 0, at);
    }
    let text = "";
    if (
      entry.type === "custom" &&
      entry.customType === "zpi.run" &&
      isJsonObject(entry.data) &&
      entry.data.phase === "start" &&
      typeof entry.data.text === "string"
    )
      text = entry.data.text;
    else if (entry.type === "message" && isUserGuide(entry.message)) {
      const { text: guide, fileReferences, attachments } = entry.message.userGuide;
      text = [guide, ...fileReferences, ...attachments.map((file) => file.name)].filter(Boolean).join("\n");
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      const source = contentText(entry.message.content);
      text = visualizationReply(source)?.text ?? source;
    }
    if (text) this.run("INSERT INTO transcript_search VALUES(?,?,?,?)", seq, this.currentRun, text);
  }
  private project(key: string, seq: number, entry: SessionEntry): void {
    this.run(
      "INSERT INTO transcript_projections VALUES(?,?,?,?) ON CONFLICT(path,key) DO UPDATE SET seq=excluded.seq,value=excluded.value",
      key,
      seq,
      JSON.stringify(entry),
    );
  }
  append(entry: SessionEntry): void {
    if (this.writeError)
      throw new Error("storage: Previous index write failed; reopen before writing", {
        cause: this.writeError,
      });
    validateTranscriptEntry(entry);
    if (entry.parentId !== this.data.parentId) throw new Error("storage: Invalid append parent");
    if (this.one("SELECT seq FROM transcript_entries WHERE path=? AND entry_id=?", entry.id))
      throw new Error("storage: Duplicate entry ID");
    if (entry.type === "compaction" && !this.readEntryById(entry.firstKeptEntryId, this.snapshot()))
      throw new Error("storage: Missing compaction retained boundary");
    const length = Buffer.byteLength(JSON.stringify(encodeTranscriptEntry(entry, this.seq + 1))) + 1;
    if (length - 1 > maxSessionEntryBytes) throw new Error("storage: Entry exceeds 8 MiB");
    this.trackWrite(() => {
      this.source.append(entry);
      this.transaction(() => {
        this.ingest(entry, this.data.size, this.data.size + length);
        this.saveProjectionState();
      });
    });
  }
  private trackWrite(write: () => void): void {
    try {
      write();
      this.writeError = undefined;
    } catch (error) {
      this.writeError = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }
  private saveProjectionState(): void {
    this.run(
      "INSERT OR REPLACE INTO transcript_state VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      projectionGeneration(this.data.header.generation, this.data.hiddenEndSeq),
      JSON.stringify(this.data.header),
      this.data.size,
      Date.now(),
      this.snapshot().generation,
      this.seq,
      this.data.parentId,
      this.currentRun,
      this.data.cacheRead,
      this.data.cacheInput,
      this.data.lastActivityAt ?? null,
    );
  }
  promptSnapshot(
    provider: string,
    model: string,
    system: PromptSystemMessage[],
  ): PromptSystemMessage[] | Promise<PromptSystemMessage[]> {
    return this.source.promptSnapshot(provider, model, system);
  }
  beginCompaction(id: string, trigger: CompactTrigger, midTurn?: boolean): void | Promise<void> {
    return this.source.beginCompaction(id, trigger, midTurn);
  }
  failCompaction(id: string, reason: string): void | Promise<void> {
    return this.source.failCompaction(id, reason);
  }
  beginAssistantStep(message: AssistantMessage): void | Promise<void> {
    return this.source.beginAssistantStep(message);
  }
  startAssistantTool(call: ToolCall, index?: number): void | Promise<void> {
    return this.source.startAssistantTool(call, index);
  }
  settleAssistantTool(result: ToolResultMessage): void | Promise<void> {
    return this.source.settleAssistantTool(result);
  }
  admitInput(message: UserMessage, delivery: "startNow" | "guide" | "queue") {
    if (message.inputId && this.source.pendingInputs().includes(message.inputId)) return;
    this.source.admitInput(message, delivery);
  }
  settleInputs(ids: readonly string[], status: "cancelled" | "discarded" | "failed", reason?: string) {
    this.source.settleInputs(ids, status, reason);
  }
  // The desktop retains its paused queue across reopen. Clear interrupted startNow/guide admissions only.
  pendingInputs(): string[] {
    if (hasActiveWriter(this.sessionDb, this.source.sessionId))
      throw new Error("storage: Session has an active writer. Reopen it after the turn ends.");
    return this.sessionDb
      .prepare(
        "SELECT id FROM session_input WHERE session_id=? AND status='admitted' AND delivery='startNow' ORDER BY admitted_sequence",
      )
      .all(this.getHeader().id)
      .map((row) => String(row.id));
  }
  getHeader(): SessionHeader {
    return this.data.header;
  }
  getFile(): string {
    return this.path;
  }
  snapshot(): TranscriptSnapshot {
    return { generation: this.data.header.generation, endSeq: this.seq };
  }
  private check(snapshot: TranscriptSnapshot): void {
    if (
      snapshot.generation !== this.data.header.generation ||
      snapshot.endSeq > this.seq ||
      snapshot.endSeq < 0
    )
      throw new Error("storage: Stale transcript snapshot");
  }
  getStateAt(snapshot: TranscriptSnapshot): TranscriptState {
    this.check(snapshot);
    if (snapshot.endSeq < this.data.hiddenEndSeq) return this.inheritedStateAt(snapshot.endSeq);
    const row = this.one(
      "SELECT seq,state FROM transcript_checkpoints WHERE path=? AND seq<=? ORDER BY seq DESC LIMIT 1",
      snapshot.endSeq,
    );
    const state = row
      ? (JSON.parse(String(row.state)) as TranscriptState)
      : { ...(this.data.inheritedState ?? initialState()) };
    if (
      !state ||
      typeof state !== "object" ||
      !Number.isSafeInteger(state.lastCompactionSeq) ||
      state.lastCompactionSeq < 0 ||
      state.lastCompactionSeq > snapshot.endSeq ||
      typeof state.hasThinkingEntry !== "boolean"
    )
      throw new Error("storage: Invalid transcript checkpoint");
    const last = this.one(
      "SELECT MAX(seq) AS seq FROM transcript_entries WHERE path=? AND type='message' AND seq<=?",
      snapshot.endSeq,
    );
    state.lastMessageSeq = Number(last?.seq ?? state.lastMessageSeq);
    return state;
  }
  finalReply(runId: string, start: number, end: number) {
    const snapshot = { ...this.snapshot(), endSeq: end };
    this.check(snapshot);
    const row = this.one(
      "SELECT seq,entry_id,length FROM transcript_entries WHERE path=? AND type='message' AND role='assistant' AND seq BETWEEN ? AND ? ORDER BY seq DESC LIMIT 1",
      start,
      snapshot.endSeq,
    );
    const entry = row && this.readIndexedEntry(row, snapshot).entry;
    if (entry?.type !== "message" || entry.message.role !== "assistant") return;
    const { content } = entry.message;
    if (content.some((part) => part.type === "toolCall")) return;
    const reply = content.findLast((part) => part.type === "text" && part.text.trim());
    if (reply?.type !== "text") return;
    const ending = this.getTail(snapshot)?.entry;
    if (
      ending?.type !== "custom" ||
      ending.customType !== "zpi.run" ||
      !isJsonObject(ending.data) ||
      ending.data.phase !== "end" ||
      ending.data.runId !== runId
    )
      throw new Error("storage: Invalid run end");
    return { text: reply.text, status: ending.data.status, snapshot };
  }
  firstUserAfter(start: number, end: number): number | undefined {
    const row = this.one(
      "SELECT seq FROM transcript_entries WHERE path=? AND type='message' AND role='user' AND seq>? AND seq<=? ORDER BY seq LIMIT 1",
      start,
      end,
    );
    return row ? Number(row.seq) : undefined;
  }
  private forkCheckpoints(endSeq: number) {
    const checkpoints: NonNullable<TranscriptCopySource["checkpoints"]> = [];
    const checkpoint = (seq: number, state: TranscriptState) => {
      const { model, thinkingLevel, lastThinkingLevel, hasThinkingEntry } = state;
      const config: HistoryConfiguration = { model, thinkingLevel, lastThinkingLevel, hasThinkingEntry };
      if (JSON.stringify(config) !== JSON.stringify(checkpoints.at(-1)?.config))
        checkpoints.push({ seq, config });
    };
    checkpoint(0, initialState());
    for (const row of this.all(
      "SELECT seq,state FROM transcript_checkpoints WHERE path=? AND seq<=? ORDER BY seq",
      endSeq,
    ))
      checkpoint(Number(row.seq), JSON.parse(String(row.state)));
    return checkpoints;
  }
  prepareFork(snapshot: TranscriptSnapshot, taskType: DesktopForkType) {
    this.check(snapshot);
    const sideChat = taskType === "selection_side_chat";
    const attachmentIds = new Set<string>();
    const performance = new HistoryPerformance();
    const artifacts: Record<string, SnapshotPaths> = {};
    const compactUsage =
      this.sessionDb.prepare(`select json_extract(data,'$.zpi.usage') as usage from part indexed by part_message_sequence_idx
      where message_id=? and session_id=? and data->>'$.type'='compaction'`);
    for (const row of this.sessionDb
      .prepare(`select e.type,e.data->>'$.role' as role,
      case when e.data->>'$.customType'='zpi.run' then e.data->>'$.data.phase' end phase,
      e.data->>'$.messageId' as messageId,e.data->>'$.toolPartId' as partId,
      case when ? then case
        when e.data->>'$.customType'='zpi.run' then e.data->'$.data.attachments'
        when e.data->>'$.role'='user' then m.data->'$.zpi.userGuide.attachments' end end as attachments,
      m.data->'$.tokens' as tokens,m.data->>'$.zpi.usageAvailable' as available,m.data->>'$.zpi.cacheUsageAvailable' as cache,
      ${
        sideChat
          ? "null as beforeFile,null as afterFile,null as patchFile"
          : `p.data->>'$.state.metadata.zpi.fields.details.fileChange.beforeFile' as beforeFile,
      p.data->>'$.state.metadata.zpi.fields.details.fileChange.afterFile' as afterFile,
      p.data->>'$.state.metadata.zpi.fields.details.fileChange.patchFile' as patchFile`
      }
      from session_entry e indexed by session_entry_session_idx
      left join message m on m.id=e.data->>'$.messageId' and m.session_id=e.session_id
      ${sideChat ? "" : "left join part p on p.id=e.data->>'$.toolPartId' and p.session_id=e.session_id"}
      where e.session_id=? and e.type glob 'zpi/transcript/*' order by e.rowid limit ?`)
      .iterate(Number(!sideChat), this.source.sessionId, snapshot.endSeq)) {
      if (row.attachments) {
        const attachments: unknown = JSON.parse(String(row.attachments));
        if (Array.isArray(attachments) || isJsonObject(attachments))
          for (const item of Object.values(attachments))
            if (isJsonObject(item) && typeof item.id === "string") attachmentIds.add(item.id);
      }
      if (row.phase) performance.runPhase(row.phase);
      if (row.role === "user") performance.user();
      if (row.role === "assistant") {
        const tokens = JSON.parse(String(row.tokens));
        performance.step({
          usage: {
            input: tokens.input,
            output: tokens.output,
            cacheRead: tokens.cache.read,
            cacheWrite: tokens.cache.write,
          },
          usageAvailable: row.available === 1,
          cacheUsageAvailable: row.cache === 1,
        });
      }
      if (row.type === "zpi/transcript/compaction") {
        const usage = compactUsage.get(row.messageId, this.source.sessionId)?.usage;
        if (usage) performance.step({ usage: JSON.parse(String(usage)), usageAvailable: true });
      }
      const files: SnapshotPaths = {};
      for (const key of ["beforeFile", "afterFile", "patchFile"] as const)
        if (typeof row[key] === "string") files[key] = row[key];
      if (Object.keys(files).length) artifacts[String(row.partId)] = files;
    }
    const source: TranscriptCopySource = { snapshot, artifacts };
    if (sideChat) source.checkpoints = this.forkCheckpoints(snapshot.endSeq);
    return {
      source,
      attachmentIds: [...attachmentIds],
      totals: performance.snapshot,
    };
  }
  getTail(snapshot: TranscriptSnapshot): IndexedSessionEntry | undefined {
    this.check(snapshot);
    return this.entryAt(snapshot.endSeq);
  }
  private entryAt(seq: number): IndexedSessionEntry | undefined {
    if (seq > 0 && seq <= this.data.hiddenEndSeq)
      return this.source.getTail({ ...this.snapshot(), endSeq: seq });
    const row = this.one("SELECT * FROM transcript_entries WHERE path=? AND seq=?", seq);
    return row ? this.readIndexedEntry(row) : undefined;
  }
  private readIndexedEntry(row: Row, snapshot = this.snapshot()): IndexedSessionEntry {
    const result = this.source.readEntryById(String(row.entry_id), snapshot);
    if (!result || result.seq !== row.seq) throw new Error("storage: Session index boundary mismatch");
    this.readBytes += Number(row.length);
    return result;
  }
  private inheritedEntry(id: string, snapshot: TranscriptSnapshot) {
    return this.data.hiddenEndSeq
      ? this.source.readEntryById(id, {
          ...snapshot,
          endSeq: Math.min(snapshot.endSeq, this.data.hiddenEndSeq),
        })
      : undefined;
  }
  readEntryById(id: string, snapshot: TranscriptSnapshot): IndexedSessionEntry | undefined {
    this.check(snapshot);
    const row = this.one(
      "SELECT seq,entry_id,length FROM transcript_entries WHERE path=? AND entry_id=? AND seq<=?",
      id,
      snapshot.endSeq,
    );
    return row ? this.readIndexedEntry(row, snapshot) : this.inheritedEntry(id, snapshot);
  }
  // Finish the native cursor before yielding to a caller that may write on the same connection.
  private readIndexedBatch(
    rows: Row[],
    snapshot: TranscriptSnapshot,
    types?: readonly SessionEntry["type"][],
  ) {
    if (!rows.length) return [];
    const first = Number(rows[0].seq);
    const last = Number(rows[rows.length - 1].seq);
    const entries = Array.from(
      this.source.readRange(Math.min(first, last), Math.max(first, last), snapshot, types),
    );
    if (first > last) entries.reverse();
    if (entries.length !== rows.length) throw new Error("storage: Session index boundary mismatch");
    for (const [i, row] of rows.entries()) {
      if (entries[i].seq !== row.seq || entries[i].entry.id !== row.entry_id)
        throw new Error("storage: Session index boundary mismatch");
      this.readBytes += Number(row.length);
    }
    return entries;
  }
  *readRange(
    start: number,
    end: number,
    snapshot: TranscriptSnapshot,
    types?: readonly SessionEntry["type"][],
  ) {
    this.check(snapshot);
    const inheritedEnd = Math.min(end, snapshot.endSeq, this.data.hiddenEndSeq);
    // SDK callers may yield to another writer. Close the native cursor before handing them a batch.
    while (start <= inheritedEnd) {
      const batch: IndexedSessionEntry[] = [];
      for (const row of this.source.readRange(start, inheritedEnd, snapshot, types)) {
        batch.push(row);
        if (batch.length === 8) break;
      }
      if (!batch.length) break;
      for (const row of batch) {
        if (this.source.generation() !== snapshot.generation)
          throw new Error("storage: Stale transcript snapshot");
        yield row;
        start = row.seq + 1;
      }
    }
    yield* this.indexedRange(
      Math.max(start, this.data.hiddenEndSeq + 1),
      Math.min(end, snapshot.endSeq),
      snapshot,
      false,
      types,
    );
  }
  readReverse(snapshot: TranscriptSnapshot) {
    return this.indexedRange(this.data.hiddenEndSeq + 1, snapshot.endSeq, snapshot, true);
  }
  private *indexedRange(
    start: number,
    end: number,
    snapshot: TranscriptSnapshot,
    reverse: boolean,
    types?: readonly SessionEntry["type"][],
  ): Iterable<IndexedSessionEntry> {
    this.check(snapshot);
    if (types?.length === 0) return;
    const filter = types ? ` AND type IN (${types.map(() => "?").join(",")})` : "";
    const sql = `SELECT seq,entry_id,length FROM transcript_entries WHERE path=? AND seq BETWEEN ? AND ?${filter} ORDER BY seq ${reverse ? "DESC" : "ASC"} LIMIT 128`;
    let firstRead = true;
    while (start <= end) {
      this.check(snapshot);
      const rows = this.all(sql, start, end, ...(types ?? []));
      if (!types) {
        const first = reverse ? end : start;
        const last = reverse ? end - rows.length + 1 : start + rows.length - 1;
        if (rows[0]?.seq !== first || rows.at(-1)?.seq !== last)
          throw new Error("storage: Session index boundary mismatch");
      }
      if (!rows.length) return;
      let bytes = 0;
      for (const [i, row] of rows.entries()) {
        bytes += Number(row.length);
        if (i > 0 && bytes > pageByteLimit) {
          rows.length = i;
          break;
        }
      }
      const last = Number(rows[rows.length - 1].seq);
      if (reverse) end = last - 1;
      else start = last + 1;
      // Tail inspection and early-stop searches often consume a single entry.
      if (firstRead) {
        firstRead = false;
        yield this.readIndexedEntry(rows[0], snapshot);
        rows.shift();
      }
      for (const entry of this.readIndexedBatch(rows, snapshot, types)) {
        if (this.source.generation() !== snapshot.generation)
          throw new Error("storage: Stale transcript snapshot");
        yield entry;
      }
    }
  }
  *readContextRange(start: number, snapshot: TranscriptSnapshot): Iterable<IndexedSessionEntry> {
    this.check(snapshot);
    const expected = this.db
      .prepare(`select seq,entry_id,length from transcript_entries where path=? and seq between ? and ?
      and type in ('message','microcompact') order by seq`)
      .iterate(this.key, start, snapshot.endSeq);
    try {
      for (const row of this.source.readContextRange(start, snapshot)) {
        if (row.seq <= this.data.hiddenEndSeq) {
          yield row;
          continue;
        }
        const next = expected.next().value;
        if (!next || next.seq !== row.seq || next.entry_id !== row.entry.id)
          throw new Error("storage: Session index boundary mismatch");
        this.readBytes += Number(next.length);
        yield row;
      }
      if (!expected.next().done || this.source.generation() !== snapshot.generation)
        throw new Error("storage: Stale transcript snapshot");
    } finally {
      expected.return?.();
    }
  }
  getContextPlan(snapshot: TranscriptSnapshot): TranscriptContextPlan {
    this.check(snapshot);
    const row = this.one(
      "SELECT seq,kept_seq FROM transcript_entries WHERE path=? AND type='compaction' AND seq<=? ORDER BY seq DESC LIMIT 1",
      snapshot.endSeq,
    );
    if (!row && this.data.inheritedState?.lastCompactionSeq) return this.source.getContextPlan(snapshot);
    return {
      snapshot,
      firstKeptSeq: row ? Number(row.kept_seq) : 1,
      compaction: row ? this.entryAt(Number(row.seq)) : undefined,
    };
  }
  *readUnresolvedToolJournals(snapshot: TranscriptSnapshot): Iterable<SessionEntry[]> {
    this.check(snapshot);
    const groups =
      snapshot.endSeq === this.seq
        ? this.db
            .prepare("SELECT journal_id,first_seq,anchor_id FROM transcript_pending_journals WHERE path=?")
            .all(this.key)
        : this.db
            .prepare(
              "SELECT journal_id,MIN(seq) AS first_seq,MAX(anchor_id) AS anchor_id FROM transcript_journals WHERE path=? AND seq<=? GROUP BY journal_id HAVING MAX(committed)=0",
            )
            .all(this.key, snapshot.endSeq);
    if (groups.length && hasActiveWriter(this.sessionDb, this.source.sessionId)) return;
    for (const item of groups) {
      const row = item as Row;
      const entries: SessionEntry[] = [];
      const anchor = row.anchor_id ? this.readEntryById(String(row.anchor_id), snapshot) : undefined;
      if (anchor) entries.push(anchor.entry);
      const next = this.one(
        "SELECT MIN(seq) AS seq FROM transcript_entries WHERE path=? AND type='message' AND role='user' AND seq>?",
        Number(row.first_seq),
      );
      const end = Math.min(snapshot.endSeq, next?.seq ? Number(next.seq) - 1 : snapshot.endSeq);
      for (const indexed of this.readRange(Number(row.first_seq), end, snapshot)) {
        const e = indexed.entry;
        if (
          e.type === "message" ||
          (e.type === "custom" &&
            e.customType === "zpi.streaming_tools" &&
            isJsonObject(e.data) &&
            e.data.id === row.journal_id)
        )
          entries.push(e);
      }
      yield entries;
    }
  }
  read(span: Span): SessionEntry[] {
    const rows = this.all(
      "SELECT seq,entry_id,length FROM transcript_entries WHERE path=? AND offset>=? AND offset<? ORDER BY seq",
      span.start,
      span.end,
    );
    return this.readIndexedBatch(rows, this.snapshot()).map(({ entry }) => entry);
  }
  getState(): Record<string, SessionEntry> {
    const result: Record<string, SessionEntry> = this.data.inheritedUsage
      ? { usage: this.data.inheritedUsage }
      : {};
    for (const row of this.all("SELECT key,value FROM transcript_projections WHERE path=?"))
      result[String(row.key)] = JSON.parse(String(row.value)) as SessionEntry;
    return result;
  }
  searchIndexText(): string {
    const parts: string[] = [];
    let length = 0;
    for (const row of this.db
      .prepare("SELECT CAST(text AS BLOB) AS bytes FROM transcript_search WHERE path=? ORDER BY seq")
      .iterate(this.key)) {
      const text = decodeSearchText(row.bytes).text.trim();
      if (!text) continue;
      parts.push(text.slice(0, taskSearchTextLimit - length));
      length += text.length + 1;
      if (length >= taskSearchTextLimit) break;
    }
    return parts.join("\n").slice(0, taskSearchTextLimit);
  }
  *searchTextFor(query: string, limit = 80): Iterable<{ runId: string; text: string }> {
    // SQLite can prefilter ordinary rows. NUL rows require the full text before counting a match.
    const needle = query.toLocaleLowerCase();
    let remaining = Math.min(80, Math.max(1, limit || 1));
    for (const row of this.prepare(
      `SELECT run_id,CAST(text AS BLOB) AS bytes FROM transcript_search
       WHERE path=? AND (instr(zpi_lower(text),?)>0 OR instr(CAST(text AS BLOB),X'00')>0) ORDER BY seq`,
    ).iterate(this.key, needle)) {
      const { text, hasNul } = decodeSearchText(row.bytes);
      if (hasNul && !text.toLocaleLowerCase().includes(needle)) continue;
      yield { runId: String(row.run_id), text };
      if (--remaining <= 0) break;
    }
  }
  findRun(runId: string): RunBoundary | undefined {
    const row = this.one("SELECT * FROM transcript_runs WHERE path=? AND run_id=?", runId);
    return row ? runBoundary(row) : undefined;
  }
  latestRun(): RunBoundary | undefined {
    const row = this.one("SELECT * FROM transcript_runs WHERE path=? ORDER BY start DESC LIMIT 1");
    return row ? runBoundary(row) : undefined;
  }
  *listRuns(): Iterable<RunBoundary> {
    for (const row of this.db
      .prepare("SELECT * FROM transcript_runs WHERE path=? ORDER BY start DESC")
      .iterate(this.key))
      yield runBoundary(row as Row);
  }
  *fileChanges(run: RunBoundary, path?: string) {
    const snapshot = this.snapshot();
    const rows = this.db
      .prepare(`SELECT seq,entry_id,offset,length FROM transcript_entries
        WHERE path=? AND file_change=1 AND offset>=? AND offset<? ORDER BY seq`)
      .iterate(this.key, run.start.start, run.end?.end ?? this.data.size);
    for (const row of rows) {
      const change = entryFileChange(this.readIndexedEntry(row as Row, snapshot).entry);
      if (change && (path === undefined || change.path === path)) yield change;
    }
  }
  page(
    before = this.seq + 1,
    count = 10,
    after = 0,
  ): { entries: SessionEntry[]; cursor: number | null; calls: number } {
    if (before === 0) return { entries: [], cursor: null, calls: 0 };
    if (!Number.isSafeInteger(count) || count < 1 || count > 100)
      throw new Error("invalid_input: 历史页大小无效");
    if (!Number.isSafeInteger(before) || before < 1 || before > this.seq + 1)
      throw new Error("invalid_input: 历史游标无效");
    if (!Number.isSafeInteger(after) || after < 0 || after > this.seq)
      throw new Error("invalid_input: 历史边界无效");
    after = Math.max(after, this.data.hiddenEndSeq);
    if (before <= after + 1) return { entries: [], cursor: null, calls: 0 };
    const selected: Row[] = [];
    let bytes = 0;
    let calls = 0;
    const rows =
      this.db.prepare(`SELECT e.seq,e.entry_id,e.offset,e.length,c.seq AS call_seq FROM transcript_entries e
      LEFT JOIN transcript_calls c USING(path,seq) WHERE e.path=? AND e.seq<? AND e.seq>? ORDER BY e.seq DESC`);
    for (const value of rows.iterate(this.key, before, after)) {
      const row = value as Row;
      if (row.seq !== before - selected.length - 1)
        throw new Error("storage: Session index boundary mismatch");
      if (selected.length && bytes + Number(row.length) > pageByteLimit) break;
      selected.push(row);
      bytes += Number(row.length);
      if (row.call_seq !== null && ++calls >= count) break;
    }
    if (!selected.length) throw new Error("storage: Session index boundary mismatch");
    selected.reverse();
    const entries = this.readIndexedBatch(selected, this.snapshot()).map(({ entry }) => entry);
    const first = Number(selected[0].seq);
    // Prefix the enclosing run for UI grouping, without reading its complete body.
    const offset = selected[0]?.offset;
    if (offset !== undefined) {
      const run = this.one(
        "SELECT start,start_end FROM transcript_runs WHERE path=? AND start<=? ORDER BY start DESC LIMIT 1",
        offset,
      );
      if (run && Number(run.start) < Number(offset)) {
        // A continuation needs grouping, not another copy of a potentially 8 MiB input.
        const anchor = this.one(
          `SELECT a.value,e.seq FROM transcript_anchors a JOIN transcript_entries e
            ON e.path=a.path AND e.entry_id=a.value->>'$.id' WHERE a.path=? AND a.offset=?`,
          Number(run.start),
        );
        if (!anchor) throw new Error("storage: Missing run continuation index; rebuild the transcript index");
        const continuation = JSON.parse(String(anchor.value)) as SessionEntry;
        if (continuation.type !== "custom" || !isJsonObject(continuation.data))
          throw new Error("storage: Invalid run continuation index");
        const preceding = this.one(
          "SELECT COUNT(*) AS n FROM transcript_entries WHERE path=? AND type='message' AND role<>'system' AND seq>? AND seq<?",
          Number(anchor.seq),
          first,
        );
        continuation.data.ordinalStart =
          Number(continuation.data.ordinalStart ?? 0) + Number(preceding?.n ?? 0);
        entries.unshift(continuation);
      }
    }
    return { entries, cursor: first > after + 1 ? first : null, calls };
  }
  seqAtOffset(offset: number): number | undefined {
    const row = this.one(
      "SELECT seq FROM transcript_entries WHERE path=? AND offset>=? ORDER BY seq LIMIT 1",
      offset,
    );
    return row ? Number(row.seq) : undefined;
  }
  findAcceptedRun(runId: string): { watermark: number; queueItemId?: string } | undefined {
    const row = this.one(
      "SELECT accepted_end,queue_item_id FROM transcript_runs WHERE path=? AND run_id=? AND accepted_seq IS NOT NULL",
      runId,
    );
    return row
      ? {
          watermark: Number(row.accepted_end),
          queueItemId: row.queue_item_id === null ? undefined : String(row.queue_item_id),
        }
      : undefined;
  }
  sourceGeneration(): string | undefined {
    return this.source.generation();
  }
  truncateRun(snapshot: TranscriptSnapshot, startId: string, runId: string, generation: string): void {
    this.source.truncateRun(snapshot, startId, runId, generation);
    this.trackWrite(() => this.refresh());
  }
  replace(header: SessionHeader, entries: Iterable<SessionEntry>): void {
    const source = this.source;
    const checked = function* () {
      for (const entry of entries) yield validateTranscriptEntry(entry);
    };
    source.replace(header, checked());
    this.trackWrite(() => this.refresh());
    this.onReplaced?.(this.path, this.getHeader());
  }
}
function runBoundary(row: Row): RunBoundary {
  return {
    runId: String(row.run_id),
    start: { start: Number(row.start), end: Number(row.start_end) },
    end: row.end === null ? undefined : { start: Number(row.end), end: Number(row.end_end) },
    ordinal: Number(row.ordinal),
    auxiliary: row.auxiliary === 1,
  };
}
