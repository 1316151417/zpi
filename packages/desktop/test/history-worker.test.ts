import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { emptyAssistant } from "@zpi-dev/ai";
import { type SessionEntry, SessionManager, SqliteTranscriptStore } from "@zpi-dev/coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { HistoryStorage } from "../src/main/history-storage.ts";
import { isolatedHistory, readHistory } from "./helpers/history-reader.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-history-worker-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const storage = new HistoryStorage(join(dir, "history.sqlite"));
  cleanup.push(() => storage.close());
  const onReplaced = vi.fn();
  const index = await storage.open(join(dir, "task.jsonl"), onReplaced, {
    type: "session",
    version: 2,
    format: "zpi",
    id: "task",
    cwd: dir,
    timestamp: new Date().toISOString(),
  });
  const manager = SessionManager.fromStore(index);
  return { dir, storage, index, manager, onReplaced };
}
function entry(id: string, parentId: string | null = null): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: id, timestamp: 1 },
  };
}

it.each(["direct", "worker"])("records the actual compaction boundary through the %s index", async (mode) => {
  const { storage, index } = await fixture();
  const target = mode === "worker" ? index : isolatedHistory(index.path);
  if (target !== index) await target.load();
  const manager = SessionManager.fromStore(target);
  const db = new DatabaseSync(storage.sessionDatabase, { readOnly: true });
  cleanup.push(() => db.close());
  for (const [trigger, midTurn, phase] of [
    ["auto", true, "mid_turn"],
    ["auto", false, "pre_request"],
    ["manual", true, "standalone_turn"],
    ["reactive", true, "reactive"],
  ] as const) {
    const id = `compact-${phase}`;
    await manager.beginCompaction(id, trigger, midTurn);
    const phases = () =>
      db
        .prepare(`select data->>'$.type' as type, data->>'$.trigger' as trigger, data->>'$.phase' as phase
        from part where session_id='task' and data->>'$.operationId'=? order by type`)
        .all(id);
    const expected = [
      { type: "compaction", trigger, phase },
      { type: "timeline", trigger, phase },
    ];
    expect(phases()).toEqual(expected);
    await manager.failCompaction(id, "interrupted");
    expect(phases()).toEqual(expected);
  }
});

it("stops long history searches at four snippets and rejects results across a replacement", async () => {
  const { storage, index, dir } = await fixture();
  for (let i = 0; i < 4; i++) {
    await index.appendAsync({
      ...entry(`m${i}`, i ? `m${i - 1}` : null),
      type: "message",
      message: {
        ...emptyAssistant(fakeModel("")),
        content: [{ type: "text", text: `match-${i} ${".".repeat(525_000)}` }],
      },
    });
  }
  const request = vi.spyOn(storage, "request");
  const find = () => storage.searchLongHistory(index.path, "match", () => false);
  expect((await find()).map((item) => item.matchAfter?.trim())).toEqual(
    [0, 1, 2, 3].map((i) => `-${i} ${".".repeat(69)}`),
  );
  expect(request.mock.calls.filter(([command]) => command.type === "search")).toHaveLength(2);
  // Simulate a replacement committed between reading the version and receiving the results.
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  cleanup.push(() => db.close());
  const pending = find();
  db.prepare("UPDATE transcript_state SET generation='new' WHERE path=?").run(index.key);
  expect(await pending).toEqual([]);
});

it("keeps main metadata and timers responsive while durable history acknowledgement is blocked", async () => {
  const { dir, index, manager } = await fixture();
  const lock = new DatabaseSync(join(dir, "history.sqlite"));
  const state = new DatabaseSync(join(dir, "state.sqlite"));
  cleanup.push(() => {
    lock.close();
    state.close();
  });
  state.exec("CREATE TABLE metadata(value INTEGER)");
  const published = vi.fn();
  manager.subscribeEntries(published);
  const before = index.snapshot();
  lock.exec("BEGIN IMMEDIATE");
  const pending = manager.appendMessageAsync({ role: "user", content: "durable", timestamp: 1 });
  try {
    await delay(50);
    // A separate database avoids transferring the worker's writer lock back to main.
    state.prepare("INSERT INTO metadata VALUES (?)").run(42);
    expect(state.prepare("SELECT value FROM metadata").get()?.value).toBe(42);
    expect(index.snapshot()).toEqual(before);
    expect(published).not.toHaveBeenCalled();
  } finally {
    lock.exec("ROLLBACK");
  }
  await pending;
  expect(index.snapshot().endSeq).toBe(1);
  expect(published).toHaveBeenCalledOnce();
  expect(readHistory(index.path)).toContain("durable");
  expect(index.getTail(index.snapshot())?.entry).toMatchObject({ message: { content: "durable" } });
});

