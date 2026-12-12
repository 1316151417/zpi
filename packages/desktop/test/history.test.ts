import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant } from "@zpi-dev/ai";
import { maxSessionEntryBytes, type SessionEntry, SqliteTranscriptStore } from "@zpi-dev/coding-agent";
import { mergeHistory } from "@zpi-dev/ui";
import { afterEach, expect, it, vi } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { HistoryIndex } from "../src/main/history-index.ts";
import { restoreView } from "../src/main/projection.ts";
import { readHistory } from "./helpers/history-reader.ts";

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "zpi-index-"));
  const db = new DatabaseSync(join(dir, "state.sqlite"));
  disposals.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "test.jsonl");
  const index = HistoryIndex.create(path, db, {
    type: "session",
    format: "zpi",
    version: 2,
    id: "test",
    cwd: dir,
    timestamp: new Date().toISOString(),
  });
  let n = 0;
  const append = (fields: object) => {
    const entry = {
      ...fields,
      id: `e${++n}`,
      parentId: index.data.parentId,
      timestamp: new Date().toISOString(),
    } as SessionEntry;
    index.append(entry);
    return entry;
  };
  return { dir, db, path: index.getFile(), index, append };
}
function legacyFixture() {
  const f = fixture();
  const path = join(f.dir, "legacy.jsonl");
  const header = { ...f.index.getHeader(), id: "legacy", generation: "g1" };
  writeFileSync(path, JSON.stringify(header) + "\n");
  return { ...f, path };
}
it("persists semantic v2 facts and normalized SQL offsets, rejecting product metadata", async () => {
  const { db, path, index, append } = fixture();
  append({
    type: "custom",
    customType: "zpi.run",
    data: {
      phase: "start",
      runId: "r",
      text: "hello",
      modelConfig: { provider: "openai", modelId: "test" },
      thinkingLevel: "high",
    },
  });
  append({ type: "custom", customType: "zpi.agent_call", data: { phase: "start", ordinal: 0 } });
  append({ type: "message", message: { role: "user", content: "你好", timestamp: 1 } });
  append({ type: "custom", customType: "zpi.agent_call", data: { phase: "end" } });
  append({ type: "custom", customType: "zpi.run", data: { phase: "end", runId: "r", status: "completed" } });
  expect(readHistory(path)).not.toContain('"customType"');
  expect(db.prepare("SELECT count(*) AS n FROM transcript_entries").get()?.n).toBe(5);
  expect(index.findRun("r")?.end).toBeDefined();
  expect(index.getStateAt(index.snapshot())).toMatchObject({
    model: { provider: "openai", modelId: "test" },
    thinkingLevel: "high",
  });
  expect(() => append({ type: "custom", customType: "zpi.title", data: { title: "no" } })).toThrow(
    /metadata/,
  );
  const writes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = writes();
  const reopened = new HistoryIndex(path, db);
  await reopened.load();
  expect(writes()).toBe(before);
  expect(reopened.readBytes).toBeLessThan(256);
  expect(reopened.page().entries).toEqual(index.page().entries);
});
it.each(["max", "balanced"])(
  "retains %s reasoning in run facts and migrated context anchors",
  async (level) => {
    const { db, path, index, append } = fixture();
    const run = append({
      type: "custom",
      customType: "zpi.run",
      data: { phase: "start", runId: "r", thinkingLevel: level },
    });
    const runSnapshot = index.snapshot();
    append({
      type: "custom",
      customType: "zpi.context_boundary",
      data: {
        historyConfiguration: {
          model: null,
          thinkingLevel: `${level}-custom`,
          lastThinkingLevel: level,
          hasThinkingEntry: true,
        },
      },
    });
    for (const rebuild of [false, true]) {
      if (rebuild) db.exec("DELETE FROM transcript_state");
      const reopened = new HistoryIndex(path, db);
      await reopened.load();
      expect(reopened.readEntryById(run.id, reopened.snapshot())?.entry).toEqual(run);
      expect(reopened.getStateAt(runSnapshot)).toMatchObject({
        thinkingLevel: level,
        lastThinkingLevel: level,
        hasThinkingEntry: true,
      });
      expect(reopened.getStateAt(reopened.snapshot())).toMatchObject({
        thinkingLevel: `${level}-custom`,
        lastThinkingLevel: level,
        hasThinkingEntry: true,
      });
    }
  },
);
it.each(["max", "balanced"])(
  "rebuilds old cached %s checkpoints once without changing source",
  async (level) => {
    const { db, path, index, append } = fixture();
    append({
      type: "custom",
      customType: "zpi.run",
      data: { phase: "start", runId: "r", thinkingLevel: level },
    });
    const source = readHistory(path);
    db.prepare("UPDATE transcript_state SET generation=?").run(index.snapshot().generation);
    db.prepare("UPDATE transcript_checkpoints SET state=?").run(
      JSON.stringify({
        model: null,
        thinkingLevel: "off",
        lastThinkingLevel: "medium",
        hasThinkingEntry: false,
        lastMessageSeq: 0,
        lastCompactionSeq: 0,
      }),
    );
    const repaired = new HistoryIndex(path, db);
    await repaired.load();
    expect(repaired.getStateAt(repaired.snapshot())).toMatchObject({
      thinkingLevel: level,
      lastThinkingLevel: level,
      hasThinkingEntry: true,
    });
    expect(readHistory(path)).toEqual(source);
    expect(db.prepare("SELECT count(*) as n FROM transcript_checkpoints").get()?.n).toBe(1);
    const cached = new HistoryIndex(path, db);
    await cached.load();
    expect(cached.readBytes).toBeLessThan(source.length);
    expect(cached.getStateAt(cached.snapshot())).toEqual(repaired.getStateAt(repaired.snapshot()));
  },
);
it("rebuilds only derived tables and catches up an unindexed durable tail", async () => {
  const { db, path, index, append } = fixture();
  append({ type: "message", message: { role: "user", content: "first", timestamp: 1 } });
  const before = index.snapshot();
  const end = index.data.size;
  append({ type: "message", message: { role: "user", content: "second", timestamp: 2 } });
  db.prepare("DELETE FROM transcript_entries WHERE seq=2").run();
  db.prepare("UPDATE transcript_state SET seq=1,parent_id='e1',size=?").run(end);
  const reopened = new HistoryIndex(path, db);
  await reopened.load();
  expect(reopened.snapshot().endSeq).toBe(2);
  expect([...reopened.readRange(1, 2, before)]).toHaveLength(1);
  db.prepare("DELETE FROM transcript_state").run();
  const rebuilt = new HistoryIndex(path, db);
  await rebuilt.load();
  expect(rebuilt.snapshot().endSeq).toBe(2);
  expect(rebuilt.getTail(rebuilt.snapshot())?.entry.id).toBe("e2");
});
it.each([1, 2])("repairs missing projection row %i despite an intact tail and watermark", async (seq) => {
  const { db, index, path, append } = fixture();
  for (const content of ["first", "middle", "last"])
    append({ type: "message", message: { role: "user", content, timestamp: 1 } });
  const bytes = readHistory(path);
  const page = index.page();
  const snapshot = index.snapshot();
  const all = [...index.readRange(1, 3, snapshot)];
  db.prepare("DELETE FROM transcript_entries WHERE path=? AND seq=?").run(index.key, seq);
  const repaired = new HistoryIndex(path, db);
  await repaired.load();
  expect(repaired.page()).toEqual(page);
  expect([...repaired.readRange(1, 3, snapshot)]).toEqual(all);
  expect(readHistory(path)).toEqual(bytes);
  repaired.close();
  const writes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = writes();
  const warm = new HistoryIndex(path, db);
  await warm.load();
  expect(writes()).toBe(before);
  expect(warm.readBytes).toBe(0);
  expect(warm.page()).toEqual(page);
  warm.close();
});

