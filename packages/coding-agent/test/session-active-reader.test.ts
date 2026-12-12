import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant, normalizeContext } from "@zpi-dev/ai";
import { SessionManager, SqliteTranscriptStore, sessionDatabase } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { copySession, storedRows } from "./helpers/session-database.ts";
import { directory } from "./helpers/session-fixture.ts";

async function liveStep() {
  const cwd = await directory();
  const writer = SessionManager.create(cwd, cwd);
  writer.appendMessage({ role: "user", content: "start", timestamp: 1 });
  writer.admitInput({ role: "user", content: "queued", timestamp: 2, inputId: "queued" }, "queue");
  const model = fakeModel("");
  await writer.beginAssistantStep(emptyAssistant(model));
  return { cwd, writer, model };
}

it("keeps a live reader from mutating native steps, compaction, request snapshots and admitted input", async () => {
  const { writer, model } = await liveStep();
  const before = storedRows(writer);
  const reader = SessionManager.open(writer.getSessionFile() as string);
  expect(reader.buildSessionContext().messages).toMatchObject([{ role: "user", content: "start" }]);
  expect
    .soft(() =>
      reader.admitInput({ role: "user", inputId: "other", content: "other", timestamp: 3 }, "guide"),
    )
    .toThrow(/active writer/i);
  expect.soft(() => reader.settleInputs(["queued"], "discarded")).toThrow(/active writer/i);
  await expect
    .soft(reader.prepareRequest(model, normalizeContext({ messages: [] })))
    .rejects.toThrow(/active writer/i);
  await expect.soft(reader.beginCompaction("other", "manual")).rejects.toThrow(/active writer/i);
  await expect.soft(reader.beginAssistantStep(emptyAssistant(model))).rejects.toThrow(/active writer/i);
  expect.soft(() => reader.appendModelChange("other", "other")).toThrow(/active writer/i);
  expect(storedRows(writer)).toEqual(before);
  writer.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "finished" }] });
  expect(storedRows(writer)[4]).toMatchObject([{ id: "queued", status: "admitted" }]);
  writer.settleInputs(["queued"], "cancelled");
  expect(storedRows(writer)[4]).toMatchObject([{ id: "queued", status: "cancelled" }]);
});

it.each(["early", "without recovery", "shared store"])(
  "protects an active turn from a second manager (%s)",
  async (mode) => {
    const cwd = await directory();
    const initial = SessionManager.create(cwd, cwd);
    const path = initial.getDatabasePath() as string;
    const id = initial.getSessionId();
    const store = new SqliteTranscriptStore(sessionDatabase(path), id, path);
    const writer = SessionManager.fromStore(store);
    const model = fakeModel("");
    const input = { role: "user" as const, content: "start", timestamp: 1 };
    writer.appendMessage(input);
    const early = mode === "shared store" ? SessionManager.fromStore(store) : initial;
    writer.admitInput({ ...input, inputId: "queued" }, "queue");
    await writer.beginAssistantStep(emptyAssistant(model));
    const reader = mode === "without recovery" ? SessionManager.openById(path, id, false) : early;
    const before = storedRows(writer);
    expect(reader.buildSessionContext().messages).toEqual([input]);
    expect(() => reader.discardResumedInputs()).toThrow(/active writer/i);
    expect(() => reader.appendMessage({ ...input, content: "second" })).toThrow(/active writer/i);
    expect(storedRows(writer)).toEqual(before);
    writer.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "finished" }] });
    expect(writer.buildSessionContext().messages).toMatchObject([input, { role: "assistant" }]);
  },
);

