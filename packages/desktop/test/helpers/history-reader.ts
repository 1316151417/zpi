import { DatabaseSync } from "node:sqlite";
import { parseSessionLocator, SqliteTranscriptStore } from "@zpi-dev/coding-agent";
import { afterEach } from "vitest";
import { HistoryIndex } from "../../src/main/history-index.ts";
import { encodeTranscriptEntry } from "../../src/main/transcript-v2.ts";

const readers: DatabaseSync[] = [];
afterEach(() => {
  for (const reader of readers.splice(0)) reader.close();
});
/** Inspect or change facts with a separate derived cache, as the desktop does. */
export function isolatedHistory(path: string): HistoryIndex {
  const database = new DatabaseSync(":memory:");
  readers.push(database);
  const store = sessionStoreAt(path);
  return new HistoryIndex(path, database, undefined, false, store.db);
}

export function sessionStoreAt(locator: string): SqliteTranscriptStore {
  const location = parseSessionLocator(locator);
  if (!location) throw new Error("Expected a SQLite session locator");
  const db = new DatabaseSync(location.dbPath);
  readers.push(db);
  return new SqliteTranscriptStore(db, location.sessionId, location.dbPath);
}
/** Compare logical snapshots, including desktop run events, across SQLite connections. */
export function readHistory(locator: string): string {
  const store = sessionStoreAt(locator),
    snapshot = store.snapshot();
  return `${[
    store.getHeader(),
    ...Array.from(store.readRange(1, snapshot.endSeq, snapshot), ({ entry, seq }) =>
      encodeTranscriptEntry(entry, seq),
    ),
  ]
    .map((row) => JSON.stringify(row))
    .join("\n")}\n`;
}
