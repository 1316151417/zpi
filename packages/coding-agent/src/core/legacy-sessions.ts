import { isUtf8 } from "node:buffer";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isSessionEntry, isSessionHeader, maxSessionEntryBytes } from "./record-validation.ts";
import type { SessionHeader } from "./session-manager.ts";
import { withTransaction } from "./session-sqlite/database.ts";
import { appendEntry } from "./session-sqlite/entries.ts";
import { SqliteTranscriptStore, sessionDatabase, sessionDatabasePath } from "./sqlite-transcript.ts";

type ImportOptions = { expectedId?: string; parentId?: string; taskType?: string; sdkAgentId?: string };
function importedId(db: DatabaseSync, path: string, expectedId?: string) {
  const row = db
    .prepare(
      "select value from local_setting where scope='global' and scope_id='' and namespace='zpi.jsonl_import' and key=?",
    )
    .get(realpathSync(path));
  if (!row) return undefined;
  const receipt = JSON.parse(String(row.value)) as { id: string; size: number; mtimeMs: number };
  const current = statSync(path);
  if (current.size !== receipt.size || current.mtimeMs !== receipt.mtimeMs)
    throw new Error(`Source changed after migration: ${path}`);
  if (expectedId && receipt.id !== expectedId)
    throw new Error("Session ID does not match transcript: " + path);
  return receipt.id;
}
export function importTranscriptRecords(
  db: DatabaseSync,
  dbPath: string,
  sourcePath: string,
  header: SessionHeader,
  entries: Iterable<unknown>,
  options: ImportOptions = {},
) {
  return withTransaction(db, () => {
    const prior = importedId(db, sourcePath, options.expectedId);
    if (prior) return new SqliteTranscriptStore(db, prior, dbPath);
    if (options.expectedId !== undefined && options.expectedId !== header.id)
      throw new Error(`Session ID does not match transcript: ${sourcePath}`);
    const before = statSync(sourcePath);
    const store = SqliteTranscriptStore.create(
      db,
      header,
      dbPath,
      options.parentId,
      options.taskType,
      options.sdkAgentId,
    );
    let parentId: string | null = null;
    for (const entry of entries) {
      if (!isSessionEntry(entry) || entry.parentId !== parentId)
        throw new Error("Invalid session entry chain or content");
      appendEntry(db, store.sessionId, entry);
      parentId = entry.id;
    }
    const after = statSync(sourcePath);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino)
      throw new Error(`Session changed during migration: ${sourcePath}`);
    const modified = after.mtimeMs;
    db.prepare("update session set time_updated=? where id=?").run(Math.trunc(modified), store.sessionId);
    db.prepare(`insert into local_setting(scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
      values('global','','zpi.jsonl_import',?,?,1,?,?)`).run(
      realpathSync(sourcePath),
      JSON.stringify({
        id: store.sessionId,
        ...(store.sessionId !== header.id ? { sourceSessionId: header.id } : {}),
        size: after.size,
        mtimeMs: modified,
      }),
      Date.now(),
      Date.now(),
    );
    return store;
  });
}
/** Split bounded records before decoding and detect a source replaced while its descriptor was open. */
export function readTranscriptLines(path: string, sizeError?: string) {
  return transcriptLines(path, "strict", sizeError);
}

