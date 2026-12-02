import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { maxSessionEntryBytes, readTranscriptLines, type SessionEntry } from "@zpi-dev/coding-agent";

/** Stage a replacement transcript for the history worker one bounded record at a time. */
export async function stageTranscript(source: Iterable<SessionEntry>) {
  const directory = await mkdtemp(join(tmpdir(), "zpi-transcript-copy-"));
  const path = join(directory, "entries.spool");
  const close = () => rm(directory, { recursive: true, force: true });
  function* records() {
    for (const entry of source) {
      const bytes = Buffer.from(`${JSON.stringify(entry)}\n`);
      if (bytes.length - 1 > maxSessionEntryBytes) throw new Error("storage: 复制记录超过大小限制");
      yield bytes;
    }
  }
  try {
    await pipeline(records(), createWriteStream(path, { flags: "wx", mode: 0o600, flush: true }));
    return { path, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Shared bounded reader for unpublished entry spools; the worker owns final validation. */
export function* readTranscriptEntries(path: string): Iterable<SessionEntry> {
  yield* readTranscriptRecords(path, true) as Iterable<SessionEntry>;
}

export function* readTranscriptRecords(path: string, requireDelimiter = false): Generator<unknown, void> {
  for (const { text, terminated } of readTranscriptLines(path, "storage: 复制记录超过大小限制")) {
    if (!terminated && requireDelimiter) throw new Error("storage: 复制记录不完整");
    yield JSON.parse(text);
  }
}