it("allows desktop queue updates and the original manager's tools while streaming", async () => {
  const { writer, model } = await liveStep();
  const file = writer.getDatabasePath() as string;
  const other = new DatabaseSync(file);
  try {
    const ledger = new SqliteTranscriptStore(other, writer.getSessionId(), file);
    const input = { role: "user" as const, content: "later", timestamp: 3 };
    ledger.admitInput({ ...input, inputId: "desktop" }, "queue");
    ledger.settleInputs(["desktop"], "discarded", "queue_removed");
    writer.admitInput({ ...input, inputId: "guide" }, "guide");
    writer.settleInputs(["guide"], "cancelled");
    const call = { type: "toolCall" as const, id: "read", name: "read", arguments: {} };
    const result = {
      role: "toolResult" as const,
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text" as const, text: "ok" }],
      isError: false,
      timestamp: 4,
    };
    await writer.startAssistantTool(call, 0);
    await writer.settleAssistantTool(result);
    writer.appendMessage({ ...emptyAssistant(model), content: [call], stopReason: "toolUse" });
    await writer.appendMessageAsync(result);
    expect(writer.buildSessionContext().messages).toMatchObject([
      { role: "user" },
      { content: [call] },
      result,
    ]);
    expect(storedRows(writer)[4]).toMatchObject([
      { id: "queued", status: "admitted" },
      { id: "desktop", status: "discarded" },
      { id: "guide", status: "cancelled" },
    ]);
    expect(JSON.stringify(storedRows(writer))).not.toContain("zpi/pending_write");
  } finally {
    other.close();
  }
});

it("protects a live transcript from queued appends and replacements requested before streaming", async () => {
  const cwd = await directory();
  const writer = SessionManager.create(cwd, cwd);
  writer.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  const reader = SessionManager.open(writer.getSessionFile() as string);
  const pending = reader.replaceEntriesAsync([]);
  const append = reader.appendCustomEntryAsync("other");
  await writer.beginAssistantStep(emptyAssistant(fakeModel("")));
  await expect(pending).rejects.toThrow(/active writer/i);
  await expect(append).rejects.toThrow(/active writer/i);
  expect(() => reader.replaceEntries([])).toThrow(/active writer/i);
  writer.appendMessage({ ...emptyAssistant(fakeModel("")), content: [{ type: "text", text: "finished" }] });
  expect(writer.buildSessionContext().messages).toMatchObject([
    { content: "retained" },
    { role: "assistant" },
  ]);
});

it.each(["user", "assistant"])(
  "lets the original writer settle its queue after failed %s publication",
  async (role) => {
    const cwd = await directory();
    const writer = SessionManager.create(cwd, cwd);
    const input = { role: "user" as const, content: "retained", timestamp: 1 };
    writer.appendMessage(input);
    writer.admitInput({ ...input, inputId: "queued" }, "queue");
    const reader = SessionManager.open(writer.getSessionFile() as string);
    const db = sessionDatabase(writer.getDatabasePath() as string);
    const assistant = emptyAssistant(fakeModel(""));
    await writer.beginCompaction("current", "manual");
    if (role === "assistant") await writer.beginAssistantStep(assistant);
    db.exec(`create temp trigger fail_publish before insert on session_entry
    when new.type='zpi/transcript/message' begin select raise(abort,'failed publication'); end`);
    expect(() => writer.appendMessage(role === "user" ? input : assistant)).toThrow(/failed publication/);
    expect(() => reader.discardResumedInputs()).toThrow(/active writer/i);
    writer.settleInputs(["queued"], "cancelled");
    expect(storedRows(writer)[4]).toMatchObject([{ id: "queued", status: "cancelled" }]);
    await writer.failCompaction("current", "cancelled");
    expect(db.prepare("select 1 from session_entry where type='zpi/compacting'").get()).toBeUndefined();
    await expect(writer.flushAsync()).rejects.toThrow(/failed publication/);
  },
);

it("rejects a duplicate native step without stranding the original writer", async () => {
  const { writer, model } = await liveStep();
  const before = storedRows(writer);
  await expect(writer.beginAssistantStep(emptyAssistant(model))).rejects.toThrow(/active writer/i);
  expect(storedRows(writer)).toEqual(before);
  writer.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "finished" }] });
  expect(JSON.stringify(storedRows(writer))).not.toContain("zpi/pending_write");
});

