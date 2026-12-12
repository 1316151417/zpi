import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant, normalizeContext } from "@zpi-dev/ai";
import { SessionManager, sessionDatabase, withTransaction } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { StreamingToolJournal } from "../../coding-agent/src/core/streaming-tool-journal.ts";
import { storedRows } from "../../coding-agent/test/helpers/session-database.ts";
import { directory } from "../../coding-agent/test/helpers/session-fixture.ts";
import { HistoryIndex } from "../src/main/history-index.ts";

it.each([
  "custom",
  "admitted",
  "assistant",
  "multipart",
  "start",
  "replace",
  "resume",
  "compact",
  "fail",
  "snapshot",
  "late tool",
] as const)(
  "guards the history index's first %s transaction against a concurrent native writer",
  async (operation) => {
    const dir = await directory();
    let writer = SessionManager.create(dir, dir);
    const input = { role: "user" as const, content: "retained", timestamp: 1 };
    const pending = { ...input, content: "pending", inputId: "pending" };
    writer.appendMessage(input);
    writer.admitInput(pending, operation === "resume" ? "startNow" : "queue");
    const model = fakeModel("");
    const message = { ...emptyAssistant(model), content: [{ type: "text" as const, text: "done" }] };
    const file = writer.getDatabasePath() as string;
    const source = new DatabaseSync(file);
    const derived = new DatabaseSync(":memory:");
    const index = new HistoryIndex(writer.getSessionFile() as string, derived, undefined, false, source);
    try {
      await index.load();
      const reader = SessionManager.fromStore(index);
      if (operation === "late tool") {
        await reader.beginAssistantStep(emptyAssistant(model));
        reader.appendMessage(message);
        writer = SessionManager.open(index.path);
      }
      if (operation === "fail") await writer.beginCompaction("first", "manual");
      const view = index.snapshot();
      const exec = source.exec.bind(source);
      let started: Promise<void> | undefined;
      let before: ReturnType<typeof storedRows> | undefined;
      source.exec = (sql) => {
        if (!started && sql === "begin immediate") {
          started = writer.beginAssistantStep(emptyAssistant(model));
          before = storedRows(writer);
        }
        exec(sql);
      };
      const attempts = {
        custom: () => reader.appendCustomEntryAsync("zpi.run", { runId: "second", phase: "start" }),
        admitted: () => reader.appendMessage(pending),
        assistant: () => reader.appendMessage(message),
        multipart: () => reader.appendMessage({ ...input, content: [{ type: "text", text: "second" }] }),
        start: () => reader.beginAssistantStep(emptyAssistant(model)),
        replace: () => reader.replaceEntriesAsync([]),
        resume: () => reader.discardResumedInputs(),
        compact: () => reader.beginCompaction("second", "manual"),
        fail: () => reader.failCompaction("first", "interrupted"),
        snapshot: () => reader.prepareRequest(model, normalizeContext({ messages: [] })),
        "late tool": () =>
          reader.startAssistantTool({ type: "toolCall", id: "late", name: "read", arguments: {} }, 0),
      };
      await expect(async () => attempts[operation]()).rejects.toThrow(/active writer/i);
      expect(started).toBeDefined();
      await started;
      if (operation === "fail")
        expect(() => withTransaction(source, () => index.failCompaction("first", "interrupted"))).toThrow(
          /active writer/i,
        );
      expect(index.snapshot()).toEqual(view);
      expect(storedRows(writer)).toEqual(before);
      writer.appendMessage(message);
      if (operation === "fail") await writer.failCompaction("first", "cancelled");
      expect(writer.buildSessionContext().messages).toMatchObject(
        operation === "late tool" ? [input, message, message] : [input, message],
      );
      expect(storedRows(writer)[4]).toMatchObject([{ id: pending.inputId, status: "admitted" }]);
      if (operation === "resume") {
        reader.discardResumedInputs();
        expect(storedRows(writer)[4]).toMatchObject([
          { status: "discarded", status_reason: "session_resumed" },
        ]);
      }
    } finally {
      index.close();
      derived.close();
      source.close();
      sessionDatabase(file).close();
    }
  },
);