function* transcriptLines(
  path: string,
  mode: "strict" | "legacy",
  sizeError = "Session entry exceeds 8 MiB",
) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let line = 0;
  function decode(bytes: Buffer, stream = false) {
    line++;
    try {
      return decoder.decode(bytes, { stream });
    } catch (cause) {
      throw new Error(`Invalid UTF-8 at line ${line}`, { cause });
    }
  }
  // A path can become a FIFO between directory discovery and open. Validate the opened file.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error("Transcript requires a regular file");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const pieces: Buffer[] = [];
    let length = 0;
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) break;
      const chunk = buffer.subarray(0, size);
      let start = 0;
      while (start < size) {
        const end = chunk.indexOf(10, start);
        const tail = chunk.subarray(start, end < 0 ? size : end);
        length += tail.length;
        if (length > maxSessionEntryBytes) throw new Error(sizeError);
        if (end < 0) {
          pieces.push(Buffer.from(tail));
          break;
        }
        const bytes = pieces.length ? Buffer.concat([...pieces, tail], length) : tail;
        pieces.length = 0;
        length = 0;
        yield { text: decode(bytes), terminated: true };
        start = end + 1;
      }
    }
    const after = statSync(path);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    )
      throw new Error(`Session changed during migration: ${path}`);
    if (length) {
      const bytes = Buffer.concat(pieces, length);
      if (mode === "legacy" && line > 0 && !isUtf8(bytes)) {
        // Only an unfinished final code point can remain buffered. An invalid byte still throws.
        decode(bytes, true);
        return;
      }
      yield { text: decode(bytes), terminated: false };
    }
  } finally {
    closeSync(fd);
  }
}

function* records(path: string): Generator<unknown, void> {
  let line = 0;
  for (const { text, terminated } of transcriptLines(path, "legacy")) {
    line++;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (cause) {
      // The interrupted final write remains in the original file.
      if (line > 1 && !terminated) return;
      throw new Error(terminated ? `Corrupt session at line ${line}` : "Corrupt session header", { cause });
    }
    yield value;
  }
}
export function importLegacyTranscript(
  db: DatabaseSync,
  dbPath: string,
  path: string,
  options: ImportOptions = {},
) {
  const prior = importedId(db, path, options.expectedId);
  if (prior) return new SqliteTranscriptStore(db, prior, dbPath);
  const rows = records(path);
  try {
    const header = rows.next().value;
    if (!isSessionHeader(header)) throw new Error("Unsupported session header");
    return importTranscriptRecords(db, dbPath, path, header, rows, options);
  } finally {
    rows.return();
  }
}

/** A legacy SDK child path addresses the parent's database, including before a bulk migration. */
export function openLegacyTranscript(path: string, sessionDir?: string) {
  const directory = dirname(path);
  const agentId =
    basename(directory) === "subagents"
      ? /^agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(basename(path))?.[1]
      : undefined;
  const archive = agentId ? dirname(dirname(directory)) : directory;
  const dbPath = sessionDatabasePath(sessionDir ?? archive);
  const db = sessionDatabase(dbPath);
  if (!agentId) return importLegacyTranscript(db, dbPath, path);
  const owner = basename(dirname(directory));
  const parentFile = join(archive, `${owner}.jsonl`);
  const parentId = existsSync(parentFile) ? importLegacyTranscript(db, dbPath, parentFile).sessionId : owner;
  return importLegacyTranscript(db, dbPath, path, {
    parentId,
    sdkAgentId: agentId,
    taskType: "subagent_child",
  });
}

/** Migrate complete sessions independently. Each source and its completion receipt commit together. */
export function migrateSessionDirectory(
  sessionDir: string,
  dbPath = sessionDatabasePath(sessionDir),
  onError?: (path: string, error: unknown) => void,
) {
  if (!existsSync(sessionDir)) return 0;
  const db = sessionDatabase(dbPath);
  let verified = 0;
  const failures: Error[] = [];
  function migrate(path: string, options?: ImportOptions) {
    try {
      const store = importLegacyTranscript(db, dbPath, path, options);
      verified++;
      return store;
    } catch (cause) {
      if (onError) onError(path, cause);
      else failures.push(new Error(`${path}: ${String(cause)}`, { cause }));
      return undefined;
    }
  }
  for (const file of readdirSync(sessionDir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const store = migrate(join(sessionDir, file.name));
    const children = join(sessionDir, file.name.slice(0, -6), "subagents");
    if (!store || !existsSync(children)) continue;
    for (const child of readdirSync(children, { withFileTypes: true })) {
      const match = /^agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(child.name);
      if (child.isFile() && match)
        migrate(join(children, child.name), {
          parentId: store.sessionId,
          sdkAgentId: match[1],
          taskType: "subagent_child",
        });
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      `Migrated or verified ${verified} sources in ${sessionDir}; ${failures.length} failed`,
    );
  return verified;
}