it("refuses a native replacement until compaction has settled", async () => {
  const cwd = await directory();
  const writer = SessionManager.create(cwd, cwd);
  writer.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  await writer.beginCompaction("compact", "manual");
  const before = storedRows(writer);
  expect(() => writer.replaceEntries([])).toThrow(/active writer/i);
  expect(storedRows(writer)).toEqual(before);
  await writer.failCompaction("compact", "cancelled");
  writer.replaceEntries([]);
  expect(writer.getEntries()).toEqual([]);
});

it.each([false, true])(
  "recovers a copied compaction without ending the source operation (legacy marker=%s)",
  async (legacy) => {
    const cwd = await directory();
    const writer = SessionManager.create(cwd, cwd);
    const original = { role: "user" as const, content: "retained", timestamp: 1 };
    const kept = writer.appendMessage(original);
    await writer.beginCompaction("compact", "manual");
    const db = sessionDatabase(writer.getDatabasePath() as string);
    if (legacy)
      db.exec("update session_entry set data=json_remove(data,'$.fileId') where type='zpi/compacting'");
    const before = storedRows(writer);
    const path = join(cwd, "snapshot.sqlite");
    const copy = copySession(writer, path);
    const snapshot = sessionDatabase(path);
    const status = (source: DatabaseSync) =>
      source
        .prepare(`select data->>'$.timelineStatus' as status from part
        where data->>'$.operationId'='compact' and data->>'$.type'='compaction'`)
        .get()?.status;
    try {
      if (legacy) {
        expect(status(snapshot)).toBe("started");
        expect(() => copy.replaceEntries([])).toThrow(/active writer/i);
        snapshot.exec(
          "update session_entry set data=json_set(data,'$.ownerPid',2147483647) where type='zpi/compacting'",
        );
        SessionManager.openById(path, writer.getSessionId());
      }
      expect(status(snapshot)).toBe("interrupted");
      const recovered = storedRows(copy);
      const reopened = SessionManager.openById(path, writer.getSessionId());
      expect(storedRows(reopened)).toEqual(recovered);
      await reopened.replaceEntriesAsync(reopened.iterateEntries());
      expect(reopened.buildSessionContext().messages).toEqual([original]);
      const reader = SessionManager.open(writer.getSessionFile() as string);
      expect(() => reader.replaceEntries([])).toThrow(/active writer/i);
      expect(storedRows(writer)).toEqual(before);
      writer.appendCompaction("summary", kept);
      expect(status(db)).toBe("completed");
      expect(writer.getEntries().at(-1)).toMatchObject({ type: "compaction", summary: "summary" });
    } finally {
      snapshot.close();
      db.close();
    }
  },
);

it.each([
  "append",
  "multipart",
  "custom",
  "replace",
  "resume",
  "start",
  "admit",
  "compact",
  "snapshot",
] as const)(
  "checks ownership inside the first %s transaction when another connection gains the write lock first",
  async (operation) => {
    const cwd = await directory();
    const writer = SessionManager.create(cwd, cwd);
    const file = writer.getDatabasePath() as string;
    const model = fakeModel("");
    const input = { role: "user" as const, content: "retained", timestamp: 1 };
    writer.appendMessage(input);
    writer.admitInput({ ...input, inputId: "queued" }, "queue");
    const other = new DatabaseSync(file);
    try {
      const reader = SessionManager.fromStore(new SqliteTranscriptStore(other, writer.getSessionId(), file));
      const exec = other.exec.bind(other);
      let started: Promise<void> | undefined;
      let before: ReturnType<typeof storedRows> | undefined;
      other.exec = (sql) => {
        if (!started && sql === "begin immediate") {
          started = writer.beginAssistantStep(emptyAssistant(model));
          before = storedRows(writer);
        }
        exec(sql);
      };
      const attempts = {
        append: () => reader.appendMessage(input),
        multipart: () => reader.appendMessage({ ...input, content: [{ type: "text", text: "second" }] }),
        custom: () => reader.appendCustomEntry("late"),
        replace: () => reader.replaceEntries([]),
        resume: () => reader.discardResumedInputs(),
        start: () => reader.beginAssistantStep(emptyAssistant(model)),
        admit: () => reader.admitInput({ ...input, inputId: "other" }, "guide"),
        compact: () => reader.beginCompaction("other", "manual"),
        snapshot: () => reader.prepareRequest(model, normalizeContext({ messages: [] })),
      };
      await expect(async () => attempts[operation]()).rejects.toThrow(/active writer/i);
      expect(started).toBeDefined();
      await started;
      expect(storedRows(writer)).toEqual(before);
      writer.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "finished" }] });
      expect(writer.buildSessionContext().messages).toMatchObject([input, { role: "assistant" }]);
    } finally {
      other.close();
    }
  },
);