it("serializes concurrent appends and publishes only a complete durable parent chain", async () => {
  const { storage, index, manager } = await fixture();
  const ids = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      manager.appendMessageAsync({ role: "user", content: `message ${i}`, timestamp: i }),
    ),
  );
  await manager.flushAsync();
  const reopened = await storage.open(index.path);
  const entries = [...reopened.readRange(1, 40, reopened.snapshot())].map(({ entry }) => entry);
  expect(entries.map((entry) => entry.id)).toEqual(ids);
  expect(entries.map((entry) => entry.parentId)).toEqual([null, ...ids.slice(0, -1)]);
});

it("drains an acknowledged write request posted immediately before shutdown", async () => {
  const { storage, index } = await fixture();
  const saved = storage.request({ type: "append", path: index.path, entry: entry("last write") });
  await Promise.all([saved, storage.close()]);
  expect(readHistory(index.path)).toContain("last write");
});

it("does not pin a stale read transaction when checking the latest run before replacement", async () => {
  const { index, manager } = await fixture();
  await manager.appendCustomEntryAsync("zpi.run", { phase: "start", runId: "old", text: "old" });
  expect(index.latestRun()?.runId).toBe("old");
  await manager.replaceEntriesAsync([]);
  await manager.appendMessageAsync({ role: "user", content: "replacement", timestamp: 2 });
  expect(manager.buildSessionContext().messages).toMatchObject([{ content: "replacement" }]);
  expect(index.db.prepare("SELECT seq FROM transcript_state WHERE path=?").get(index.key)?.seq).toBe(1);
});

it("orders a concurrent append after bulk replacement in the same manager", async () => {
  const { index, manager } = await fixture();
  const replacement = manager.replaceEntriesAsync([entry("replacement")]);
  const append = manager.appendMessageAsync({ role: "user", content: "after replacement", timestamp: 2 });
  await Promise.all([replacement, append]);
  expect(index.snapshot().endSeq).toBe(2);
  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "replacement" },
    { content: "after replacement" },
  ]);
});

it("retains durable bytes after an index failure and recovers them once without accepting later writes", async () => {
  const { dir, storage, index, manager } = await fixture();
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  cleanup.push(() => db.close());
  db.exec(
    "CREATE TRIGGER fail_append BEFORE INSERT ON transcript_entries BEGIN SELECT RAISE(ABORT,'index full'); END",
  );
  await expect(
    manager.appendMessageAsync({ role: "user", content: "saved once", timestamp: 1 }),
  ).rejects.toThrow("index full");
  expect(index.snapshot().endSeq).toBe(0);
  await expect(
    manager.appendMessageAsync({ role: "user", content: "never saved", timestamp: 2 }),
  ).rejects.toThrow("index full");
  db.exec("DROP TRIGGER fail_append");
  const recovered = await storage.open(index.path);
  expect(recovered.snapshot().endSeq).toBe(1);
  expect(readHistory(index.path)).not.toContain("never saved");
  expect(recovered.getTail(recovered.snapshot())?.entry).toMatchObject({
    message: { content: "saved once" },
  });
});

it("retries cache cleanup atomically, including index-only generation remnants", async () => {
  const { dir, storage, index, manager } = await fixture();
  await manager.appendMessageAsync({ role: "user", content: "delete", timestamp: 1 });
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  cleanup.push(() => db.close());
  const orphan = "task.generation-11111111-1111-1111-1111-111111111111.jsonl";
  db.prepare("INSERT INTO transcript_search VALUES (?,?,?,?)").run(orphan, 1, "r", "orphan");
  db.exec(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON transcript_entries BEGIN SELECT RAISE(ABORT,'cleanup failed'); END",
  );
  await expect(storage.forgetTask("task")).rejects.toThrow("cleanup failed");
  expect(index.db.prepare("SELECT COUNT(*) AS n FROM transcript_state").get()?.n).toBe(1);
  db.exec("DROP TRIGGER fail_delete");
  await storage.forgetTask("task");
  expect(index.db.prepare("SELECT COUNT(*) AS n FROM transcript_state").get()?.n).toBe(0);
  expect(index.db.prepare("SELECT COUNT(*) AS n FROM transcript_search").get()?.n).toBe(0);
});