it.each([1, 2, 3])("refuses to skip missing row %i or return a stalled history cursor", (seq) => {
  const { db, index, append } = fixture();
  for (const content of ["first", "middle", "last"])
    append({ type: "message", message: { role: "user", content, timestamp: 1 } });
  db.prepare("DELETE FROM transcript_entries WHERE path=? AND seq=?").run(index.key, seq);
  expect(() => index.page(seq + 1)).toThrow(/boundary mismatch/);
  expect(() => [...index.readRange(1, 3, index.snapshot())]).toThrow(/boundary mismatch/);
  expect(() => [...index.readReverse(index.snapshot())]).toThrow(/boundary mismatch/);
  expect(index.page(seq + 1, 1, seq)).toEqual({ entries: [], cursor: null, calls: 0 });
});

it("searches complete long histories and rebuilds truncated search projections only once", async () => {
  const { db, path, index, append } = fixture();
  append({
    type: "custom",
    customType: "zpi.run",
    data: { phase: "start", runId: "first", text: "First request" },
  });
  const assistant = emptyAssistant(fakeModel("http://127.0.0.1:1/v1"));
  const text = `${"x".repeat(200_000)} Long answer ÄPFEL`;
  append({ type: "message", message: { ...assistant, content: [{ type: "text", text }] } });
  append({
    type: "custom",
    customType: "zpi.run",
    data: { phase: "start", runId: "later", text: "Late request marker" },
  });
  expect([...index.searchTextFor("äpfel")]).toEqual([{ runId: "first", text }]);
  expect([...index.searchTextFor("late request")]).toEqual([{ runId: "later", text: "Late request marker" }]);
  const source = readHistory(path);
  db.exec(
    "UPDATE transcript_search SET text=substr(text,1,100000); DELETE FROM transcript_search WHERE seq>2",
  );
  db.prepare("UPDATE transcript_state SET generation=?").run(`${index.snapshot().generation}:reasoning-v2`);
  const rebuilt = new HistoryIndex(path, db);
  await rebuilt.load();
  expect([...rebuilt.searchTextFor("äpfel")]).toEqual([{ runId: "first", text }]);
  expect([...rebuilt.searchTextFor("late request")]).toEqual([
    { runId: "later", text: "Late request marker" },
  ]);
  expect(rebuilt.page().entries.length).toBeGreaterThan(0);
  expect(readHistory(path)).toEqual(source);
  const cached = new HistoryIndex(path, db);
  await cached.load();
  expect(cached.readBytes).toBeLessThan(256);
  cached.append({
    type: "custom",
    customType: "zpi.run",
    id: "after-reopen",
    parentId: cached.data.parentId,
    timestamp: new Date().toISOString(),
    data: { phase: "start", runId: "reopened", text: "Incremental after reopen" },
  });
  expect([...cached.searchTextFor("incremental")]).toEqual([
    { runId: "reopened", text: "Incremental after reopen" },
  ]);
});
it("rebuilds guide search text from the original input when loading a pre-guide search index", async () => {
  const { db, path, index, append } = fixture();
  append({ type: "custom", customType: "zpi.run", data: { phase: "start", runId: "r", text: "original" } });
  const message = {
    role: "user",
    content: "provider-only context",
    timestamp: 1,
    inputId: "guide-1",
    userGuide: {
      text: "correction",
      fileReferences: ["correct.ts"],
      attachments: [{ id: "f", name: "notes.txt", path: "/internal/cache", mimeType: "text/plain", size: 3 }],
    },
  };
  for (const user of [message, { ...message, synthetic: true }, { ...message, inputId: undefined }])
    append({ type: "message", message: user });
  db.prepare("DELETE FROM transcript_search WHERE seq>1").run();
  db.prepare("UPDATE transcript_state SET generation=?").run(
    `${index.snapshot().generation}:sqlite-session-v1`,
  );
  const rebuilt = new HistoryIndex(path, db);
  await rebuilt.load();
  expect(rebuilt.searchIndexText()).toBe("original\ncorrection\ncorrect.ts\nnotes.txt");
  expect([...rebuilt.searchTextFor("correction")]).toEqual([
    { runId: "r", text: "correction\ncorrect.ts\nnotes.txt" },
  ]);
});
it("never truncates or silently skips malformed complete records or partial tails", async () => {
  const { db, path } = legacyFixture();
  appendFileSync(path, '{"broken"');
  const original = readFileSync(path);
  await expect(new HistoryIndex(path, db).load()).rejects.toThrow();
  expect(readFileSync(path).equals(original)).toBe(true);
  appendFileSync(path, "\n");
  await expect(new HistoryIndex(path, db).load()).rejects.toThrow();
  expect(readFileSync(path)).toEqual(Buffer.concat([original, Buffer.from("\n")]));
});
it("uses byte-bounded pages and materializes only retained compaction message ranges", () => {
  const { index, append } = fixture();
  for (let i = 0; i < 12; i++)
    append({ type: "message", message: { role: "user", content: "x".repeat(300000), timestamp: i } });
  const retained = append({ type: "message", message: { role: "user", content: "保留", timestamp: 20 } });
  append({
    type: "compaction",
    summary: "summary",
    firstKeptEntryId: retained.id,
    systemMessage: { role: "system", content: "system", timestamp: 21 },
  });
  append({ type: "message", message: { role: "user", content: "tail", timestamp: 22 } });
  index.readBytes = 0;
  const plan = index.getContextPlan(index.snapshot());
  const range = [...index.readRange(plan.firstKeptSeq, plan.snapshot.endSeq, plan.snapshot, ["message"])];
  expect(range.map((e) => e.entry.type)).toEqual(["message", "message"]);
  expect(index.readBytes).toBeLessThan(2000);
  index.readBytes = 0;
  const page = index.page();
  expect(index.readBytes).toBeLessThan(2 * 1024 * 1024);
  expect(page.cursor).not.toBeNull();
});
it("keeps cache usage as a bounded projection without loading assistant body on warm open", async () => {
  const { append, db, path } = fixture();
  const message = emptyAssistant(fakeModel(""));
  message.content = [{ type: "text", text: "x".repeat(1000000) }];
  message.usageAvailable = message.cacheUsageAvailable = true;
  message.usage = { ...message.usage, input: 10, cacheRead: 100, cacheWrite: 890, totalTokens: 1000 };
  append({ type: "message", message });
  const reopened = new HistoryIndex(path, db);
  await reopened.load();
  expect(reopened.data.cacheInput).toBe(1000);
  expect(reopened.getState().usage).toMatchObject({ message: { content: [] } });
  expect(reopened.readBytes).toBeLessThan(256);
});
it("rejects legacy headers instead of reading product metadata as authority", async () => {
  const { path, db } = legacyFixture();
  writeFileSync(
    path,
    `${JSON.stringify({
      type: "session",
      version: 1,
      format: "zpi",
      id: "legacy",
      cwd: "/",
      timestamp: new Date().toISOString(),
    })}\n`,
  );
  await expect(new HistoryIndex(path, db).load()).rejects.toThrow(/Unsupported transcript format/);
});