it("retains the native PID check for legacy scalar markers until the writer exits", async () => {
  const { writer } = await liveStep();
  const file = writer.getSessionFile() as string;
  const db = new DatabaseSync(writer.getDatabasePath() as string);
  try {
    db.exec("update session_entry set data=json_quote(data->>'$.messageId') where type='zpi/pending_write'");
    const before = storedRows(writer);
    expect(() => SessionManager.open(file).settleInputs(["queued"], "discarded")).toThrow(/active writer/i);
    expect(storedRows(writer)).toEqual(before);
    db.exec(
      "update message set data=json_set(data,'$.zpi.writingPid',2147483647) where data->>'$.zpi.writingPid' is not null",
    );
    expect(SessionManager.open(file).buildSessionContext().messages).toMatchObject([
      { role: "user" },
      { role: "assistant", stopReason: "aborted" },
    ]);
    expect(db.prepare("select 1 from session_entry where type='zpi/pending_write'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it("recovers an unpublished user message in a copy taken while the original writer is publishing it", async () => {
  const cwd = await directory();
  const writer = SessionManager.create(cwd, cwd);
  const db = sessionDatabase(writer.getDatabasePath() as string);
  const destination = join(cwd, "snapshot.sqlite");
  let copy: SessionManager | undefined;
  try {
    db.function("take_copy", () => {
      copy = copySession(writer, destination);
      return null;
    });
    db.exec(`create temp trigger snapshot_user before insert on session_entry
    when new.type='zpi/transcript/message' begin select take_copy(); end`);
    const user = { role: "user" as const, content: "saved", timestamp: 1 };
    writer.appendMessage(user);
    expect(writer.buildSessionContext().messages).toEqual([user]);
    expect(copy?.buildSessionContext().messages).toEqual([user]);
    const reopened = SessionManager.openById(destination, writer.getSessionId());
    expect(reopened.buildSessionContext().messages).toEqual([user]);
    expect(JSON.stringify(storedRows(reopened))).not.toContain("zpi/pending_write");
    reopened.appendMessage({ ...user, content: "copy only" });
    expect(writer.buildSessionContext().messages).toEqual([user]);
  } finally {
    db.close();
  }
});

it.each([false, true])(
  "recovers a copy taken before the first tool journal (native tool started=%s)",
  async (started) => {
    const { cwd, writer } = await liveStep();
    if (started)
      await writer.startAssistantTool({ type: "toolCall", id: "read", name: "read", arguments: {} }, 0);
    const before = storedRows(writer);
    const copy = copySession(writer, join(cwd, "snapshot.sqlite"));
    const messages = copy.buildSessionContext().messages;
    expect(messages[1]).toMatchObject({ role: "assistant" });
    if (started)
      expect(messages[2]).toMatchObject({
        role: "toolResult",
        toolCallId: "read",
        details: { reason: "unknown_execution_state" },
      });
    expect(messages).toHaveLength(started ? 3 : 2);
    expect(JSON.stringify(storedRows(copy))).not.toContain("zpi/pending_write");
    expect(storedRows(writer)).toEqual(before);
  },
);