it("publishes a bulk generation only after completion and closes an abandoned source", async () => {
  const { index, manager, storage, onReplaced } = await fixture();
  await manager.appendMessageAsync({ role: "user", content: "old", timestamp: 1 });
  const oldPath = index.path,
    before = readHistory(oldPath);
  const requests = vi.spyOn(storage, "request");
  let finalized = false;
  function* broken() {
    try {
      yield entry("first");
      throw new Error("source failed");
    } finally {
      finalized = true;
    }
  }
  await expect(manager.replaceEntriesAsync(broken())).rejects.toThrow("source failed");
  expect(finalized).toBe(true);
  expect(index.path).toBe(oldPath);
  expect(readHistory(oldPath)).toEqual(before);
  expect(requests).not.toHaveBeenCalled();
  expect(onReplaced).not.toHaveBeenCalled();
  await manager.replaceEntriesAsync([entry("first"), entry("second", "first")]);
  expect(requests).toHaveBeenCalledTimes(1);
  const [command] = requests.mock.calls[0];
  expect(command.type).toBe("replace");
  if (command.type === "replace") expect(existsSync(dirname(command.spool))).toBe(false);
  expect(onReplaced).toHaveBeenCalledExactlyOnceWith(oldPath, index.getHeader());
  expect(index.path).toBe(oldPath);
  expect(index.snapshot().endSeq).toBe(2);
  expect(manager.buildSessionContext().messages).toMatchObject([{ content: "first" }, { content: "second" }]);
  expect(readHistory(oldPath)).not.toEqual(before);
});

it("removes the replacement spool after worker exit, preserves the old history, and closes idempotently", async () => {
  const { storage, index, manager } = await fixture();
  await manager.appendMessageAsync({ role: "user", content: "old history", timestamp: 1 });
  const before = readHistory(index.path);
  const lock = new DatabaseSync(storage.sessionDatabase);
  cleanup.push(() => lock.close());
  lock.exec("BEGIN IMMEDIATE");
  const worker = (storage as unknown as { worker: Worker }).worker;
  const requests = vi.spyOn(storage, "request");
  const result = manager.replaceEntriesAsync([entry("pending")]).catch((error: unknown) => error);
  await vi.waitFor(() => expect(requests).toHaveBeenCalledOnce());
  const [command] = requests.mock.calls[0];
  expect(command.type).toBe("replace");
  if (command.type !== "replace") throw new Error("Missing replacement spool");
  expect(existsSync(command.spool)).toBe(true);
  const termination = worker.terminate();
  lock.exec("ROLLBACK");
  await termination;
  expect(await result).toBeInstanceOf(Error);
  expect(existsSync(dirname(command.spool))).toBe(false);
  expect(readHistory(index.path)).toEqual(before);
  await expect(storage.open(index.path)).rejects.toThrow("History worker exited");
  await expect(storage.close()).rejects.toThrow("History worker exited");
  await storage.close();
});

