import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@zpi-dev/ai";
import type {
  PromptSystemMessage,
  SessionEntry,
  SessionHeader,
  TranscriptSnapshot,
} from "@zpi-dev/coding-agent";
import {
  copyTranscriptPrefix,
  deleteHistorySession,
  openSessionDatabase,
  pinSideHistory,
  readForkCommand,
  recordForkCommand,
  SessionManager,
  SqliteTranscriptStore,
  type TranscriptCopySource,
  withTransaction,
} from "@zpi-dev/coding-agent";
import type { CompactTrigger } from "../../../coding-agent/src/core/compact-active.ts";
import { remapSessionEntries } from "../../../coding-agent/src/core/session-manager.ts";
import { buildTaskSearchSnippets } from "../shared/task-search.ts";
import {
  type DesktopForkType,
  decodeSearchText,
  HistoryIndex,
  recordSideChatBoundary,
} from "./history-index.ts";
import { readTranscriptEntries } from "./transcript-copy.ts";
import {
  deleteTranscriptIndex,
  ensureTranscriptSchema,
  pruneImportedTranscriptIndexes,
  transcriptPathKey,
  transcriptTables,
} from "./transcript-schema.ts";

export interface ForkHistory {
  source: TranscriptCopySource;
  parentId: string;
  commandId: string;
  userNote?: string;
}
export type HistoryCommand =
  | { type: "init" | "close" }
  | {
      type: "truncate-run";
      path: string;
      snapshot: TranscriptSnapshot;
      startId: string;
      runId: string;
      generation: string;
    }
  | { type: "prepare-fork"; path: string; snapshot: TranscriptSnapshot; taskType: DesktopForkType }
  | {
      type: "open" | "load" | "flush" | "forget";
      path: string;
      parentId?: string;
      taskType?: string;
      expectedId?: string;
      hiddenEndSeq?: number;
    }
  | { type: "search"; path: string; query: string; after: number; end: number }
  | { type: "forget-task"; taskId: string }
  | {
      type: "create";
      path: string;
      header: SessionHeader;
      parentId?: string;
      taskType?: string;
      fork?: ForkHistory;
    }
  | { type: "prompt-snapshot"; path: string; provider: string; model: string; system: PromptSystemMessage[] }
  | { type: "compact-start"; path: string; id: string; trigger: CompactTrigger; midTurn?: boolean }
  | { type: "compact-fail"; path: string; id: string; reason: string }
  | { type: "assistant-start"; path: string; message: AssistantMessage }
  | { type: "tool-start"; path: string; call: ToolCall; index?: number }
  | { type: "tool-settle"; path: string; result: ToolResultMessage }
  | { type: "append"; path: string; entry: SessionEntry }
  | { type: "replace"; path: string; header: SessionHeader; spool: string; remapIds?: boolean };

