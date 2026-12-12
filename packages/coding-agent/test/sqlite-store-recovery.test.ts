import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant, type ToolCall } from "@zpi-dev/ai";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { openSessionDatabase } from "../src/core/session-sqlite/database.ts";
import {
  appendEntry,
  createSession,
  readRange,
  recoverAssistantSteps,
  tailSequence,
} from "../src/core/session-sqlite/entries.ts";
import {
  beginAssistantStep,
  beginCompaction,
  settleAssistantTool,
  startAssistantTool,
  writeMessage,
} from "../src/core/session-sqlite/messages.ts";
import { SqliteTranscriptStore } from "../src/core/sqlite-transcript.ts";
import { storedRows } from "./helpers/session-database.ts";
import { directory } from "./helpers/session-fixture.ts";

it("backs up touched tables before upgrading, rechecks checksums and rolls back on mismatch", async () => {
  const root = await directory();
  const path = join(root, "cli", "db", "db.sqlite");
  const db = openSessionDatabase(path);
  createSession(db, {
    type: "session",
    version: 1,
    format: "zpi",
    id: "owner",
    cwd: root,
    timestamp: new Date().toISOString(),
  });
  db.exec(`drop trigger message_sequence_autofill;
    drop trigger part_sequence_autofill;
    delete from schema_migration where id='0002_zpi_sequence_guards';
    insert into message(id,session_id,time_created,time_updated,data,sequence) values('first','owner',2,2,'{}',5),('missing','owner',1,1,'{}',null);
    insert into part(id,message_id,session_id,time_created,time_updated,data,sequence) values('body','missing','owner',1,1,'{}',null)`);
  db.close();
  const upgraded = openSessionDatabase(path);
  const [name] = readdirSync(join(root, "backup"));
  const backupDirectory = join(root, "backup", name);
  expect(JSON.parse(readFileSync(join(backupDirectory, "backup.json"), "utf8"))).toMatchObject({
    database: "cli",
    version: 2,
    migrations: ["0002_zpi_sequence_guards"],
    tables: [
      { name: "message", rows: 2 },
      { name: "part", rows: 1 },
    ],
  });
  const backup = new DatabaseSync(join(backupDirectory, "tables.sqlite"), { readOnly: true });
  expect(backup.prepare("select sequence from message where id='missing'").get()?.sequence).toBeNull();
  expect(upgraded.prepare("select sequence from message where id='missing'").get()?.sequence).toBe(6);
  expect(upgraded.prepare("select sequence from part where id='body'").get()?.sequence).toBe(0);
  backup.close();
  expect(upgraded.prepare("select count(*) as n from schema_migration").get()?.n).toBe(2);
  upgraded.exec("update schema_migration set checksum='changed' where id='0001_zpi_sessions'");
  upgraded.close();
  expect(() => openSessionDatabase(path)).toThrow("checksum mismatch");
});

