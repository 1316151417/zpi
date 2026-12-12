import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@zpi-dev/ai";
import type { PromptSystemMessage, TranscriptSnapshot } from "@zpi-dev/coding-agent";
import { type SessionEntry, type SessionHeader, sessionLocator } from "@zpi-dev/coding-agent";
import type { CompactTrigger } from "../../../coding-agent/src/core/compact-active.ts";
import { type TaskSearchSnippet, taskSearchSnippetLimit } from "../shared/task-search.ts";
import {
  type DesktopForkType,
  HistoryIndex,
  type HistoryMetadata,
  type OnHistoryReplaced,
} from "./history-index.ts";
import type { ForkHistory, HistoryCommand } from "./history-worker.ts";
import { stageTranscript } from "./transcript-copy.ts";

/** Owns the only history writer. The main process uses a separate read-only cache connection. */
export class HistoryStorage {
  private worker?: Worker;
  private reader?: DatabaseSync;
  private sessions?: DatabaseSync;
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  private workerFailure?: Error;
  private sequence = 0;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  readonly database: string;
  readonly sessionDatabase: string;
  constructor(database: string, sessionDatabase = join(dirname(database), "cli", "db", "db.sqlite")) {
    this.sessionDatabase = sessionDatabase;
    this.database = database;
  }
  start(): Promise<void> {
    this.starting ??= (async () => {
      this.worker = new Worker(
        new URL(
          import.meta.url.endsWith(".ts") ? "./history-worker.ts" : "./history-worker.js",
          import.meta.url,
        ),
        { workerData: { database: this.database, sessionDatabase: this.sessionDatabase } },
      );
      this.worker.on("message", (message: { id: number; result?: unknown; error?: string }) => {
        const job = this.pending.get(message.id);
        if (!job) return;
        this.pending.delete(message.id);
        if (message.error) job.reject(new Error(message.error));
        else job.resolve(message.result);
      });
      const fail = (error: Error) => {
        this.workerFailure ??= error;
        for (const job of this.pending.values()) job.reject(this.workerFailure);
        this.pending.clear();
      };
      this.worker.on("error", fail);
      this.worker.on("exit", (code) => {
        if (!this.closing || this.pending.size) fail(new Error(`storage: History worker exited (${code})`));
      });
      await this.request<void>({ type: "init" });
      this.reader = new DatabaseSync(this.database, { readOnly: true });
      this.sessions = new DatabaseSync(this.sessionDatabase);
      this.sessions.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    })();
    return this.starting;
  }
  request<T = HistoryMetadata>(command: HistoryCommand): Promise<T> {
    if (this.workerFailure) return Promise.reject(this.workerFailure);
    if (!this.worker || (this.closing && command.type !== "close"))
      return Promise.reject(new Error("storage: History worker is unavailable"));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.sequence;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker?.postMessage({ id, command });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  async open(
    path: string,
    onReplaced?: OnHistoryReplaced,
    header?: SessionHeader,
    parentId?: string,
    taskType?: string,
    fork?: ForkHistory,
    expectedId?: string,
    hiddenEndSeq?: number,
  ): Promise<WorkerHistoryIndex> {
    await this.start();
    const metadata = await this.request(
      header
        ? {
            type: "create",
            path: sessionLocator(this.sessionDatabase, header.id),
            header,
            parentId,
            taskType,
            fork,
          }
        : { type: "open", path, parentId, taskType, expectedId, hiddenEndSeq },
    );
    if (!this.reader || !this.sessions) throw new Error("storage: Missing history reader");
    return new WorkerHistoryIndex(metadata, this.reader, this.sessions, this, onReplaced);
  }
  searchProjection(path: string): HistoryIndex {
    if (!this.reader || !this.sessions) throw new Error("storage: Missing history reader");
    return new HistoryIndex(path, this.reader, undefined, true, this.sessions);
  }
  /** Synchronous host readers can also be the first caller after restart. Keep recovery on the writer. */
  openNativeSync(
    path: string,
    expectedId: string,
    hiddenEndSeq: number | undefined,
    onReplaced: OnHistoryReplaced,
  ) {
    if (this.workerFailure) throw this.workerFailure;
    if (!this.worker || !this.reader || !this.sessions || this.closing)
      throw new Error("storage: History worker is unavailable");
    const { port1, port2 } = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(4));
    try {
      this.worker.postMessage(
        { command: { type: "open", path, expectedId, hiddenEndSeq }, port: port2, signal },
        [port2],
      );
      if (Atomics.wait(signal, 0, 0, 30_000) === "timed-out")
        throw new Error("storage: History worker timed out");
      const reply = receiveMessageOnPort(port1)?.message;
      if (!reply?.result) throw new Error(reply?.error ?? "storage: Missing history worker reply");
      return new WorkerHistoryIndex(reply.result, this.reader, this.sessions, this, onReplaced);
    } finally {
      port1.close();
    }
  }
  async searchLongHistory(
    path: string,
    query: string,
    cancelled: () => boolean,
  ): Promise<TaskSearchSnippet[]> {
    const state = this.reader?.prepare("SELECT seq,generation FROM transcript_state WHERE path=?");
    const start = state?.get(path);
    if (!start) return [];
    const snippets: TaskSearchSnippet[] = [];
    const end = Number(start.seq);
    let after = 0;
    while (after < end && snippets.length < taskSearchSnippetLimit && !cancelled()) {
      const page = await this.request<{ snippets: TaskSearchSnippet[]; next?: number }>({
        type: "search",
        path,
        query,
        after,
        end,
      });
      snippets.push(...page.snippets);
      if (page.next === undefined) break;
      after = page.next;
    }
    // An append leaves the prefix intact. A rewind or replacement invalidates every page.
    if (cancelled() || state?.get(path)?.generation !== start.generation) return [];
    return snippets.slice(0, taskSearchSnippetLimit);
  }
  async forget(path: string): Promise<void> {
    await this.request<void>({ type: "forget", path });
  }
  async forgetTask(taskId: string): Promise<void> {
    await this.request<void>({ type: "forget-task", taskId });
  }
  close(): Promise<void> {
    this.closing ??= this.closeResources().finally(() => {
      this.closing = undefined;
    });
    return this.closing;
  }
  private async closeResources(): Promise<void> {
    if (!this.worker) return;
    try {
      await this.starting;
      // Commands already posted run before close, including writes whose acknowledgements are pending.
      const errors = await this.request<Error[]>({ type: "close" });
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "Failed to persist session history");
    } finally {
      this.reader?.close();
      this.sessions?.close();
      await this.worker.terminate();
      this.sessions = undefined;
      this.reader = undefined;
      this.worker = undefined;
    }
  }
}

