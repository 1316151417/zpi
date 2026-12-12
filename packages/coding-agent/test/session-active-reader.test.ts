import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant, normalizeContext } from "@zpi-dev/ai";
import { SessionManager, sessionDatabase } from "@zpi-dev/coding-agent";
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