it.each([
  ["fork", "forkAssistant"],
  ["selection_side_chat", "createSelectionSideSession"],
] as const)(
  "replays a durable %s acknowledgement after restart without copying the history again",
  async (taskType, resultType) => {
    const { dir, storage, index } = await fixture();
    const childId = "child";
    const header = { ...index.getHeader(), id: childId };
    await index.appendAsync(entry("source"));
    const { source } = await index.prepareForkAsync(index.snapshot(), taskType);
    const fork = { source, parentId: "task", commandId: "retry" };
    const child = await storage.open("", undefined, header, fork.parentId, taskType, fork);
    expect(child.snapshot().endSeq).toBe(1);
    const messageId = child.getTail(child.snapshot())?.entry.id;
    await storage.close();
    source.snapshot.generation = "discarded-generation";

    const restarted = new HistoryStorage(join(dir, "history.sqlite"));
    cleanup.push(() => restarted.close());
    const replayed = await restarted.open("", undefined, header, fork.parentId, taskType, fork);
    expect(replayed.snapshot().endSeq).toBe(1);
    expect(replayed.getTail(replayed.snapshot())?.entry.id).toBe(messageId);
    const db = new DatabaseSync(restarted.sessionDatabase, { readOnly: true });
    try {
      const facts = db
        .prepare("select data from session_entry where session_id=? and type='v4/command_fact'")
        .all(fork.parentId);
      expect(facts).toHaveLength(1);
      expect(JSON.parse(String(facts[0]?.data)).ack.result).toEqual({ type: resultType, sessionId: childId });
    } finally {
      db.close();
    }
  },
);

it("retains inherited usage without indexing the assistant body and clears it at a local compaction", async () => {
  const { storage, index, manager } = await fixture();
  const answer = emptyAssistant(fakeModel(""));
  answer.content = [{ type: "text", text: "parent-only answer" }];
  answer.usageAvailable = answer.cacheUsageAvailable = true;
  answer.usage = { ...answer.usage, input: 10, cacheRead: 90, totalTokens: 100 };
  await manager.appendMessageAsync(answer);
  await manager.appendMessageAsync(answer);
  const { source } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  const child = await storage.open(
    "",
    undefined,
    { ...index.getHeader(), id: "child" },
    "task",
    "selection_side_chat",
    { source, parentId: "task", commandId: "fork", userNote: "guard" },
  );
  const reopened = await storage.open(child.path);
  expect(reopened.data).toMatchObject({ cacheRead: 180, cacheInput: 200 });
  expect(reopened.getState().usage).toMatchObject({ message: { content: [], usage: answer.usage } });
  expect(reopened.searchIndexText()).toBe("");
  const inherited = reopened.readRange(1, 3, reopened.snapshot());
  const first = inherited.next().value;
  if (!first) throw new Error("Missing inherited answer");
  const local = SessionManager.fromStore(reopened);
  await local.appendCompactionAsync("local summary", first.entry.id);
  expect(reopened.getState().usage).toBeUndefined();
  expect(reopened.data.cacheInput).toBe(0);
  await local.replaceEntriesAsync(local.iterateEntries());
  expect(() => inherited.next()).toThrow(/Stale/);
});

it("repairs only the local projection of a side chat and leaves a healthy reopen read-only", async () => {
  const { storage, index, dir } = await fixture();
  await index.appendAsync(entry("parent"));
  const { source } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  const child = await storage.open(
    "",
    undefined,
    { ...index.getHeader(), id: "child" },
    "task",
    "selection_side_chat",
    { source, parentId: "task", commandId: "fork" },
  );
  const parent = child.getTail(child.snapshot())?.entry.id;
  if (!parent) throw new Error("Missing shared prefix");
  await child.appendAsync(entry("local", parent));
  await child.appendAsync(entry("next", "local"));
  const before = child.page();
  expect(before.entries.map((row) => row.id)).toEqual(["local", "next"]);
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  cleanup.push(() => db.close());
  db.prepare("delete from transcript_entries where path=? and entry_id='local'").run(child.key);
  await child.load();
  expect(child.page()).toEqual(before);
  expect([...child.readRange(1, 3, child.snapshot())].map((row) => row.entry.id)).toEqual([
    parent,
    "local",
    "next",
  ]);
  expect([...child.readReverse(child.snapshot())].map((row) => row.entry.id)).toEqual(["next", "local"]);
  expect(index.page().entries.map((row) => row.id)).toEqual(["parent"]);
  db.exec(
    "create trigger reject_rebuild before delete on transcript_entries begin select raise(abort,'unnecessary rebuild'); end",
  );
  await child.load();
  expect(child.page()).toEqual(before);
});

