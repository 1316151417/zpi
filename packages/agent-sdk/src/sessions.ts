import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { assertSupportedOptions } from "@zpi-dev/ai";
import {
  applyFileRewind,
  copyTranscriptPrefix,
  decodeSessionTranscript,
  type FileChange,
  importLegacyTranscript,
  openSessionDatabase,
  planFileRewind,
  type SessionEntry,
  SessionManager,
  SqliteTranscriptStore,
  sdkChildSessionId,
  sessionDatabase,
  sessionDatabasePath,
  sessionLocator,
  withTransaction,
} from "@zpi-dev/coding-agent";
import { assistantMessage, messageText, messageUuids, stableUuid, userMessage } from "./messages.ts";
import {
  mirrorEntries,
  orderedStoreWrite,
  projectKey,
  type SessionKey,
  type SessionStore,
  type SessionStoreEntry,
  storeCall,
  transcriptEntries,
  validateId,
  validateKey,
  validateStore,
} from "./session-store.ts";
import type { Options, RewindFilesResult } from "./types.ts";
import { zpiOptionKeys } from "./validation.ts";

export interface SDKSessionInfo {
  sessionId: string;
  summary: string;
  lastModified: number;
  fileSize?: number;
  customTitle?: string;
  firstPrompt?: string;
  cwd?: string;
  tag?: string;
}
export interface SessionMutationOptions {
  dir?: string;
  sessionStore?: SessionStore;
  loadTimeoutMs?: number;
  zpi?: { agentDir?: string; projectKey?: string };
}
export interface ListSessionsOptions extends SessionMutationOptions {
  limit?: number;
  offset?: number;
  includeWorktrees?: boolean;
}
export interface GetSessionMessagesOptions extends SessionMutationOptions {
  limit?: number;
  offset?: number;
  includeSystemMessages?: boolean;
}
export type GetSubagentMessagesOptions = Omit<GetSessionMessagesOptions, "includeSystemMessages">;
export type ListSubagentsOptions = SessionMutationOptions;
export type GetSessionInfoOptions = ListSessionsOptions;
export interface ForkSessionOptions extends SessionMutationOptions {
  upToMessageId?: string;
  title?: string;
}
export interface SessionMessage {
  /** ZPI diagnostic from a failed or aborted historical assistant response. */
  error?: string;
  type: "user" | "assistant" | "system";
  uuid: string;
  session_id: string;
  message: unknown;
  parent_tool_use_id: string | null;
  parent_agent_id: string | null;
}
export interface ChildRecord {
  parentSessionId: string;
  agentId: string;
  parentToolUseId: string;
  parentAgentId?: string;
}
export type ChildSession = ChildRecord & { databasePath?: string };
export const agentDirectory = (options?: { agentDir?: string }) =>
  resolve(options?.agentDir ?? join(homedir(), ".zpi", "sdk"));