it("rebuilds corrupt derived metadata without changing authoritative bytes or business tables", async () => {
  const { db, path, index, append } = fixture();
  append({ type: "message", message: { role: "user", content: "authority", timestamp: 1 } });
  const bytes = readHistory(path);
  db.exec("CREATE TABLE business_state(value TEXT); INSERT INTO business_state VALUES('keep')");
  const cache = () => ({
    state: db.prepare("select header,size from transcript_state where path=?").get(index.key),
    ranges: db
      .prepare("select offset,length from transcript_entries where path=? order by seq")
      .all(index.key),
    checkpoints: db.prepare("select * from transcript_checkpoints where path=? order by seq").all(index.key),
  });
  const valid = cache();
  for (const corrupt of [
    () => db.prepare("UPDATE transcript_state SET header='broken' WHERE path=?").run(index.key),
    () => db.prepare("UPDATE transcript_entries SET length=1 WHERE path=?").run(index.key),
    () => db.prepare("INSERT OR REPLACE INTO transcript_checkpoints VALUES(?,1,'null')").run(index.key),
  ]) {
    corrupt();
    const reopened = new HistoryIndex(path, db);
    await reopened.load();
    expect(reopened.getTail(reopened.snapshot())?.entry.id).toBe(index.data.parentId);
    expect(readHistory(path)).toEqual(bytes);
    expect(cache()).toEqual(valid);
    expect(db.prepare("SELECT value FROM business_state").get()?.value).toBe("keep");
  }
});

