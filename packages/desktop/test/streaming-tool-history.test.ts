import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant } from "@zpi-dev/ai";
import { SessionManager } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { StreamingToolJournal } from "../../coding-agent/src/core/streaming-tool-journal.ts";
import { HistoryIndex } from "../src/main/history-index.ts";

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
    await journal.observe({ type: "message_start", message });
    await journal.observe({ type: "message_end", message });
    manager.appendMessage(message);
    const before = index.snapshot();
    await reader.load();
    const secondary = SessionManager.fromStore(reader);
    expect(reader.snapshot()).toEqual(before);
    expect(() => secondary.discardResumedInputs()).toThrow(/active writer/i);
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