const db = new DatabaseSync(workerData.database);
const sessions = openSessionDatabase(workerData.sessionDatabase);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
ensureTranscriptSchema(db);
pruneImportedTranscriptIndexes(db, sessions);
const indexes = new Map<string, HistoryIndex>();
async function indexAt(path: string) {
  let index = indexes.get(path);
  if (!index) {
    index = new HistoryIndex(path, db, undefined, false, sessions);
    await index.load();
    indexes.set(path, index);
  }
  return index;
}
function deleteIndexes(paths: Iterable<string>): void {
  withTransaction(db, () => {
    for (const path of paths) deleteTranscriptIndex(db, path);
  });
}
async function execute(command: HistoryCommand): Promise<unknown> {
  switch (command.type) {
    case "init":
      return;
    case "search": {
      // Yield the writer between batches. Never keep a SQLite cursor or send full messages across requests.
      const { path, query, after, end } = command;
      let next: number | undefined;
      function* matches() {
        const rows = db.prepare(
          "SELECT seq,run_id,CAST(text AS BLOB) AS bytes FROM transcript_search WHERE path=? AND seq>? AND seq<=? ORDER BY seq",
        );
        let chars = 0;
        let count = 0;
        for (const row of rows.iterate(path, after, end)) {
          const { text } = decodeSearchText(row.bytes);
          if (text.toLocaleLowerCase().includes(query)) yield { runId: String(row.run_id), text };
          chars += text.length;
          if (chars >= 1024 * 1024 || ++count >= 512) {
            next = Number(row.seq);
            return;
          }
        }
      }
      const snippets = buildTaskSearchSnippets(matches(), query);
      return { snippets, next };
    }
    case "prepare-fork":
      return (await indexAt(command.path)).prepareFork(command.snapshot, command.taskType);
    case "create": {
      let index: HistoryIndex;
      if (command.fork) {
        const { fork } = command;
        const sideChat = command.taskType === "selection_side_chat";
        if (
          command.parentId !== fork.parentId ||
          (!sideChat && command.taskType !== "fork") ||
          sideChat !== Boolean(fork.source.checkpoints)
        )
          throw new Error("storage: Invalid fork source");
        withTransaction(sessions, () => {
          const previous = readForkCommand(sessions, fork.parentId, fork.commandId);
          if (previous && previous !== command.header.id)
            throw new Error("Fork retry has a different child identity");
          if (!previous) {
            const child = SqliteTranscriptStore.create(
              sessions,
              command.header,
              workerData.sessionDatabase,
              command.parentId,
              command.taskType,
            );
            const { lastId, targetEntry } = sideChat
              ? pinSideHistory(child, fork.parentId, fork.source)
              : copyTranscriptPrefix(child, fork.parentId, fork.source, "fork");
            if (fork.userNote) {
              const now = Date.now();
              const noteId = randomUUID();
              child.append({
                type: "message",
                id: noteId,
                parentId: lastId,
                timestamp: new Date(now).toISOString(),
                message: { role: "user", timestamp: now, content: fork.userNote },
              });
              if (sideChat) {
                sessions
                  .prepare(`update message set data=json_set(data,'$.visibility','model-only','$.semantics.origin','agent_runtime',
                  '$.semantics.kind','system_reminder','$.semantics.uiVisibility','hidden','$.semantics.transcriptVisibility','hidden')
                  where session_id=? and id=(select data->>'$.messageId' from session_entry where id=?)`)
                  .run(child.sessionId, JSON.stringify([child.sessionId, noteId]));
              }
            }
            if (sideChat) recordSideChatBoundary(sessions, child.sessionId, child.snapshot().endSeq);
            recordForkCommand(
              sessions,
              fork.parentId,
              command.header.id,
              targetEntry,
              fork.commandId,
              sideChat ? "createSelectionSideSession" : "forkAssistant",
            );
          }
        });
        index = new HistoryIndex(command.path, db, undefined, false, sessions);
        await index.load();
      } else
        index = HistoryIndex.create(
          command.path,
          db,
          command.header,
          undefined,
          sessions,
          command.parentId,
          command.taskType,
        );
      indexes.set(index.path, index);
      return index.publishedMetadata();
    }
    case "open":
    case "load": {
      const existing = indexes.get(command.path);
      if (command.type === "open" && existing && existing.getHeader().id === command.expectedId)
        return existing.publishedMetadata();
      const index = new HistoryIndex(command.path, db, undefined, false, sessions);
      await index.load(command.parentId, command.taskType, command.expectedId, true, command.hiddenEndSeq);
      // Recovery also persists its interrupted tool facts on this thread, before readers open.
      SessionManager.fromStore(index);
      indexes.set(index.path, index);
      return index.publishedMetadata();
    }
    case "prompt-snapshot":
      return (await indexAt(command.path)).promptSnapshot(command.provider, command.model, command.system);
    case "compact-start":
      return (await indexAt(command.path)).beginCompaction(command.id, command.trigger, command.midTurn);
    case "compact-fail":
      return (await indexAt(command.path)).failCompaction(command.id, command.reason);
    case "assistant-start":
      return (await indexAt(command.path)).beginAssistantStep(command.message);
    case "tool-start":
      return (await indexAt(command.path)).startAssistantTool(command.call, command.index);
    case "tool-settle":
      return (await indexAt(command.path)).settleAssistantTool(command.result);
    case "append": {
      const index = await indexAt(command.path);
      index.append(command.entry);
      return index.publishedMetadata();
    }
    case "flush":
      return (await indexAt(command.path)).publishedMetadata();
    case "forget":
      deleteIndexes([transcriptPathKey(db, command.path)]);
      indexes.delete(command.path);
      return;
    case "forget-task": {
      const paths = new Set<string>();
      for (const row of db
        .prepare("SELECT path FROM transcript_state WHERE json_extract(header,'$.id')=?")
        .all(command.taskId))
        paths.add(String(row.path));
      for (const index of indexes.values()) {
        if (index.getHeader().id !== command.taskId) continue;
        paths.add(index.key);
      }
      // Legacy JSONL offset caches can outlive their metadata row after an interrupted cleanup.
      for (const table of transcriptTables) {
        for (const row of db
          .prepare(`SELECT DISTINCT path FROM transcript_${table} WHERE path LIKE ? OR path LIKE ?`)
          .iterate(`%${command.taskId}.jsonl`, `%${command.taskId}.generation-%.jsonl`)) {
          const oldPath = String(row.path),
            name = basename(oldPath);
          if (
            name === command.taskId + ".jsonl" ||
            (name.startsWith(command.taskId + ".generation-") &&
              /^[0-9a-f-]{36}\.jsonl$/.test(name.slice(command.taskId.length + 12)))
          )
            paths.add(oldPath);
        }
      }
      deleteHistorySession(sessions, command.taskId, workerData.sessionDatabase);
      deleteIndexes(paths);
      for (const [path, index] of indexes) if (index.getHeader().id === command.taskId) indexes.delete(path);
      return;
    }
    case "truncate-run": {
      const index = await indexAt(command.path);
      index.truncateRun(command.snapshot, command.startId, command.runId, command.generation);
      return index.publishedMetadata();
    }
    case "replace": {
      const index = await indexAt(command.path);
      const entries = readTranscriptEntries(command.spool);
      index.replace(command.header, command.remapIds ? remapSessionEntries(entries) : entries);
      return index.publishedMetadata();
    }
    case "close":
      sessions.close();
      db.close();
      return [...indexes.values()].flatMap((index) => index.writeError ?? []);
  }
}
// A single writer serializes operations without ever blocking Electron on a SQLite writer lock.
let queue = Promise.resolve();
parentPort?.on(
  "message",
  ({
    id,
    command,
    port,
    signal,
  }: {
    id: number;
    command: HistoryCommand;
    port?: MessagePort;
    signal?: Int32Array;
  }) => {
    queue = queue.then(async () => {
      const reply = port ?? parentPort;
      try {
        reply?.postMessage({ id, result: await execute(command) });
      } catch (error) {
        reply?.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
      } finally {
        if (signal) {
          Atomics.store(signal, 0, 1);
          Atomics.notify(signal, 0);
          port?.close();
        }
      }
      if (command.type === "close") parentPort?.close();
    });
  },
);
