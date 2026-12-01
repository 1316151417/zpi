import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openSessionDatabase,
  type SessionEntry,
  SessionManager,
  sessionLocator,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryIndex, type OnHistoryReplaced } from "../src/main/history-index.ts";
import { readHistory } from "./helpers/history-reader.ts";

const dispose: (() => void)[] = [];
afterEach(() => {
  for (const fn of dispose.splice(0)) fn();
});
function fixture(onReplaced?: OnHistoryReplaced) {
  const dir = mkdtempSync(join(tmpdir(), "zpi-batch-"));
  const db = new DatabaseSync(join(dir, "cache.sqlite"));
  const path = join(dir, "cli", "db", "db.sqlite");
  const sessionDb = openSessionDatabase(path);
  const index = HistoryIndex.create(
    sessionLocator(path, "test"),
    db,
    { type: "session", format: "zpi", version: 2, id: "test", cwd: dir, timestamp: new Date().toISOString() },
    onReplaced,
    sessionDb,
  );
  const observer = new DatabaseSync(path, { readOnly: true });
  dispose.push(() => {
    observer.close();
    sessionDb.close();
    db.close();
    rmSync(dir, { force: true, recursive: true });
  });
  index.append(entry(0));
  return { dir, db, sessionDb, observer, index };
}
function entry(n: number): SessionEntry {
  return {
    type: "message",
    id: `new-${n}`,
    parentId: n > 1 ? `new-${n - 1}` : null,
    timestamp: new Date(1).toISOString(),
    message: { role: "user", content: `message ${n} 中文`, timestamp: n },
  };
}

it("keeps the old snapshot visible to a concurrent reader until the replacement commits", () => {
  const commit = vi.fn();
  const { index, observer } = fixture(commit);
  const original = index.snapshot();
  function* source() {
    for (let i = 1; i <= 250; i++) {
      expect(observer.prepare("select count(*) as n from message").get()?.n).toBe(1);
      expect(commit).not.toHaveBeenCalled();
      yield entry(i);
    }
  }
  index.replace(index.getHeader(), source());
  expect(commit).toHaveBeenCalledOnce();
  expect(observer.prepare("select count(*) as n from message").get()?.n).toBe(250);
  expect(index.getTail(index.snapshot())?.entry.id).toBe("new-250");
  expect(() => index.getTail(original)).toThrow(/Stale/);
});
it.each(["iterator", "parent", "duplicate", "compaction", "part write"])(
  "rolls back the entire replacement on %s failure",
  (failure) => {
    const { index, sessionDb } = fixture();
    const before = readHistory(index.path),
      snapshot = index.snapshot();
    if (failure === "part write")
      sessionDb.exec(
        "CREATE TRIGGER fail BEFORE INSERT ON part WHEN json_extract(NEW.data,'$.text') LIKE '%2 中文' BEGIN SELECT RAISE(ABORT,'simulated part failure'); END",
      );
    function* records(): Iterable<SessionEntry> {
      yield entry(1);
      if (failure === "iterator") throw new Error("reader interrupted");
      if (failure === "compaction")
        yield {
          type: "compaction",
          id: "c",
          parentId: "new-1",
          timestamp: new Date().toISOString(),
          summary: "summary",
          firstKeptEntryId: "missing",
          systemMessage: { role: "system", timestamp: 1, content: "" },
        };
      else
        yield failure === "parent"
          ? { ...entry(2), parentId: "missing" }
          : failure === "duplicate"
            ? { ...entry(2), id: "new-1" }
            : entry(2);
    }
    expect(() => index.replace(index.getHeader(), records())).toThrow();
    expect(index.snapshot()).toEqual(snapshot);
    expect(readHistory(index.path)).toBe(before);
  },
);
it("publishes empty histories and preserves remapped compactions and attachment content on restart", async () => {
  const { index, db, dir } = await fixture();
  index.replace(index.getHeader(), []);
  expect(index.snapshot().endSeq).toBe(0);
  const empty = new HistoryIndex(index.path, db);
  await empty.load();
  expect(empty.snapshot().endSeq).toBe(0);
  const source = SessionManager.inMemory(dir);
  source.appendMessage({ role: "user", content: "old", timestamp: 1 });
  const kept = source.appendMessage({
    role: "user",
    content: [
      { type: "text", text: "retained" },
      { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
    ],
    timestamp: 2,
  });
  source.appendCompaction("summary", kept);
  const manager = SessionManager.fromStore(index);
  manager.replaceEntries(source.iterateEntries());
  const reopened = new HistoryIndex(index.path, db);
  await reopened.load();
  const restored = SessionManager.fromStore(reopened);
  const values = [...restored.iterateEntries()];
  expect(values.map((value) => value.id)).not.toContain(kept);
  expect(values[2]).toMatchObject({ type: "compaction", firstKeptEntryId: values[1].id });
  expect(restored.buildSessionContext()).toEqual(source.buildSessionContext());
});
