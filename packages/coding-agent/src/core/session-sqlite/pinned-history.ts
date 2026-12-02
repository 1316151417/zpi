import type { DatabaseSync } from "node:sqlite";
import type { SessionEntry } from "../session-manager.ts";
import type { IndexedSessionEntry, TranscriptState } from "../transcript-store.ts";
import type { TranscriptCopySource } from "./copy.ts";
import { statement } from "./database.ts";

export interface PinnedHistory {
  source: string;
  generation: string;
  endSeq: number;
  lastId: string | null;
  checkpoints: NonNullable<TranscriptCopySource["checkpoints"]>;
}

const selectPin = "select data from session_entry where id=? and type='desktop/pinned_history'";

export function* pinnedHistory(db: DatabaseSync, child: string): Generator<PinnedHistory> {
  // Keep the lookup cursor alive while reading the source. A concurrent copy-on-write
  // transaction publishes the archive and redirects all readers in a single SQLite commit.
  // Nested transcript readers need independent statement cursors on the same connection.
  for (const row of db.prepare(selectPin).iterate(`${child}:pinned-history`))
    yield JSON.parse(String(row.data)) as PinnedHistory;
}

export function historyReference(db: DatabaseSync, child: string): PinnedHistory | undefined {
  const row = statement(db, selectPin).get(`${child}:pinned-history`);
  return row && (JSON.parse(String(row.data)) as PinnedHistory);
}

export function pinnedConfiguration(pin: PinnedHistory, seq: number) {
  const config = pin.checkpoints.findLast((point) => point.seq <= seq)?.config;
  if (!config) throw new Error("Missing pinned history configuration");
  return config;
}

export function inheritedEntry(pin: PinnedHistory, indexed: IndexedSessionEntry): IndexedSessionEntry {
  const { seq, entry } = indexed;
  if (entry.type === "message" || entry.type === "compaction" || entry.type === "microcompact")
    return indexed;
  return {
    seq,
    entry: {
      type: "custom",
      id: entry.id,
      parentId: entry.parentId,
      timestamp: entry.timestamp,
      customType: "zpi.context_boundary",
      data: { historyConfiguration: pinnedConfiguration(pin, seq) },
    },
  };
}

export function pinnedState(db: DatabaseSync, pin: PinnedHistory, seq: number): TranscriptState {
  const end = Math.min(seq, pin.endSeq);
  const latest = (type: SessionEntry["type"]) =>
    Number(
      statement(
        db,
        "select data->>'$.seq' seq from session_entry where session_id=? and type=? and data->>'$.seq'<=? order by rowid desc limit 1",
      ).get(pin.source, `zpi/transcript/${type}`, end)?.seq ?? 0,
    );
  const config = pinnedConfiguration(pin, end);
  return { ...config, lastMessageSeq: latest("message"), lastCompactionSeq: latest("compaction") };
}