it("finishes interrupted tools once across reopen, including a result persisted before publication", async () => {
  const root = await directory();
  const path = join(root, "db.sqlite");
  const sessionId = "recover";
  const db = openSessionDatabase(path);
  const timestamp = new Date().toISOString();
  createSession(db, { type: "session", version: 1, format: "zpi", id: sessionId, cwd: root, timestamp });
  const assistant = emptyAssistant(fakeModel("http://localhost"));
  const calls: ToolCall[] = ["completed", "interrupted"].map((id) => ({
    type: "toolCall",
    id,
    name: "test",
    arguments: { id },
  }));
  const messageId = beginAssistantStep(db, sessionId, assistant);
  appendEntry(
    db,
    sessionId,
    {
      id: "assistant",
      parentId: null,
      type: "message",
      timestamp,
      message: { ...assistant, content: calls, stopReason: "toolUse" },
    },
    messageId,
  );
  for (const [i, call] of calls.entries()) startAssistantTool(db, sessionId, messageId, call, i);
  settleAssistantTool(db, sessionId, messageId, {
    role: "toolResult",
    toolCallId: calls[0].id,
    toolName: "test",
    isError: false,
    timestamp: 100,
    content: [{ type: "text", text: "saved" }],
  });
  expect(
    db.prepare("select count(*) as n from part where json_extract(data,'$.type')='step-finish'").get()?.n,
  ).toBe(0);
  beginCompaction(db, sessionId, "interrupt", "manual");
  // The writer has exited. A dead owner is required; a second reader must leave live work alone.
  recoverAssistantSteps(db, sessionId);
  expect(tailSequence(db, sessionId)).toBe(1);
  db.exec(`update message set data=json_set(data,'$.zpi.toolWriterPid',2147483647) where id=(select id from message where json_type(data,'$.zpi.toolWriterPid') is not null);
    update part set data=json_set(data,'$.zpiResultPid',2147483647) where json_type(data,'$.zpiResultPid') is not null;
    update session_entry set data=json_set(data,'$.ownerPid',2147483647) where type='zpi/compacting'`);
  db.close();
  const reopened = openSessionDatabase(path);
  recoverAssistantSteps(reopened, sessionId);
  expect([...readRange(reopened, sessionId, 2, 3)].map(({ entry }) => entry)).toMatchObject([
    {
      type: "message",
      message: { role: "toolResult", toolCallId: "completed", isError: false, content: [{ text: "saved" }] },
    },
    { type: "message", message: { role: "toolResult", toolCallId: "interrupted", isError: true } },
  ]);
  expect(
    reopened
      .prepare(
        "select json_extract(data,'$.timelineStatus') as status from part where json_extract(data,'$.type')='compaction'",
      )
      .get()?.status,
  ).toBe("interrupted");
  recoverAssistantSteps(reopened, sessionId);
  expect(tailSequence(reopened, sessionId)).toBe(3);
  expect(
    reopened.prepare("select count(*) as n from part where json_extract(data,'$.type')='step-finish'").get()
      ?.n,
  ).toBe(1);
  reopened.close();
});

it.each([
  ["user", "missing"],
  ["system", "missing"],
  ["user", "malformed"],
] as const)(
  "rejects a %s message with a %s text part without replacing it with an empty prompt",
  async (role, damage) => {
    const root = await directory();
    const manager = SessionManager.create(root, root);
    const sibling = SessionManager.create(root, root);
    manager.appendMessage({ role, content: "", timestamp: 1 });
    manager.appendMessage({ role: "user", content: [], timestamp: 2 });
    const file = manager.getSessionFile() as string;
    expect(SessionManager.open(file).buildSessionContext().messages).toMatchObject([
      { role, content: "" },
      { role: "user", content: [] },
    ]);
    const entryId = manager.appendMessage({ role, content: "required instruction", timestamp: 3 });
    const db = new DatabaseSync(manager.getDatabasePath() as string);
    let messageId: string;
    try {
      const row = db
        .prepare(
          "select data->>'$.messageId' as id from session_entry where session_id=? and data->>'$.id'=?",
        )
        .get(manager.getSessionId(), entryId);
      messageId = String(row?.id);
      const sql =
        damage === "missing"
          ? "delete from part where message_id=?"
          : "update part set data=json_set(data,'$.text',null) where message_id=?";
      expect(db.prepare(sql).run(messageId).changes).toBe(1);
    } finally {
      db.close();
    }
    const before = storedRows(manager);
    expect(() => SessionManager.open(file).buildSessionContext()).toThrow(messageId);
    expect(storedRows(manager)).toEqual(before);
    sibling.appendMessage({ role: "user", content: "still usable", timestamp: 4 });
    expect(sibling.buildSessionContext().messages).toMatchObject([{ content: "still usable" }]);
  },
);