export class WorkerHistoryIndex extends HistoryIndex {
  private readonly storage: HistoryStorage;
  constructor(
    metadata: HistoryMetadata,
    db: DatabaseSync,
    sessions: DatabaseSync,
    storage: HistoryStorage,
    onReplaced?: OnHistoryReplaced,
  ) {
    super(metadata.path, db, onReplaced, true, sessions);
    this.storage = storage;
    this.adoptMetadata(metadata);
  }
  override promptSnapshot(provider: string, model: string, system: PromptSystemMessage[]) {
    return this.storage.request<PromptSystemMessage[]>({
      type: "prompt-snapshot",
      path: this.path,
      provider,
      model,
      system,
    });
  }
  override beginCompaction(id: string, trigger: CompactTrigger, midTurn?: boolean) {
    return this.storage.request<void>({ type: "compact-start", path: this.path, id, trigger, midTurn });
  }
  override failCompaction(id: string, reason: string) {
    return this.storage.request<void>({ type: "compact-fail", path: this.path, id, reason });
  }
  override beginAssistantStep(message: AssistantMessage) {
    return this.storage.request<void>({ type: "assistant-start", path: this.path, message });
  }
  override startAssistantTool(call: ToolCall, index?: number) {
    return this.storage.request<void>({ type: "tool-start", path: this.path, call, index });
  }
  override settleAssistantTool(result: ToolResultMessage) {
    return this.storage.request<void>({ type: "tool-settle", path: this.path, result });
  }
  override append(): never {
    throw new Error("storage: History writes must be awaited");
  }
  override replace(): never {
    throw new Error("storage: History replacement must be awaited");
  }
  override async load(): Promise<void> {
    this.adoptMetadata(await this.storage.request({ type: "load", path: this.path }));
  }
  async flush(): Promise<void> {
    this.adoptMetadata(await this.storage.request({ type: "flush", path: this.path }));
  }
  async appendAsync(entry: SessionEntry): Promise<void> {
    this.adoptMetadata(await this.storage.request({ type: "append", path: this.path, entry }));
  }
  prepareForkAsync(snapshot: TranscriptSnapshot, taskType: DesktopForkType) {
    return this.storage.request<ReturnType<HistoryIndex["prepareFork"]>>({
      type: "prepare-fork",
      path: this.path,
      snapshot,
      taskType,
    });
  }
  async truncateRunAsync(
    snapshot: TranscriptSnapshot,
    startId: string,
    runId: string,
    generation: string = randomUUID(),
  ) {
    this.adoptMetadata(
      await this.storage.request({
        type: "truncate-run",
        path: this.path,
        snapshot,
        startId,
        runId,
        generation,
      }),
    );
  }
  async replaceAsync(
    header: SessionHeader,
    entries: Iterable<SessionEntry>,
    options?: { remapIds?: boolean },
  ): Promise<void> {
    const staged = await stageTranscript(entries);
    try {
      this.adoptMetadata(
        await this.storage.request({
          type: "replace",
          path: this.path,
          header,
          spool: staged.path,
          remapIds: options?.remapIds,
        }),
      );
      this.onReplaced?.(this.path, this.getHeader());
    } finally {
      await staged.close();
    }
  }
}