it("imports a complete final record without a newline and preserves the original bytes", async () => {
  const { db, path } = legacyFixture();
  appendFileSync(
    path,
    JSON.stringify({
      type: "message",
      id: "one",
      seq: 1,
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "last record", timestamp: 1 },
    }),
  );
  const before = readFileSync(path);
  for (let n = 0; n < 2; n++) {
    const restored = new HistoryIndex(path, db);
    await restored.load();
    expect(restored.snapshot().endSeq).toBe(1);
    expect(readFileSync(path)).toEqual(before);
  }
});
it("rolls back failed replacements and rejects stale snapshots after commit", () => {
  const { path, index, append, db } = fixture();
  append({ type: "message", message: { role: "user", content: "old", timestamp: 1 } });
  const original = readHistory(path);
  const oldSnapshot = index.snapshot();
  const next: SessionEntry = {
    type: "message",
    id: "new",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "new", timestamp: 2 },
  };
  expect(() => index.replace(index.getHeader(), [next, next])).toThrow();
  expect(index.getFile()).toBe(path);
  expect(readHistory(path)).toEqual(original);
  index.replace(index.getHeader(), [next]);
  expect(index.getFile()).toBe(path);
  expect(readHistory(path)).toContain('"content":"new"');
  expect(() => index.getTail(oldSnapshot)).toThrow(/Stale/);
  expect(db.prepare("SELECT path FROM transcript_state WHERE path=?").get(index.key)).toBeDefined();
});