it("discards only a legacy unpublished string interrupted before its first part", async () => {
  const cwd = await directory();
  const db = openSessionDatabase(join(cwd, "db.sqlite"));
  try {
    const id = "legacy";
    const timestamp = new Date().toISOString();
    createSession(db, { type: "session", format: "zpi", version: 1, id, timestamp, cwd });
    const first = { type: "message" as const, id: "first", parentId: null, timestamp };
    const message = { role: "user" as const, content: "kept", timestamp: 1 };
    appendEntry(db, id, { ...first, message });
    // Before 0.4.8 the unqueued string envelope and its only part committed separately.
    db.exec("create trigger interrupt before insert on part begin select raise(abort, 'interrupted'); end");
    expect(() =>
      writeMessage(
        db,
        id,
        { ...message, content: "lost before commit" },
        {
          ...first,
          id: "next",
          parentId: first.id,
        },
      ),
    ).toThrow("interrupted");
    db.exec("drop trigger interrupt");
    expect(db.prepare("select count(*) n from message").get()?.n).toBe(2);
    expect(recoverAssistantSteps(db, id)).toBe(true);
    expect(db.prepare("select count(*) n from message").get()?.n).toBe(2);
    db.exec(
      "update message set data=json_set(data,'$.zpiUnpublishedEntry.ownerPid',2147483647) where json_type(data,'$.zpiUnpublishedEntry')='object'",
    );
    recoverAssistantSteps(db, id);
    expect(db.prepare("select count(*) n from message").get()?.n).toBe(1);
    expect(db.prepare("select 1 from session_entry where type='zpi/pending_write'").get()).toBeUndefined();
    expect([...readRange(db, id, 1, 1)]).toMatchObject([{ entry: { ...first, message } }]);
    appendEntry(db, id, { ...first, id: "next", parentId: first.id, message: { ...message, content: "" } });
    recoverAssistantSteps(db, id);
    expect([...readRange(db, id, 2, 2)]).toMatchObject([{ entry: { message: { content: "" } } }]);
  } finally {
    db.close();
  }
});

it("reopens the committed prefix of an interrupted unqueued user message and an interrupted assistant", async () => {
  const root = await directory();
  const path = join(root, "db.sqlite");
  const id = "prefix";
  const timestamp = new Date().toISOString();
  const db = openSessionDatabase(path);
  createSession(db, { type: "session", format: "zpi", version: 1, id, timestamp, cwd: root });
  const fault =
    "create trigger stop_part before insert on part when json_extract(new.data,'$.text')='stop' begin select raise(abort,'write interrupted'); end";
  db.exec(fault);
  expect(() =>
    appendEntry(db, id, {
      type: "message",
      id: "user",
      parentId: null,
      timestamp,
      message: {
        role: "user",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "stop" },
        ],
        timestamp: 1,
      },
    }),
  ).toThrow("write interrupted");
  expect(db.prepare("select count(*) as n from part").get()?.n).toBe(1);
  db.exec(`drop trigger stop_part;
    update message set data=json_set(data,'$.zpiUnpublishedEntry.ownerPid',2147483647)`);
  recoverAssistantSteps(db, id);
  expect([...readRange(db, id, 1, 1)]).toMatchObject([
    { entry: { id: "user", message: { content: [{ type: "text", text: "one" }] } } },
  ]);
  const assistant = emptyAssistant(fakeModel("http://localhost"));
  const messageId = beginAssistantStep(db, id, assistant);
  db.exec(fault);
  expect(() =>
    appendEntry(
      db,
      id,
      {
        type: "message",
        id: "a",
        parentId: "user",
        timestamp,
        message: {
          ...assistant,
          content: [
            { type: "thinking", thinking: "thought" },
            { type: "text", text: "stop" },
          ],
        },
      },
      messageId,
    ),
  ).toThrow("write interrupted");
  db.exec("drop trigger stop_part");
  db.prepare("update message set data=json_set(data,'$.zpi.writingPid',2147483647) where id=?").run(
    messageId,
  );
  db.close();
  const reopened = openSessionDatabase(path);
  recoverAssistantSteps(reopened, id);
  expect([...readRange(reopened, id, 2, 2)]).toMatchObject([
    {
      entry: {
        message: {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "thinking", thinking: "thought" }],
        },
      },
    },
  ]);
  expect(
    reopened.prepare("select count(*) as n from session_entry where type='zpi/pending_write'").get()?.n,
  ).toBe(0);
  recoverAssistantSteps(reopened, id);
  expect(tailSequence(reopened, id)).toBe(2);
  reopened.close();
});