it("does not commit a live native writer's journal when loading a second history index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zpi-live-journal-"));
  const db = new DatabaseSync(join(dir, "state.sqlite"));
  const index = HistoryIndex.create(join(dir, "session.jsonl"), db, {
    type: "session",
    version: 2,
    format: "zpi",
    id: "journal",
    cwd: dir,
    timestamp: new Date().toISOString(),
  });
  const reader = new HistoryIndex(index.path, db);
  try {
    const manager = SessionManager.fromStore(index);
    const call = { type: "toolCall" as const, id: "read", name: "read", arguments: {} };
    const message = { ...emptyAssistant(fakeModel("")), content: [call], stopReason: "toolUse" as const };
    const journal = new StreamingToolJournal(manager, () => {});
    await manager.beginAssistantStep(message);
    await expect(manager.beginAssistantStep(message)).rejects.toThrow(/active writer/i);
    await expect(manager.replaceEntriesAsync([])).rejects.toThrow(/active writer/i);
    await journal.observe({ type: "message_start", message });
    await journal.observe({ type: "message_end", message });
    manager.appendMessage(message);
    const before = index.snapshot();
    await reader.load();
    const secondary = SessionManager.fromStore(reader);
    expect(reader.snapshot()).toEqual(before);
    expect(() => secondary.discardResumedInputs()).toThrow(/active writer/i);
    const input = { role: "user" as const, content: "later", timestamp: 3, inputId: "queued" };
    secondary.admitInput(input, "queue");
    secondary.settleInputs([input.inputId], "discarded", "queue_removed");
    const result = {
      role: "toolResult" as const,
      toolCallId: call.id,
      toolName: call.name,
      isError: false,
      content: [{ type: "text" as const, text: "finished" }],
      timestamp: 2,
    };
    manager.appendMessage(result);
    await journal.observe({ type: "turn_end", message, toolResults: [result] });
    await reader.load();
    expect([...reader.readUnresolvedToolJournals(reader.snapshot())]).toEqual([]);
    expect(reader.snapshot().endSeq).toBe(before.endSeq + 2);
    expect([...reader.readRange(before.endSeq + 1, before.endSeq + 1, reader.snapshot())]).toMatchObject([
      { entry: { message: result } },
    ]);
    expect(() => manager.appendMessage(input)).toThrow(/already consumed/i);
  } finally {
    reader.close();
    index.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("recovers only unresolved journal facts, preserves known results, and never duplicates recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zpi-journal-"));
  const db = new DatabaseSync(join(dir, "state.sqlite"));
  try {
    const path = join(dir, "session.jsonl");
    const index = HistoryIndex.create(path, db, {
      type: "session",
      version: 2,
      format: "zpi",
      id: "journal",
      cwd: dir,
      timestamp: new Date().toISOString(),
    });
    const manager = SessionManager.fromStore(index);
    manager.appendMessage({ role: "user", content: "read", timestamp: 1 });
    const call = { type: "toolCall" as const, id: "read", name: "read", arguments: { path: "README.md" } };
    const message = { ...emptyAssistant(fakeModel("")), content: [call] };
    const journal = new StreamingToolJournal(manager, () => {});
    await journal.observe({ type: "message_start", message });
    await journal.observe({
      type: "tool_execution_start",
      toolCallId: "read",
      toolName: "read",
      args: call.arguments,
      executionTiming: "during_stream",
    });
    await journal.observe({
      type: "tool_execution_end",
      toolCallId: "read",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "read before crash" }], details: undefined },
    });
    const reopened = new HistoryIndex(index.path, db);
    await reopened.load();
    expect([...reopened.readUnresolvedToolJournals(reopened.snapshot())]).toHaveLength(1);
    const interruptedSnapshot = reopened.snapshot();
    SessionManager.fromStore(reopened);
    expect(db.prepare("SELECT COUNT(*) AS n FROM transcript_pending_journals").get()?.n).toBe(0);
    expect([...reopened.readUnresolvedToolJournals(interruptedSnapshot)]).toHaveLength(1);
    const results = [
      ...reopened.readRange(1, reopened.snapshot().endSeq, reopened.snapshot(), ["message"]),
    ].filter((e) => e.entry.type === "message" && e.entry.message.role === "toolResult");
    expect(results).toHaveLength(1);
    expect(results[0].entry).toMatchObject({
      message: { content: [{ type: "text", text: "read before crash" }] },
    });
    const end = reopened.snapshot().endSeq;
    SessionManager.fromStore(reopened);
    expect(reopened.snapshot().endSeq).toBe(end);
    expect([...reopened.readUnresolvedToolJournals(reopened.snapshot())]).toHaveLength(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