it("subpages giant runs without rereading input, losing messages, or overwriting the complete input", () => {
  const { index, append } = fixture();
  const text = "original input".repeat(180000);
  append({
    type: "custom",
    customType: "zpi.run",
    data: {
      phase: "start",
      runId: "large",
      text,
      startedAt: 1,
      ordinalStart: 7,
      attachments: [],
      fileReferences: ["original.ts"],
    },
  });
  for (let i = 0; i < 12; i++) {
    const message = emptyAssistant(fakeModel(""));
    message.content = [{ type: "text", text: `${i}:${"x".repeat(350000)}` }];
    append({ type: "message", message });
  }
  const full = restoreView(
    "test",
    "",
    [...index.readRange(1, index.snapshot().endSeq, index.snapshot())].map((e) => e.entry),
  );
  index.readBytes = 0;
  let page = index.page();
  expect(index.readBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  let view = restoreView("test", "", page.entries);
  expect(view.runs[0].historyContinuation).toBe(true);
  const continuation = view;
  while (page.cursor !== null) {
    index.readBytes = 0;
    page = index.page(page.cursor);
    expect(index.readBytes).toBeLessThanOrEqual(8 * 1024 * 1024 + 1);
    view = mergeHistory(restoreView("test", "", page.entries), view);
  }
  expect(view.runs[0].userMessage).toBe(text);
  expect(view.runs[0].fileReferences).toEqual(["original.ts"]);
  expect(view.runs[0].orderedBlocks).toEqual(full.runs[0].orderedBlocks);
  expect(mergeHistory(view, continuation).runs[0].userMessage).toBe(text);
  expect(index.page(0)).toEqual({ entries: [], cursor: null, calls: 0 });
});

it("rejects prototype names and invalid semantic fact payloads before writing", () => {
  const { path, append } = fixture();
  const original = readHistory(path);
  for (const customType of ["constructor", "toString", "__proto__"])
    expect(() => append({ type: "custom", customType, data: {} })).toThrow(/metadata/);
  expect(() => append({ type: "custom", customType: "zpi.run", data: null })).toThrow(/payload/);
  expect(readHistory(path)).toEqual(original);
  append({ type: "custom", customType: "zpi.notice", data: { runId: "r", text: "diagnostic" } });
  expect(readHistory(path)).toContain('"type":"diagnostic"');
});

it("rebuilds missing derived tables instead of trusting a stale state watermark", async () => {
  const { db, path, append } = fixture();
  append({ type: "custom", customType: "zpi.run", data: { phase: "start", runId: "r", text: "hello" } });
  append({ type: "message", message: { role: "user", content: "hello", timestamp: 1 } });
  const original = readHistory(path);
  db.exec("DROP TABLE transcript_anchors");
  const reopened = new HistoryIndex(path, db);
  await reopened.load();
  expect(reopened.page(3).entries).toHaveLength(2);
  expect(db.prepare("SELECT COUNT(*) AS n FROM transcript_anchors").get()?.n).toBe(1);
  expect(readHistory(path)).toEqual(original);
});

it("does not prefix a previous run when a page already starts at the next run boundary", () => {
  const { index, append } = fixture();
  append({ type: "custom", customType: "zpi.run", data: { phase: "start", runId: "first", text: "first" } });
  append({
    type: "custom",
    customType: "zpi.run",
    data: { phase: "end", runId: "first", status: "completed" },
  });
  append({
    type: "custom",
    customType: "zpi.run",
    data: { phase: "start", runId: "second", text: "x".repeat(2100000) },
  });
  expect(restoreView("test", "", index.page().entries).runs.map((run) => run.runId)).toEqual(["second"]);
});

it("repeated rewrites keep a stable locator and preserve the transcript contents", () => {
  const { index, path, append } = fixture();
  append({ type: "message", message: { role: "user", content: "retained", timestamp: 1 } });
  const original = readHistory(path);
  for (let i = 0; i < 12; i++) {
    const snapshot = index.snapshot();
    const entries = function* () {
      for (const { entry } of index.readRange(1, snapshot.endSeq, snapshot)) yield entry;
    };
    index.replace(index.getHeader(), entries());
    expect(index.path).toBe(path);
  }
  expect(readHistory(path)).toBe(original);
});

it.each([true, false])("imports chunk-spanning UTF-8 records (newline=%s)", async (newline) => {
  const { db, path } = legacyFixture();
  const content = "汉🙂".repeat(180000);
  const entries = [content, "tail"].map((text, i) => ({
    id: "e" + i,
    parentId: i ? "e0" : null,
    seq: i + 1,
    type: "message",
    timestamp: new Date(1).toISOString(),
    message: { role: "user", content: text, timestamp: i },
  }));
  appendFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + (newline ? "\n" : ""));
  const before = readFileSync(path);
  const rebuilt = new HistoryIndex(path, db);
  await rebuilt.load();
  expect(Array.from(rebuilt.readRange(1, 2, rebuilt.snapshot()), (r) => r.entry)).toMatchObject(
    entries.map(({ seq, ...entry }) => entry),
  );
  expect(readFileSync(path)).toEqual(before);
});
it.each([true, false])("preserves oversized migration input (newline=%s)", async (newline) => {
  const { db, path } = legacyFixture();
  appendFileSync(path, JSON.stringify({ text: "x".repeat(maxSessionEntryBytes) }) + (newline ? "\n" : ""));
  const original = readFileSync(path);
  await expect(new HistoryIndex(path, db).load()).rejects.toThrow(/大小限制|8 MiB/);
  expect(readFileSync(path).equals(original)).toBe(true);
});
it("reads indexed batches without per-entry SQL lookups and still validates record identities", () => {
  const { db, index, append } = fixture();
  for (let n = 1; n <= 130; n++)
    append({ type: "message", message: { role: "user", content: `message ${n}`, timestamp: n } });
  const snapshot = index.snapshot();
  const prepare = vi.spyOn(db, "prepare");
  const lookup = vi.spyOn(SqliteTranscriptStore.prototype, "readEntryById");
  try {
    expect([...index.readRange(1, 130, snapshot, ["message"])].map(({ seq }) => seq)).toEqual(
      Array.from({ length: 130 }, (_, n) => n + 1),
    );
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledOnce();
    lookup.mockClear();
    prepare.mockClear();
    expect([...index.readReverse(snapshot)].map(({ seq }) => seq)).toEqual(
      Array.from({ length: 130 }, (_, n) => 130 - n),
    );
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledOnce();
    lookup.mockClear();
    prepare.mockClear();
    for (const entry of index.readRange(1, 130, snapshot)) {
      expect(entry.seq).toBe(1);
      break;
    }
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockClear();
    lookup.mockClear();
    expect(index.page().entries).toHaveLength(130);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
    lookup.mockRestore();
  }
  db.exec("UPDATE transcript_entries SET entry_id='wrong-id' WHERE seq=130");
  expect(() => [...index.readRange(130, 130, snapshot)]).toThrow(/boundary mismatch/);
  expect(() => index.readReverse(snapshot)[Symbol.iterator]().next()).toThrow(/boundary mismatch/);
});