it("rewind publishes a new generation, rebuilds first-input title and rebinds surviving promotions", async () => {
  const root = await directory();
  const path = join(root, "db.sqlite");
  const db = openSessionDatabase(path);
  const header = {
    type: "session",
    format: "zpi",
    version: 2,
    id: "rewind",
    timestamp: new Date().toISOString(),
    cwd: root,
    generation: "legacy-v2-generation",
  } as const;
  const store = SqliteTranscriptStore.create(db, header, path);
  expect(store.snapshot().generation).toBe(header.generation);
  let parentId: string | null = null;
  for (const id of ["keep", "remove"]) {
    const message = { role: "user" as const, inputId: id, content: id, timestamp: 1 };
    store.admitInput(message, "queue");
    store.append({ type: "message", id, parentId, timestamp: header.timestamp, message });
    parentId = id;
  }
  store.append({
    type: "session_info",
    id: "name",
    parentId,
    timestamp: header.timestamp,
    name: "discard this title",
  });
  const snapshot = store.snapshot();
  const first = store.readEntryById("keep", snapshot);
  if (!first) throw new Error("missing first input");
  const oldId = db.prepare("select promoted_message_id as id from session_input where id='keep'").get()?.id;
  store.replace(header, [first.entry]);
  expect(store.snapshot().generation).not.toBe(header.generation);
  expect(() => store.getStateAt(snapshot)).toThrow("Stale transcript");
  expect(db.prepare("select title,title_source from session where id=?").get(header.id)).toMatchObject({
    title: "keep",
    title_source: "first_input",
  });
  const published = db
    .prepare(
      "select m.id,si.status from session_input si join message m on m.id=si.promoted_message_id where si.id='keep'",
    )
    .get();
  expect(published?.status).toBe("promoted");
  expect(published?.id).not.toBe(oldId);
  expect(
    db.prepare("select status,status_reason,promoted_message_id from session_input where id='remove'").get(),
  ).toMatchObject({ status: "discarded", status_reason: "transcript_replaced", promoted_message_id: null });
  expect(
    db
      .prepare(
        "select count(*) as n from session_entry where type='runtime/execution_state' or type='runtime/prompt_snapshot'",
      )
      .get()?.n,
  ).toBe(0);
  db.close();
});

it("recovery settles the exact part when another turn reused the same tool call ID", async () => {
  const root = await directory();
  const path = join(root, "db.sqlite");
  const db = openSessionDatabase(path);
  const id = "overlap";
  const timestamp = new Date().toISOString();
  createSession(db, { type: "session", version: 1, format: "zpi", id, timestamp, cwd: root });
  const assistant = emptyAssistant(fakeModel("http://localhost"));
  const call = { type: "toolCall" as const, id: "same-id", name: "test", arguments: {} };
  const one = beginAssistantStep(db, id, assistant);
  startAssistantTool(db, id, one, call, 0);
  db.prepare("update message set data=json_set(data,'$.zpi.writingPid',2147483647) where id=?").run(one);
  const two = beginAssistantStep(db, id, assistant);
  startAssistantTool(db, id, two, call, 0);
  recoverAssistantSteps(db, id);
  const status = (mid: string) =>
    db
      .prepare(
        "select json_extract(data,'$.state.status') as status from part where message_id=? and json_extract(data,'$.type')='tool'",
      )
      .get(mid)?.status;
  expect(status(one)).toBe("error");
  expect(status(two)).toBe("running");
  db.close();
});