const legacyDir = (options?: { agentDir?: string }) => join(agentDirectory(options), "sessions");
const databasePath = (options?: { agentDir?: string }) => sessionDatabasePath(legacyDir(options));
export function sessionPath(id: string, options?: { agentDir?: string }, agentId?: string) {
  validateId(id);
  if (agentId !== undefined) validateId(agentId, "agent ID");
  return sessionLocator(databasePath(options), agentId === undefined ? id : sdkChildSessionId(id, agentId));
}
function localStore(id: string, options?: { agentDir?: string }, agentId?: string) {
  const dbPath = databasePath(options),
    db = sessionDatabase(dbPath);
  const key = agentId === undefined ? id : sdkChildSessionId(id, agentId);
  const path =
    agentId === undefined
      ? join(legacyDir(options), `${id}.jsonl`)
      : join(legacyDir(options), id, "subagents", `agent-${agentId}.jsonl`);
  const present = db.prepare("select time_deleted from session where id=?").get(key);
  if (present) return present.time_deleted === null ? new SqliteTranscriptStore(db, key, dbPath) : undefined;
  if (!existsSync(path)) return undefined;
  const store = importLegacyTranscript(
    db,
    dbPath,
    path,
    agentId === undefined
      ? { expectedId: id }
      : { parentId: id, taskType: "subagent_child", sdkAgentId: agentId },
  );
  if (agentId === undefined && store.sessionId !== id)
    throw new Error("Session ID does not match transcript");
  return db.prepare("select 1 from session where id=? and time_deleted is null").get(store.sessionId)
    ? store
    : undefined;
}
function validateOptions(options: ListSessionsOptions & { includeSystemMessages?: boolean }): void {
  assertSupportedOptions(
    options,
    [
      "dir",
      "sessionStore",
      "loadTimeoutMs",
      "zpi",
      "limit",
      "offset",
      "includeWorktrees",
      "includeSystemMessages",
      "upToMessageId",
      "title",
    ],
    "session options",
  );
  if (options.zpi) assertSupportedOptions(options.zpi, zpiOptionKeys, "session zpi options");
  for (const name of ["limit", "offset"] as const)
    if (options[name] !== undefined && (!Number.isSafeInteger(options[name]) || Number(options[name]) < 0))
      throw new Error(`Invalid session ${name}`);
  if (options.includeWorktrees !== undefined && options.includeWorktrees !== false)
    throw new Error("includeWorktrees is not supported");
  if (options.dir !== undefined && (typeof options.dir !== "string" || !options.dir.trim()))
    throw new Error("Invalid session dir");
  if (
    options.loadTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.loadTimeoutMs) || options.loadTimeoutMs <= 0)
  )
    throw new Error("Invalid loadTimeoutMs");
  if (options.sessionStore) validateStore(options.sessionStore);
}
function storeKey(id: string, options: SessionMutationOptions, agentId?: string): SessionKey {
  const key: SessionKey = {
    projectKey: options.zpi?.projectKey ?? projectKey(options.dir ?? process.cwd()),
    sessionId: id,
    ...(agentId === undefined ? {} : { subpath: `subagents/agent-${agentId}` }),
  };
  validateKey(key);
  return key;
}
const storeIds = new WeakMap<SessionStore, number>();
let storeCounter = 0;
const active = new Set<string>();
function identity(id: string, options: SessionMutationOptions): string {
  if (!options.sessionStore) return sessionPath(id, options.zpi);
  let storeId = storeIds.get(options.sessionStore);
  if (!storeId) {
    storeId = ++storeCounter;
    storeIds.set(options.sessionStore, storeId);
  }
  return `${storeId}:${JSON.stringify(storeKey(id, options))}`;
}
function reserve(id: string, options: SessionMutationOptions): () => void {
  const keys = [...new Set([identity(id, options), sessionPath(id, options.zpi)])];
  if (keys.some((key) => active.has(key))) throw new Error("Session is active or being mutated");
  for (const key of keys) active.add(key);
  return () => {
    for (const key of keys) active.delete(key);
  };
}
async function exclusive<T>(id: string, options: SessionMutationOptions, run: () => Promise<T>): Promise<T> {
  validateOptions(options);
  const release = reserve(id, options);
  try {
    return await run();
  } finally {
    release();
  }
}
function validateTranscript(records: SessionStoreEntry[], id: string) {
  const parsed = decodeSessionTranscript(
    records.map((record) => {
      if (record.uuid !== record.id) return record;
      const { uuid: _uuid, ...native } = record;
      return native;
    }),
  );
  if (parsed.header.id !== id) throw new Error("Invalid sessionStore transcript header");
  return parsed;
}
function writeTranscript(
  db: DatabaseSync,
  dbPath: string,
  { header, entries }: ReturnType<typeof validateTranscript>,
  parentId?: string,
  taskType?: string,
  agentId?: string,
) {
  return withTransaction(db, () => {
    const store = SqliteTranscriptStore.create(db, header, dbPath, parentId, taskType, agentId);
    for (const entry of entries) store.append(entry);
    return store;
  });
}
async function loadStoredTranscript(
  store: SessionStore,
  key: SessionKey,
  timeoutMs?: number,
  signal?: AbortSignal,
) {
  const entries = await storeCall("sessionStore.load", () => store.load({ ...key }), timeoutMs, signal);
  if (entries === null || (Array.isArray(entries) && !entries.length)) return undefined;
  if (!Array.isArray(entries)) throw new Error("Invalid sessionStore.load result");
  const headerId = key.subpath === undefined ? key.sessionId : entries[0]?.id;
  if (typeof headerId !== "string") throw new Error("Invalid subagent header");
  return validateTranscript(entries, headerId);
}
async function load(
  id: string,
  options: SessionMutationOptions,
  agentId?: string,
): Promise<SessionManager | undefined> {
  validateId(id);
  if (agentId !== undefined) validateId(agentId, "agent ID");
  validateOptions(options);
  let manager: SessionManager;
  const store = options.sessionStore;
  if (store) {
    const transcript = await loadStoredTranscript(
      store,
      storeKey(id, options, agentId),
      options.loadTimeoutMs,
    );
    if (!transcript) return undefined;
    const { header, entries } = transcript;
    manager = SessionManager.inMemory(header.cwd, { id: header.id }, entries);
  } else {
    try {
      const local = localStore(id, options.zpi, agentId);
      if (!local) return undefined;
      manager = SessionManager.fromStore(local, undefined, false);
    } catch (error) {
      throw new Error(`Corrupt session: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }
  if (options.dir && resolve(manager.getCwd()) !== resolve(options.dir)) return undefined;
  return manager;
}
function info(manager: SessionManager, mtime: number): SDKSessionInfo {
  const entries = manager.getEntries(),
    first = entries.find((e) => e.type === "message" && e.message.role === "user"),
    title = entries.findLast((e) => e.type === "session_info"),
    tag = entries.findLast((e) => e.type === "custom" && e.customType === "sdk.tag");
  const firstPrompt = first?.type === "message" ? messageText(first.message) : undefined;
  return {
    sessionId: manager.getSessionId(),
    summary: title?.type === "session_info" ? title.name : (firstPrompt?.slice(0, 120) ?? ""),
    customTitle: title?.type === "session_info" ? title.name : undefined,
    firstPrompt,
    lastModified: mtime,
    cwd: manager.getCwd(),
    ...(tag?.type === "custom" && typeof tag.data === "string" ? { tag: tag.data } : {}),
  };
}
function localInfo(id: string, options: SessionMutationOptions, mtime?: number): SDKSessionInfo | undefined {
  let store: SqliteTranscriptStore | undefined;
  let cwd: string;
  try {
    store = localStore(id, options.zpi);
    if (!store) return undefined;
    cwd = store.getHeader().cwd;
  } catch (error) {
    throw new Error(`Corrupt session: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (options.dir && resolve(cwd) !== resolve(options.dir)) return undefined;
  const { db, sessionId } = store;
  const first = db
    .prepare(
      "select json_extract(data,'$.id') as id from session_entry where session_id=? and type='zpi/transcript/message' and json_extract(data,'$.role')='user' order by rowid limit 1",
    )
    .get(sessionId);
  const title = db
    .prepare("select title as name,title_source as source,time_updated from session where id=?")
    .get(sessionId);
  const tag = db
    .prepare(
      "select json_extract(data,'$.data') as tag from session_entry where session_id=? and type='zpi/transcript/custom' and json_extract(data,'$.customType')='sdk.tag' order by rowid desc limit 1",
    )
    .get(sessionId);
  const entry = first ? store.readEntryById(String(first.id), store.snapshot())?.entry : undefined;
  const firstPrompt = entry?.type === "message" ? messageText(entry.message) : undefined;
  const displayTitle =
    title?.source === "custom" || title?.source === "generated" ? String(title.name) : undefined;
  const customTitle = title?.source === "custom" ? displayTitle : undefined;
  return {
    sessionId,
    summary: displayTitle ?? firstPrompt?.slice(0, 120) ?? "",
    customTitle,
    firstPrompt,
    cwd,
    lastModified: mtime ?? Number(title?.time_updated),
    ...(typeof tag?.tag === "string" ? { tag: tag.tag } : {}),
  };
}
function localSessionCandidates(options: SessionMutationOptions) {
  const db = sessionDatabase(databasePath(options.zpi));
  const root = legacyDir(options.zpi);
  const candidates = new Map<string, number>();
  const archives = new Set(
    existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
          .map((f) => f.name.slice(0, -6))
      : [],
  );
  for (const row of db
    .prepare("select id,time_updated,time_deleted,directory,task_type from session")
    .iterate()) {
    const id = String(row.id);
    archives.delete(id);
    if (
      row.task_type !== "subagent_child" &&
      row.time_deleted === null &&
      (!options.dir || resolve(options.dir) === row.directory)
    )
      candidates.set(id, Number(row.time_updated));
  }
  // Only unimported archives still use filesystem modification times.
  for (const id of archives) candidates.set(id, statSync(join(root, `${id}.jsonl`)).mtimeMs);
  return Array.from(candidates).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
export async function listSessions(options: ListSessionsOptions = {}): Promise<SDKSessionInfo[]> {
  validateOptions(options);
  if (options.limit === 0) return [];
  const rows: SDKSessionInfo[] = [];
  if (options.sessionStore) {
    const store = options.sessionStore,
      project = storeKey("listing", options).projectKey;
    const listSummaries = store.listSessionSummaries?.bind(store);
    if (listSummaries) {
      const summaries = await storeCall(
        "sessionStore.listSessionSummaries",
        () => listSummaries(project),
        options.loadTimeoutMs,
      );
      for (const row of summaries) {
        validateId(row.sessionId);
        if (!Number.isSafeInteger(row.mtime) || row.mtime < 0 || !row.data || typeof row.data !== "object")
          throw new Error("Invalid session summary");
        const d = row.data;
        if (options.dir && d.cwd !== resolve(options.dir)) continue;
        rows.push({
          sessionId: row.sessionId,
          lastModified: row.mtime,
          summary:
            typeof d.customTitle === "string"
              ? d.customTitle
              : typeof d.firstPrompt === "string"
                ? d.firstPrompt.slice(0, 120)
                : "",
          ...(typeof d.customTitle === "string" ? { customTitle: d.customTitle } : {}),
          ...(typeof d.firstPrompt === "string" ? { firstPrompt: d.firstPrompt } : {}),
          ...(typeof d.cwd === "string" ? { cwd: d.cwd } : {}),
          ...(typeof d.tag === "string" ? { tag: d.tag } : {}),
        });
      }
    } else {
      const listStored = store.listSessions?.bind(store);
      if (!listStored) throw new Error("sessionStore.listSessions is not supported");
      const list = await storeCall(
        "sessionStore.listSessions",
        () => listStored(project),
        options.loadTimeoutMs,
      );
      for (const row of list) {
        validateId(row.sessionId);
        if (!Number.isSafeInteger(row.mtime) || row.mtime < 0) throw new Error("Invalid session mtime");
      }
      const sorted = list.toSorted((a, b) => b.mtime - a.mtime || a.sessionId.localeCompare(b.sessionId));
      const batchSize = options.limit === undefined ? 8 : 1;
      for (let start = 0; start < sorted.length; start += batchSize) {
        const batch = await Promise.all(
          sorted.slice(start, start + batchSize).map(async (row) => {
            const manager = await load(row.sessionId, options);
            return manager ? info(manager, row.mtime) : undefined;
          }),
        );
        rows.push(...batch.filter((row) => row !== undefined));
        if (options.limit !== undefined && rows.length >= (options.offset ?? 0) + options.limit) break;
      }
    }
  } else {
    for (const [id, mtime] of localSessionCandidates(options)) {
      const session = localInfo(id, options, Math.trunc(mtime));
      if (session) rows.push(session);
      if (options.limit !== undefined && rows.length >= (options.offset ?? 0) + options.limit) break;
    }
  }
  rows.sort((a, b) => b.lastModified - a.lastModified || a.sessionId.localeCompare(b.sessionId));
  return rows.slice(
    options.offset ?? 0,
    options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit,
  );
}
export async function getSessionInfo(
  id: string,
  options: GetSessionInfoOptions = {},
): Promise<SDKSessionInfo | undefined> {
  if (!options.sessionStore) {
    validateId(id);
    validateOptions(options);
    return localInfo(id, options);
  }
  const manager = await load(id, options);
  if (!manager) return undefined;
  // The store may omit a listing capability; transcript ISO timestamps are not storage mtimes.
  const listSummaries = options.sessionStore.listSessionSummaries?.bind(options.sessionStore);
  const listStored = options.sessionStore.listSessions?.bind(options.sessionStore);
  const project = storeKey(id, options).projectKey;
  const rows = listSummaries
    ? await storeCall(
        "sessionStore.listSessionSummaries",
        () => listSummaries(project),
        options.loadTimeoutMs,
      )
    : listStored
      ? await storeCall("sessionStore.listSessions", () => listStored(project), options.loadTimeoutMs)
      : [];
  return info(manager, rows.find((r) => r.sessionId === id)?.mtime ?? 0);
}
function messages(
  entries: SessionEntry[],
  sessionId: string,
  options: GetSessionMessagesOptions,
): SessionMessage[] {
  const ids = messageUuids(entries);
  const parent = entries.find((e) => e.type === "custom" && e.customType === "sdk.parent");
  const data =
    parent?.type === "custom"
      ? (parent.data as { parentToolUseId?: string; parentAgentId?: string })
      : undefined;
  return entries
    .filter(
      (e): e is Extract<SessionEntry, { type: "message" }> =>
        e.type === "message" && (e.message.role !== "system" || options.includeSystemMessages === true),
    )
    .slice(
      options.offset ?? 0,
      options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit,
    )
    .map((e) => {
      const uuid = ids.get(e.id) as string;
      const value =
        e.message.role === "system"
          ? { type: "system" as const, message: e.message }
          : e.message.role === "assistant"
            ? assistantMessage(e.message, sessionId, uuid)
            : userMessage(e.message, sessionId, uuid);
      return {
        type: value.type,
        uuid,
        session_id: sessionId,
        message: value.message,
        parent_tool_use_id: data?.parentToolUseId ?? null,
        parent_agent_id: data?.parentAgentId ?? null,
        ...(e.message.role === "assistant" && e.message.errorMessage
          ? { error: e.message.errorMessage }
          : {}),
      };
    });
}
export async function getSessionMessages(
  id: string,
  options: GetSessionMessagesOptions = {},
): Promise<SessionMessage[]> {
  return messagePage(id, options);
}
// Legacy sdk.user records associate client UUIDs by text, even across page boundaries.
function hasLegacyMessageUuids({ db, sessionId }: SqliteTranscriptStore): boolean {
  return Boolean(
    db
      .prepare(
        "select 1 from session_entry where session_id=? and type='zpi/transcript/custom' and data->>'$.customType'='sdk.user' limit 1",
      )
      .get(sessionId),
  );
}
async function messagePage(
  id: string,
  options: GetSessionMessagesOptions,
  agentId?: string,
): Promise<SessionMessage[]> {
  validateId(id);
  if (agentId !== undefined) validateId(agentId, "agent ID");
  validateOptions(options);
  if (options.sessionStore) {
    const manager = await load(id, options, agentId);
    return manager ? messages(manager.getEntries(), id, options) : [];
  }
  const store = localStore(id, options.zpi, agentId);
  if (!store || (options.dir && resolve(store.getHeader().cwd) !== resolve(options.dir))) return [];
  const { db, sessionId } = store;
  if (hasLegacyMessageUuids(store))
    return messages(SessionManager.fromStore(store, undefined, false).getEntries(), id, options);
  const snapshot = store.snapshot();
  const entries: SessionEntry[] = [];
  const parent = db
    .prepare(
      "select json_extract(data,'$.id') as id from session_entry where session_id=? and type='zpi/transcript/custom' and json_extract(data,'$.customType')='sdk.parent' order by rowid limit 1",
    )
    .get(sessionId);
  const appendRow = (entryId: unknown) => {
    const record = store.readEntryById(String(entryId), snapshot);
    if (!record) throw new Error("Missing indexed transcript entry");
    entries.push(record.entry);
  };
  if (parent) appendRow(parent.id);
  const rows = `select data->>'$.id' id,data->>'$.seq' seq from session_entry
    where session_id=? and type='zpi/transcript/message' and data->>'$.seq'<=?
    and (? or data->>'$.role'<>'system')`;
  const includeSystem = Number(options.includeSystemMessages === true);
  const local = [sessionId, snapshot.endSeq, includeSystem];
  const page = [options.limit ?? -1, options.offset ?? 0];
  // Preserve SDK pagination across the shared prefix and the child's own suffix.
  // Holding the reference cursor keeps its owner visible during a concurrent parent rewind.
  for (const pin of db
    .prepare("select data->>'$.source' source,data->>'$.endSeq' endSeq from session_entry where id=?")
    .iterate(`${sessionId}:pinned-history`)) {
    const query = db.prepare(`${rows} union all ${rows} order by seq limit ? offset ?`);
    for (const row of query.iterate(
      pin.source,
      Math.min(Number(pin.endSeq), snapshot.endSeq),
      includeSystem,
      ...local,
      ...page,
    ))
      appendRow(row.id);
    return messages(entries, id, { includeSystemMessages: options.includeSystemMessages });
  }
  for (const row of db.prepare(`${rows} order by rowid limit ? offset ?`).iterate(...local, ...page))
    appendRow(row.id);
  return messages(entries, id, { includeSystemMessages: options.includeSystemMessages });
}
function isDesktopSession(manager: SessionManager): boolean {
  // Desktop writes its v2 header at creation, including for drafts with no run yet.
  if (manager.getHeader().version === 2) return true;
  for (const entry of manager.iterateEntries(["custom"]))
    if (entry.type === "custom" && (entry.customType === "zpi.run" || entry.customType === "zpi.agent_call"))
      return true;
  return false;
}
function assertSdkMutation(manager: SessionManager): void {
  if (isDesktopSession(manager)) throw new Error("Desktop sessions require their owning host service");
}
async function openWritableSdkSession(id: string, options: SessionMutationOptions, cwdOverride?: string) {
  const manager = await load(id, options);
  if (!manager) return undefined;
  // Opening for recovery may append interrupted assistant steps. Check ownership first.
  assertSdkMutation(manager);
  const path = manager.getSessionFile();
  return path ? SessionManager.open(path, undefined, cwdOverride) : manager;
}
async function mutation(
  id: string,
  options: SessionMutationOptions,
  change: (manager: SessionManager) => Promise<void>,
): Promise<void> {
  await exclusive(id, options, async () => {
    const manager = await openWritableSdkSession(id, options);
    if (!manager) throw new Error("Session not found or does not belong to dir");
    const store = options.sessionStore;
    const before = store ? manager.getEntries().length : 0;
    await change(manager);
    await manager.flushAsync();
    if (store)
      await orderedStoreWrite(store, storeKey(id, options), () =>
        storeCall(
          "sessionStore.append",
          () => store.append(storeKey(id, options), mirrorEntries(manager.getEntries().slice(before))),
          options.loadTimeoutMs,
        ),
      );
  });
}
export async function renameSession(
  id: string,
  title: string,
  options: SessionMutationOptions = {},
): Promise<void> {
  if (typeof title !== "string" || !title.trim()) throw new Error("Session title cannot be empty");
  await mutation(id, options, async (manager) => {
    manager.appendSessionInfo(title);
  });
}
export async function tagSession(
  id: string,
  tag: string | null,
  options: SessionMutationOptions = {},
): Promise<void> {
  if (tag !== null && typeof tag !== "string") throw new Error("Invalid session tag");
  await mutation(id, options, async (manager) => {
    await manager.appendCustomEntryAsync("sdk.tag", tag ?? "");
  });
}
export async function listSubagents(id: string, options: ListSubagentsOptions = {}): Promise<string[]> {
  if (!(await load(id, options))) return [];
  return subagentIds(id, options);
}
async function subagentIds(id: string, options: ListSubagentsOptions): Promise<string[]> {
  if (!options.sessionStore) return localSubagentIds(id, options.zpi);
  const listKeys = options.sessionStore.listSubkeys?.bind(options.sessionStore);
  if (!listKeys) throw new Error("sessionStore.listSubkeys is not supported");
  const key = storeKey(id, options);
  const paths = await storeCall("sessionStore.listSubkeys", () => listKeys(key), options.loadTimeoutMs);
  for (const subpath of paths) validateKey({ ...key, subpath });
  return [...new Set(paths.map((p) => p.slice("subagents/agent-".length)))].sort();
}
function localSubagentIds(id: string, zpi: SessionMutationOptions["zpi"]): string[] {
  const db = sessionDatabase(databasePath(zpi));
  const dir = join(legacyDir(zpi), id, "subagents");
  if (existsSync(dir))
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const match = /^agent-([a-zA-Z0-9_-]+)\.jsonl$/.exec(file.name);
      if (file.isFile() && match) localStore(id, zpi, match[1]);
    }
  return db
    .prepare(`select coalesce(json_extract(h.data,'$.sdkAgentId'),json_extract(h.data,'$.id')) as agent
    from session s join session_entry h on h.id=s.id||':zpi-header' and h.session_id=s.id
    where s.parent_id=? and s.task_type='subagent_child' and s.time_deleted is null and json_type(h.data,'$.id')='text'
    order by agent`)
    .all(id)
    .map((row) => String(row.agent));
}
export async function getSubagentMessages(
  id: string,
  agentId: string,
  options: GetSubagentMessagesOptions = {},
): Promise<SessionMessage[]> {
  return messagePage(id, options, agentId);
}
export async function deleteSession(id: string, options: SessionMutationOptions = {}): Promise<void> {
  await exclusive(id, options, async () => {
    const manager = await load(id, options);
    if (!manager) return;
    assertSdkMutation(manager);
    if (options.sessionStore) {
      const store = options.sessionStore;
      const remove = store.delete?.bind(store);
      if (!remove) throw new Error("sessionStore.delete is not supported");
      if (!store.listSubkeys)
        throw new Error("sessionStore.listSubkeys is required to delete a session tree");
      for (const agent of await subagentIds(id, options))
        await orderedStoreWrite(store, storeKey(id, options, agent), () =>
          storeCall("sessionStore.delete", () => remove(storeKey(id, options, agent)), options.loadTimeoutMs),
        );
      await orderedStoreWrite(store, storeKey(id, options), () =>
        storeCall("sessionStore.delete", () => remove(storeKey(id, options)), options.loadTimeoutMs),
      );
    } else {
      await subagentIds(id, options);
      const db = sessionDatabase(databasePath(options.zpi));
      db.prepare(
        "update session set time_deleted=? where id=? or (parent_id=? and task_type='subagent_child')",
      ).run(Date.now(), id, id);
    }
  });
}
function forkEntries(entries: SessionEntry[]): { entries: SessionEntry[]; calls: Map<string, string> } {
  const calls = new Map<string, string>();
  for (const entry of entries)
    if (entry.type === "message" && entry.message.role === "assistant")
      for (const block of entry.message.content)
        if (block.type === "toolCall") calls.set(block.id, randomUUID());
  const remapped = entries
    .filter(
      (e) =>
        !(e.type === "custom" && ["sdk.user", "sdk.result", "zpi.streaming_tools"].includes(e.customType)),
    )
    .map((e) => {
      const entry = structuredClone(e);
      if (entry.type === "message" && entry.message.role === "assistant")
        for (const block of entry.message.content)
          if (block.type === "toolCall") block.id = calls.get(block.id) ?? block.id;
      // The fork owns fresh identities; the source client's input association must not carry over.
      if (entry.type === "message" && entry.message.role === "user") delete entry.message.inputId;
      if (entry.type === "message" && entry.message.role === "toolResult") {
        entry.message.toolCallId = calls.get(entry.message.toolCallId) ?? entry.message.toolCallId;
        if (entry.message.details && typeof entry.message.details === "object") {
          const { fileChange: _, ...details } = entry.message.details as import("@zpi-dev/ai").JsonObject;
          entry.message.details = details;
        }
      }
      if (entry.type === "microcompact") {
        entry.data.clearedToolCallIds = entry.data.clearedToolCallIds.map((id) => calls.get(id) ?? id);
        entry.data.keptToolCallIds = entry.data.keptToolCallIds.map((id) => calls.get(id) ?? id);
      }
      if (entry.type === "custom" && entry.customType === "sdk.child_usage") {
        const data = entry.data as unknown as { agentId: string };
        if (data && calls.has(data.agentId))
          entry.data = {
            ...(entry.data as import("@zpi-dev/ai").JsonObject),
            agentId: calls.get(data.agentId) ?? data.agentId,
          };
      }
      return entry;
    });
  return { entries: remapped, calls };
}
function forkEndSequence(source: SqliteTranscriptStore, upTo: string) {
  const { db, sessionId } = source;
  if (hasLegacyMessageUuids(source)) {
    const entries = SessionManager.fromStore(source, undefined, false).getEntries();
    const ids = messageUuids(entries);
    const index = entries.findIndex((e) => ids.get(e.id) === upTo);
    if (index >= 0) return index + 1;
  } else {
    for (const row of db
      .prepare(`select e.data->>'$.seq' as seq,e.data->>'$.id' as id,
      case when e.data->>'$.role'='user' then m.data->>'$.zpi.inputId' end as input
      from session_entry e left join message m on m.id=e.data->>'$.messageId' and m.session_id=e.session_id
      where e.session_id=? and e.type='zpi/transcript/message' order by e.rowid`)
      .iterate(sessionId))
      if ((row.input ?? stableUuid(String(row.id))) === upTo) return Number(row.seq);
  }
  throw new Error("Message not found");
}

function forkLocalSession(id: string, options: ForkSessionOptions) {
  const dbPath = databasePath(options.zpi);
  const db = sessionDatabase(dbPath);
  const targetId = randomUUID();
  return withTransaction(db, () => {
    const source = localStore(id, options.zpi);
    if (!source) throw new Error("Session not found or does not belong to dir");
    const manager = SessionManager.fromStore(source, undefined, false);
    const cwd = manager.getCwd();
    if (options.dir && resolve(options.dir) !== resolve(cwd))
      throw new Error("Session not found or does not belong to dir");
    assertSdkMutation(manager);
    const agents = localSubagentIds(id, options.zpi);
    const snapshot = source.snapshot();
    if (options.upToMessageId) snapshot.endSeq = forkEndSequence(source, options.upToMessageId);
    const header = (cwd: string, sessionId: string) =>
      SessionManager.inMemory(cwd, { id: sessionId }).getHeader();
    try {
      const target = SqliteTranscriptStore.create(db, header(cwd, targetId), dbPath, id, "fork");
      const copied = copyTranscriptPrefix(target, id, { snapshot, artifacts: {} }, "sdk");
      const title =
        options.title ?? String(db.prepare("select title from session where id=?").get(targetId)!.title);
      target.append({
        type: "session_info",
        id: randomUUID(),
        parentId: copied.lastId,
        timestamp: new Date().toISOString(),
        name: title,
      });
      if (!options.title) db.prepare("update session set title_source='generated' where id=?").run(targetId);
      for (const agent of agents) {
        const child = localStore(id, options.zpi, agent);
        if (!child) continue;
        const cwd = child.getHeader().cwd;
        if (options.dir && resolve(options.dir) !== resolve(cwd)) continue;
        const parentTool = db
          .prepare(`select data->>'$.data.parentToolUseId' as tool from session_entry where session_id=?
          and type='zpi/transcript/custom' and data->>'$.customType'='sdk.parent' order by rowid limit 1`)
          .get(child.sessionId)?.tool;
        const agentId = copied.calls.get(String(parentTool));
        if (!agentId || !copied.completed.has(String(parentTool))) continue;
        const clone = SqliteTranscriptStore.create(
          db,
          header(cwd, agentId),
          dbPath,
          targetId,
          "subagent_child",
          agentId,
        );
        copyTranscriptPrefix(clone, child.sessionId, { snapshot: child.snapshot(), artifacts: {} }, "sdk");
        db.prepare(`update session_entry set data=json_set(data,'$.data.parentSessionId',?,'$.data.agentId',?,'$.data.parentToolUseId',?)
          where session_id=? and type='zpi/transcript/custom' and data->>'$.customType'='sdk.parent'`).run(
          targetId,
          agentId,
          agentId,
          clone.sessionId,
        );
      }
      return { sessionId: targetId };
    } catch (error) {
      throw forkError(targetId, error);
    }
  });
}

function forkError(sessionId: string, cause: unknown) {
  return Object.assign(
    new Error(
      `Session fork failed (${sessionId}): ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    ),
    { sessionId },
  );
}

export async function forkSession(
  id: string,
  options: ForkSessionOptions = {},
): Promise<{ sessionId: string }> {
  return exclusive(id, options, async () => {
    if (options.title !== undefined && (typeof options.title !== "string" || !options.title.trim()))
      throw new Error("Session title cannot be empty");
    if (!options.sessionStore) return forkLocalSession(id, options);
    const source = await load(id, options);
    if (!source) throw new Error("Session not found or does not belong to dir");
    assertSdkMutation(source);
    if (!options.sessionStore.listSubkeys)
      throw new Error("sessionStore.listSubkeys is required to fork a session tree");
    const all = source.getEntries(),
      ids = messageUuids(all);
    const index = options.upToMessageId
      ? all.findIndex((e) => ids.get(e.id) === options.upToMessageId)
      : all.length - 1;
    if (options.upToMessageId && index < 0) throw new Error("Message not found");
    const targetId = randomUUID(),
      target = SessionManager.inMemory(source.getCwd(), { id: targetId });
    const selected = all.slice(0, index + 1);
    const { entries: remapped, calls: mapping } = forkEntries(selected);
    target.replaceEntries(remapped);
    if (options.title) target.appendSessionInfo(options.title);
    const childAgents = await subagentIds(id, options);
    const completedCalls = new Set<string>();
    for (const entry of selected)
      if (entry.type === "message" && entry.message.role === "toolResult")
        completedCalls.add(entry.message.toolCallId);
    const children: { id: string; entries: SessionStoreEntry[] }[] = [];
    for (const agentId of childAgents) {
      const child = await load(id, options, agentId);
      if (!child) continue;
      const childEntries = child.getEntries();
      const parent = childEntries.find((e) => e.type === "custom" && e.customType === "sdk.parent");
      const link = parent?.type === "custom" ? (parent.data as unknown as ChildRecord) : undefined;
      if (!link || !completedCalls.has(link.parentToolUseId)) continue;
      const newAgentId = mapping.get(link.parentToolUseId);
      if (!newAgentId) continue;
      const clone = SessionManager.inMemory(child.getCwd(), { id: newAgentId });
      clone.replaceEntries(
        forkEntries(childEntries).entries.map((e) =>
          e.type === "custom" && e.customType === "sdk.parent"
            ? {
                ...e,
                data: {
                  ...link,
                  parentSessionId: targetId,
                  agentId: newAgentId,
                  parentToolUseId: newAgentId,
                },
              }
            : e,
        ),
      );
      children.push({ id: newAgentId, entries: transcriptEntries(clone) });
    }
    await target.flushAsync();
    const store = options.sessionStore;
    const written: SessionKey[] = [];
    const transcripts = [{ id: undefined, entries: transcriptEntries(target) }, ...children];
    try {
      for (const transcript of transcripts) {
        const key = storeKey(targetId, options, transcript.id);
        written.push(key);
        await orderedStoreWrite(store, key, () =>
          storeCall(
            "sessionStore.append",
            () => store.append(key, transcript.entries),
            options.loadTimeoutMs,
          ),
        );
      }
    } catch (error) {
      const remove = store.delete?.bind(store);
      if (remove)
        await Promise.allSettled(
          written.map((key) =>
            orderedStoreWrite(store, key, () =>
              storeCall("sessionStore.delete", () => remove(key), options.loadTimeoutMs),
            ),
          ),
        );
      throw forkError(targetId, error);
    }
    return { sessionId: targetId };
  });
}
export interface OpenedSession {
  manager: SessionManager;
  key?: SessionKey;
  cleanup(): Promise<void>;
}
export async function openSession(
  options: Options,
  cwd: string,
  child?: ChildSession,
  signal?: AbortSignal,
): Promise<OpenedSession> {
  const helper: SessionMutationOptions = {
    dir: cwd,
    zpi: options.zpi,
    sessionStore: options.sessionStore,
    loadTimeoutMs: options.loadTimeoutMs,
  };
  validateOptions(helper);
  if (options.persistSession === false) {
    if (options.resume || options.continue || options.forkSession || options.sessionStore)
      throw new Error("In-memory sessions cannot resume, fork or mirror");
    return { manager: SessionManager.inMemory(cwd, { id: options.sessionId }), cleanup: async () => {} };
  }
  let id = options.resume;
  let continued: { transcript: ReturnType<typeof validateTranscript>; release(): void } | undefined;
  // Sanitized default keys can collide. An explicit project key is portable between runtimes.
  const inProject = (directory: string) =>
    options.zpi?.projectKey !== undefined || resolve(directory) === resolve(cwd);
  if (options.continue && id) throw new Error("Use resume or continue, not both");
  if (options.continue) {
    const store = options.sessionStore;
    if (store) {
      const list = store.listSessions;
      if (!list) throw new Error("continue with sessionStore requires listSessions");
      const rows = await storeCall(
        "sessionStore.listSessions",
        () => list.call(store, storeKey("listing", helper).projectKey),
        options.loadTimeoutMs,
        signal,
      );
      for (const row of rows) {
        validateId(row.sessionId);
        if (!Number.isSafeInteger(row.mtime) || row.mtime < 0) throw new Error("Invalid session mtime");
      }
      for (const row of rows.toSorted(
        (a, b) => b.mtime - a.mtime || a.sessionId.localeCompare(b.sessionId),
      )) {
        const release = reserve(row.sessionId, helper);
        try {
          const transcript = await loadStoredTranscript(
            store,
            storeKey(row.sessionId, helper),
            options.loadTimeoutMs,
            signal,
          );
          if (!transcript || !inProject(transcript.header.cwd)) continue;
          id = row.sessionId;
          if (!options.forkSession) continued = { transcript, release };
          break;
        } finally {
          if (!continued) release();
        }
      }
    } else {
      for (const [candidateId] of localSessionCandidates(helper)) {
        const candidate = await load(candidateId, helper);
        if (candidate && !isDesktopSession(candidate)) {
          id = candidateId;
          break;
        }
      }
    }
  }
  if (options.forkSession && !id) throw new Error("forkSession requires resume or an existing conversation");
  if (options.forkSession && id)
    id = (await forkSession(id, { ...helper, upToMessageId: options.resumeSessionAt })).sessionId;
  const recordId = child?.parentSessionId ?? id ?? options.sessionId ?? randomUUID();
  const release = continued?.release ?? (child ? () => {} : reserve(recordId, helper));
  let temporary: string | undefined;
  let restoredDb: ReturnType<typeof openSessionDatabase> | undefined;
  const cleanup = async () => {
    try {
      if (restoredDb?.isOpen) restoredDb.close();
      if (temporary) await rm(temporary, { recursive: true, force: true });
    } finally {
      release();
    }
  };
  try {
    let manager: SessionManager;
    const key = options.sessionStore ? storeKey(recordId, helper, child?.agentId) : undefined;
    const store = options.sessionStore;
    if (options.sessionId && store && key) {
      const existing = await loadStoredTranscript(store, key, options.loadTimeoutMs, signal);
      if (existing) throw new Error("Session already exists in sessionStore; use resume");
    }
    if (id && store && key) {
      const transcript =
        continued?.transcript ?? (await loadStoredTranscript(store, key, options.loadTimeoutMs, signal));
      if (!transcript || !inProject(transcript.header.cwd))
        throw new Error("Session not found or does not belong to dir");
      const { header, entries: records } = transcript;
      temporary = await mkdtemp(join(tmpdir(), "zpi-sdk-restore-"));
      const dbPath = join(temporary, "db.sqlite");
      restoredDb = openSessionDatabase(dbPath);
      const restored = writeTranscript(restoredDb, dbPath, { header: { ...header, cwd }, entries: records });
      const listKeys = store.listSubkeys?.bind(store);
      if (listKeys) {
        const subkeys = await storeCall(
          "sessionStore.listSubkeys",
          () => listKeys(key),
          options.loadTimeoutMs,
          signal,
        );
        for (const subpath of subkeys) {
          const childKey = { ...key, subpath };
          validateKey(childKey);
          const child = await loadStoredTranscript(store, childKey, options.loadTimeoutMs, signal);
          if (!child) continue;
          writeTranscript(
            restoredDb,
            dbPath,
            child,
            id,
            "subagent_child",
            subpath.slice("subagents/agent-".length),
          );
        }
      }
      manager = SessionManager.fromStore(restored);
    } else if (id) {
      const local = await openWritableSdkSession(id, { zpi: options.zpi }, cwd);
      if (!local) throw new Error("Session not found");
      manager = local;
    } else if (child) {
      const { databasePath: parentDatabase, ...link } = child;
      validateId(link.parentSessionId);
      validateId(link.agentId, "agent ID");
      const dbPath = parentDatabase ?? databasePath(options.zpi),
        db = sessionDatabase(dbPath);
      manager = withTransaction(db, () => {
        const header = SessionManager.inMemory(cwd, { id: link.agentId }).getHeader();
        const local = SessionManager.fromStore(
          SqliteTranscriptStore.create(
            db,
            header,
            dbPath,
            link.parentSessionId,
            "subagent_child",
            link.agentId,
          ),
        );
        local.appendCustomEntry("sdk.parent", link);
        return local;
      });
    } else manager = SessionManager.create(cwd, legacyDir(options.zpi), { id: recordId });
    if (options.resumeSessionAt && !options.forkSession) {
      if (options.sessionStore) throw new Error("resumeSessionAt with sessionStore requires forkSession");
      const entries = manager.getEntries(),
        ids = messageUuids(entries),
        index = entries.findIndex((e) => ids.get(e.id) === options.resumeSessionAt);
      if (index < 0) throw new Error("resumeSessionAt message not found");
      manager.replaceEntries(entries.slice(0, index + 1));
    }
    return {
      manager,
      key,
      cleanup,
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
export async function rewindFiles(
  manager: SessionManager,
  userMessageId: string,
  dryRun = false,
): Promise<RewindFilesResult> {
  const entries = manager.getEntries(),
    ids = messageUuids(entries),
    index = entries.findIndex(
      (entry) =>
        ids.get(entry.id) === userMessageId && entry.type === "message" && entry.message.role === "user",
    );
  if (index < 0) return { canRewind: false, error: "User message not found" };
  const changes: FileChange[] = [];
  for (const entry of entries.slice(index + 1)) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const details = entry.message.details;
    if (!details || typeof details !== "object" || Array.isArray(details)) continue;
    const change = (details as { fileChange?: FileChange }).fileChange;
    if (change) changes.push(change);
  }
  try {
    const plan = await planFileRewind(changes);
    const conflicts = dryRun ? plan.conflicts : await applyFileRewind(plan, () => {});
    if (conflicts.length)
      return {
        canRewind: false,
        error: conflicts.map(({ path, reason }) => `${path}: ${reason}`).join("\n"),
      };
    return { canRewind: true, filesChanged: plan.files.map((file) => file.path) };
  } catch (error) {
    return { canRewind: false, error: error instanceof Error ? error.message : String(error) };
  }
}