it("rejects prefetched entries when another writer replaces the session between iterator reads", async () => {
  const { index, append, db } = fixture();
  for (const content of ["one", "two", "three", "four"])
    append({ type: "message", message: { role: "user", content, timestamp: 1 } });
  const iterator = index.readRange(1, 4, index.snapshot())[Symbol.iterator]();
  expect(iterator.next().value?.seq).toBe(1);
  expect(iterator.next().value?.seq).toBe(2);
  const writer = new HistoryIndex(index.path, db);
  try {
    await writer.load();
    writer.replace(writer.getHeader(), []);
    expect(() => iterator.next()).toThrow(/Stale/);
  } finally {
    writer.close();
  }
});

it("persists and replays microcompact facts through the indexed transcript without changing raw tool results", async () => {
  const { index, append, path } = fixture();
  append({
    type: "message",
    message: {
      ...emptyAssistant(fakeModel("")),
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "read", name: "read", arguments: {} }],
    },
  });
  append({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      content: [{ type: "text", text: "original result" }],
      isError: false,
      timestamp: 0,
    },
  });
  append({
    type: "microcompact",
    data: {
      trigger: "time_based",
      strategy: "local_tool_result_clear",
      preMicrocompactTokenCount: 1000,
      postMicrocompactTokenCount: 100,
      tokensSaved: 900,
      clearedMessageCount: 1,
      clearedToolCallIds: ["read"],
      keptToolCallIds: [],
    },
  });
  const { SessionManager } = await import("@zpi-dev/coding-agent");
  const manager = SessionManager.fromStore(index);
  expect(manager.buildSessionContext().messages[1].content).toEqual([
    { type: "text", text: "[Old tool result content cleared]" },
  ]);
  expect(manager.getMicrocompactClearedIds()).toEqual(["read"]);
  const records = readHistory(path)
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));
  expect(records[1].message.content).toEqual([{ type: "text", text: "original result" }]);
  expect(records[2].type).toBe("microcompact");
});