it("pins only the selected prefix and rolls back a failed child creation", async () => {
  const { storage, index } = await fixture();
  const body = "private payload ".repeat(20_000);
  await index.appendAsync({
    ...entry("first"),
    type: "message",
    message: { role: "user", timestamp: 1, content: body },
  });
  const { source } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  await index.appendAsync(entry("excluded", "first"));
  const db = new DatabaseSync(storage.sessionDatabase);
  cleanup.push(() => db.close());
  db.exec(`update part set data=json_set(data,'$.legacy',json('{"unknown":null}'));
    create trigger reject_child before insert on session_entry
    when new.session_id='child' and new.type='zpi/transcript/message'
    begin select raise(abort,'interrupted copy'); end`);
  const make = () =>
    storage.open("", undefined, { ...index.getHeader(), id: "child" }, "task", "selection_side_chat", {
      source,
      parentId: "task",
      commandId: "atomic",
      userNote: "boundary",
    });
  await expect(make()).rejects.toThrow("interrupted copy");
  for (const table of ["session", "message", "part", "session_entry"]) {
    const key = table === "session" ? "id" : "session_id";
    expect(db.prepare(`select count(*) as n from ${table} where ${key}='child'`).get()?.n).toBe(0);
  }
  expect(db.prepare("select count(*) as n from session_entry where type='v4/command_fact'").get()?.n).toBe(0);
  db.exec("drop trigger reject_child");
  const child = await make();
  expect(child.snapshot().endSeq).toBe(2);
  const select =
    db.prepare(`select m.id,m.data->>'$.visibility' as visibility,p.id as part,p.data->>'$.text' as text,
    json_type(p.data,'$.legacy.unknown') as extra from message m join part p on m.id=p.message_id
    where m.session_id=? order by m.sequence`);
  const [original] = select.all("task");
  expect(select.all("child")).toEqual([
    expect.objectContaining({ text: "boundary", visibility: "model-only" }),
  ]);
  expect(original).toMatchObject({ text: body, extra: "null" });
  expect(child.readEntryById("first", child.snapshot())?.entry).toMatchObject({ message: { content: body } });
  expect(child.readEntryById("excluded", child.snapshot())).toBeUndefined();
  expect(original.visibility).toBeNull();
});

it("rejects a replaced generation between file preparation and a side chat commit", async () => {
  const { storage, index, manager } = await fixture();
  await index.appendAsync(entry("old"));
  const { source } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  await manager.replaceEntriesAsync([entry("new")]);
  await expect(
    storage.open("", undefined, { ...index.getHeader(), id: "child" }, "task", "selection_side_chat", {
      source,
      parentId: "task",
      commandId: "stale",
    }),
  ).rejects.toThrow("Stale side chat source");
});

