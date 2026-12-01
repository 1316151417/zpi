import { realpathSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseSessionLocator } from "@zpi-dev/coding-agent";

// Current rebuildable transcript index schema.
export const transcriptSchema = `
      CREATE TABLE IF NOT EXISTS transcript_state(path TEXT PRIMARY KEY, generation TEXT NOT NULL, header TEXT NOT NULL, size INTEGER NOT NULL, modified REAL NOT NULL, inode TEXT NOT NULL, seq INTEGER NOT NULL, parent_id TEXT, current_run TEXT NOT NULL, cache_read INTEGER NOT NULL, cache_input INTEGER NOT NULL, activity REAL);
      CREATE TABLE IF NOT EXISTS transcript_entries(path TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, type TEXT NOT NULL, role TEXT, offset INTEGER NOT NULL, length INTEGER NOT NULL, run_id TEXT, file_change INTEGER NOT NULL, kept_seq INTEGER, PRIMARY KEY(path,seq), UNIQUE(path,entry_id));
      CREATE INDEX IF NOT EXISTS transcript_entries_type ON transcript_entries(path,type,seq);
      CREATE TABLE IF NOT EXISTS transcript_runs(path TEXT NOT NULL, run_id TEXT NOT NULL, start INTEGER NOT NULL, start_end INTEGER NOT NULL, end INTEGER, end_end INTEGER, ordinal INTEGER NOT NULL, auxiliary INTEGER NOT NULL, accepted_seq INTEGER, accepted_end INTEGER, queue_item_id TEXT, PRIMARY KEY(path,run_id));
      CREATE TABLE IF NOT EXISTS transcript_calls(path TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, ordinal INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, complete INTEGER NOT NULL, PRIMARY KEY(path,seq));
      CREATE TABLE IF NOT EXISTS transcript_projections(path TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(path,key));
      CREATE TABLE IF NOT EXISTS transcript_checkpoints(path TEXT NOT NULL, seq INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(path,seq));
      CREATE TABLE IF NOT EXISTS transcript_journals(path TEXT NOT NULL, journal_id TEXT NOT NULL, seq INTEGER NOT NULL, anchor_id TEXT, committed INTEGER NOT NULL, PRIMARY KEY(path,journal_id,seq));
      CREATE TABLE IF NOT EXISTS transcript_anchors(path TEXT NOT NULL, offset INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(path,offset));
      CREATE TABLE IF NOT EXISTS transcript_pending_journals(path TEXT NOT NULL, journal_id TEXT NOT NULL, first_seq INTEGER NOT NULL, anchor_id TEXT, PRIMARY KEY(path,journal_id));
      CREATE TABLE IF NOT EXISTS transcript_search(path TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(path,seq));
    `;

export const transcriptIndexes = `
CREATE INDEX IF NOT EXISTS transcript_calls_open ON transcript_calls(path) WHERE complete=0;
CREATE INDEX IF NOT EXISTS transcript_runs_start ON transcript_runs(path,start);
`;

export const transcriptTables = [
  "state",
  "entries",
  "runs",
  "calls",
  "projections",
  "checkpoints",
  "journals",
  "search",
  "anchors",
  "pending_journals",
] as const;

const prepared = new WeakMap<DatabaseSync, { version: number; readOnly: boolean }>();
const schemaVersion = (db: DatabaseSync) => Number(db.prepare("PRAGMA schema_version").get()?.schema_version);

/** Missing projections are rebuildable; existing incompatible definitions are rejected at startup. */
export function ensureTranscriptSchema(db: DatabaseSync, readOnly = false): boolean {
  const prior = prepared.get(db);
  if (prior && (!prior.readOnly || readOnly) && prior.version === schemaVersion(db)) return false;
  if (!prior) {
    // SQLite's built-in lower() only folds ASCII. Match the renderer's Unicode search semantics.
    db.function("zpi_lower", { deterministic: true }, (value) =>
      typeof value === "string" ? value.toLocaleLowerCase() : null,
    );
  }
  const names = transcriptTables.map((name) => `transcript_${name}`);
  const count = db
    .prepare(
      `SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN (${names.map(() => "?")})`,
    )
    .get(...names);
  const missing = Number(count?.n) !== names.length;
  if (readOnly && missing) throw new Error("storage: Missing prepared transcript cache");
  if (!readOnly) {
    db.exec(transcriptSchema + transcriptIndexes);
    if (missing) db.exec("DELETE FROM transcript_state");
  }
  prepared.set(db, { version: schemaVersion(db), readOnly });
  return missing;
}

export function deleteTranscriptIndex(db: DatabaseSync, path: string): void {
  for (const table of transcriptTables) db.prepare(`DELETE FROM transcript_${table} WHERE path=?`).run(path);
}

// SQLite resolves /var to /private/var on macOS. Use the same directory identity for file keys.
export function canonicalTranscriptPath(path: string): string {
  try {
    return resolve(realpathSync(dirname(path)), basename(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return resolve(path);
  }
}
export function transcriptPathKey(db: DatabaseSync, path: string): string {
  if (path.startsWith("sqlite:")) return path;
  const location = db.location();
  return location ? relative(dirname(location), canonicalTranscriptPath(path)) : path;
}

/** Remove legacy offsets only after the imported session has a published SQLite projection. */
export function pruneImportedTranscriptIndexes(cache: DatabaseSync, sessions: DatabaseSync): void {
  const present = new Set(
    cache
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  if (!present.has("transcript_state")) return;
  const tables = transcriptTables.filter((name) => present.has(`transcript_${name}`));
  const database = sessions.location();
  if (!database) return;
  // Two index ranges also find orphan rows left without a transcript_state record.
  const legacyRows = tables.some((table) =>
    cache
      .prepare(`SELECT 1 FROM transcript_${table} WHERE path < 'sqlite:' OR path >= 'sqlite;' LIMIT 1`)
      .get(),
  );
  if (!legacyRows) return;
  const published = new Set<string>();
  for (const row of cache
    .prepare("SELECT path FROM transcript_state WHERE path LIKE 'sqlite:file:%'")
    .iterate()) {
    try {
      const target = parseSessionLocator(String(row.path));
      if (target && canonicalTranscriptPath(target.dbPath) === database) published.add(target.sessionId);
    } catch {
      // A malformed cache key cannot establish ownership of a legacy projection.
    }
  }
  if (!published.size) return;
  const receipts = sessions.prepare(
    "SELECT key,json_extract(value,'$.id') AS session_id FROM local_setting WHERE scope='global' AND scope_id='' AND namespace='zpi.jsonl_import'",
  );
  const obsolete = new Set<string>();
  for (const receipt of receipts.iterate()) {
    if (published.has(String(receipt.session_id)))
      obsolete.add(transcriptPathKey(cache, String(receipt.key)));
  }
  if (!obsolete.size) return;
  cache.exec("SAVEPOINT prune_legacy_projections");
  try {
    const keys = JSON.stringify([...obsolete]);
    for (const table of tables)
      cache
        .prepare(`DELETE FROM transcript_${table} WHERE path IN (SELECT value FROM json_each(?))`)
        .run(keys);
    cache.exec("RELEASE prune_legacy_projections");
  } catch (error) {
    cache.exec("ROLLBACK TO prune_legacy_projections; RELEASE prune_legacy_projections");
    throw error;
  }
}