it("shares native tool results while keeping each child at its own published boundary", async () => {
  const { storage, manager, index } = await fixture();
  const db = new DatabaseSync(storage.sessionDatabase, { readOnly: true });
  cleanup.push(() => db.close());
  await manager.appendMessageAsync({ role: "user", content: "inspect", timestamp: 1 });
  const call = {
    type: "toolCall" as const,
    id: "provider-call",
    name: "inspect",
    arguments: { path: "one" },
  };
  await manager.appendMessageAsync({
    ...emptyAssistant(fakeModel("")),
    content: [call],
    stopReason: "toolUse",
  });
  const { source: before } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  const result = {
    role: "toolResult" as const,
    toolName: "inspect",
    toolCallId: call.id,
    isError: false,
    timestamp: 2,
    content: [{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" }],
  };
  await manager.appendMessageAsync(result);
  const { source: after } = await index.prepareForkAsync(index.snapshot(), "selection_side_chat");
  const create = (id: string, source: typeof before) =>
    storage.open("", undefined, { ...index.getHeader(), id }, "task", "selection_side_chat", {
      source,
      parentId: "task",
      commandId: id,
    });
  const [early, complete] = await Promise.all([create("early", before), create("complete", after)]);
  const tool = db.prepare(`select id,message_id,data->>'$.callID' as native,data->>'$.state.status' as status,
    data->>'$.state.attachments[0].id' as attachment,data->>'$.state.attachments[0].messageID' as owner,
    data->>'$.state.attachments[0].sessionID' as session from part where session_id=? and data->>'$.type'='tool'`);
  expect(tool.get("early")).toBeUndefined();
  expect(tool.get("complete")).toBeUndefined();
  const expectedEarly = SessionManager.fromStore(early).buildSessionContext().messages;
  const expectedComplete = SessionManager.fromStore(complete).buildSessionContext().messages;
  expect(expectedEarly).toHaveLength(2);
  expect(expectedComplete).toHaveLength(3);
  const originalTool = tool.get("task");
  // Keep a reader paused on the live parent while another connection archives that generation.
  const reader = new SqliteTranscriptStore(db, "complete", storage.sessionDatabase);
  const cursor = reader.readContextRange(1, reader.snapshot())[Symbol.iterator]();
  const first = cursor.next().value;
  expect(first?.entry.type).toBe("message");
  reader.getStateAt(reader.snapshot());
  await manager.replaceEntriesAsync([entry("replacement")]);
  const rest = Array.from({ [Symbol.iterator]: () => cursor }, (row) => row.entry);
  expect(rest.map((entry) => entry.type === "message" && entry.message)).toEqual(expectedComplete.slice(1));
  expect(db.prepare("select count(*) as n from session where task_type='history_snapshot'").get()?.n).toBe(1);
  expect(SessionManager.fromStore(early).buildSessionContext().messages).toEqual(expectedEarly);
  expect(SessionManager.fromStore(complete).buildSessionContext().messages).toEqual(expectedComplete);
  expect(SessionManager.fromStore(early).buildSessionContext().messages.at(-1)).toMatchObject({
    content: [call],
  });
  expect(complete.getTail(complete.snapshot())?.entry).toMatchObject({ message: result });
  expect(
    db
      .prepare(
        `select data->>'$.metadata.forkOrigin.targetMessageId' as target from session_entry where id=?`,
      )
      .get("v4_command_fact:child:task:complete")?.target,
  ).toBe(originalTool?.message_id);
});

it("rewinds only the latest run atomically and preserves prior promoted message identities", async () => {
  const { index, storage, manager } = await fixture();
  const db = new DatabaseSync(storage.sessionDatabase);
  cleanup.push(() => db.close());
  const user = (inputId: string) => ({ role: "user" as const, content: inputId, timestamp: 1, inputId });
  for (const name of ["keep", "edit"]) {
    await manager.appendCustomEntryAsync("zpi.run", { phase: "start", runId: name, text: name });
    await index.admitInput(user(name), "startNow");
    await manager.appendMessageAsync(user(name));
  }
  // Composer settings and manual titles are desktop state, independent of the edited turn.
  const selection = JSON.stringify({ modelSelection: { providerId: "custom", modelId: "current" } });
  db.prepare(
    "insert into session_entry(id,session_id,type,time_created,time_updated,data) values('task:runtime-model-selection','task','runtime/model_selection',1,1,?)",
  ).run(selection);
  db.exec("update session set title='My task', title_source='custom' where id='task'");
  const snapshot = index.snapshot();
  const retained = db.prepare("select promoted_message_id id from session_input where id='keep'").get()?.id;
  const entries = Array.from(index.readRange(1, 4, snapshot));
  const truncate = () => index.truncateRunAsync(snapshot, entries[2].entry.id, "edit");
  await expect(index.truncateRunAsync(snapshot, entries[0].entry.id, "keep")).rejects.toThrow("Stale run");
  db.exec(
    "create trigger fail_generation before insert on session_entry when new.type='zpi/generation' begin select raise(abort,'generation fault'); end",
  );
  await expect(truncate()).rejects.toThrow("generation fault");
  expect(index.snapshot()).toEqual(snapshot);
  expect(db.prepare("select count(*) n from message").get()?.n).toBe(2);
  db.exec("drop trigger fail_generation");
  await truncate();
  expect(index.snapshot().generation).not.toBe(snapshot.generation);
  expect(
    db.prepare("select data from session_entry where id='task:runtime-model-selection'").get()?.data,
  ).toBe(selection);
  expect(db.prepare("select title from session where id='task'").get()?.title).toBe("My task");
  expect(index.snapshot().endSeq).toBe(2);
  expect(db.prepare("select id from message").get()?.id).toBe(retained);
  expect(
    db.prepare("select status,promoted_message_id from session_input where id='edit'").get(),
  ).toMatchObject({ status: "discarded", promoted_message_id: null });
  expect((await storage.open(index.path)).snapshot()).toEqual(index.snapshot());
  await expect(truncate()).rejects.toThrow("Stale transcript");
});
