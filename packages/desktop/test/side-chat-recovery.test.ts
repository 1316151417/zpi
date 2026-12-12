import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { emptyAssistant } from "@zpi-dev/ai";
import { SessionManager } from "@zpi-dev/coding-agent";
import { expect, it, vi } from "vitest";
import { chunk, done, fakeModel, send } from "../../../tests/fake-server.ts";
import { StreamingToolJournal } from "../../coding-agent/src/core/streaming-tool-journal.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { isolatedHistory } from "./helpers/history-reader.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

it("inherits the current selection while preserving historical model and thinking anchors across reopen", async () => {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "answer" }));
    done(response);
  });
  f.settings.saveProvider({
    id: "other",
    name: "Other",
    baseUrl: f.server.url,
    apiKey: "test",
    models: [{ id: "other-model", reasoning: true, compat: { supportsReasoningEffort: true } }],
  });
  const parent = await f.host.createSession(f.a.id);
  await f.host.setSessionSelection(parent.id, { provider: "custom", modelId: "fake", reasoning: "high" });
  await f.host.startRun({ sessionId: parent.id, text: "first model" });
  await f.host.activeRuns.get(parent.id)?.done;
  await f.host.setSessionSelection(parent.id, {
    provider: "other",
    modelId: "other-model",
    reasoning: "medium",
  });
  await f.host.startRun({ sessionId: parent.id, text: "second model" });
  await f.host.activeRuns.get(parent.id)?.done;
  // Current selection must not rewrite the historical cutoff inherited by the child.
  await f.host.setSessionSelection(parent.id, { provider: "custom", modelId: "fake", reasoning: "none" });
  const child = await f.host.createSideChat(parent.id);
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  cleanup.push(() => reopened.close());
  await reopened.init();
  expect(reopened.getSessionSnapshot(child.id).controls.selection).toEqual({
    provider: "custom",
    modelId: "fake",
    reasoning: "none",
  });
  const index = isolatedHistory(reopened.sessionPath(child.id));
  await index.load();
  expect(index.getStateAt(index.snapshot())).toMatchObject({
    model: { provider: "other", modelId: "other-model" },
    thinkingLevel: "medium",
    lastThinkingLevel: "medium",
  });
  const first = [...index.readRange(1, index.snapshot().endSeq, index.snapshot())].find(
    ({ entry }) =>
      entry.type === "message" && entry.message.role === "user" && entry.message.content === "first model",
  );
  if (!first) throw new Error("missing first inherited user message");
  expect(index.getStateAt({ ...index.snapshot(), endSeq: first.seq })).toMatchObject({
    model: { provider: "custom", modelId: "fake" },
    thinkingLevel: "high",
    lastThinkingLevel: "high",
  });
});

it("directly creates a side chat after crash recovery without dropping known journal tool results", async () => {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "answer" }));
    done(response);
  });
  const parent = await f.host.createSession(f.a.id);
  await f.host.startRun({ sessionId: parent.id, text: "prior completed turn" });
  await f.host.activeRuns.get(parent.id)?.done;
  const path = f.host.sessionPath(parent.id);
  await f.host.close();
  const index = isolatedHistory(path);
  await index.load();
  const manager = SessionManager.fromStore(index);
  manager.appendMessage({ role: "user", content: "interrupted tool turn", timestamp: Date.now() });
  const call = {
    type: "toolCall" as const,
    id: "crash-read",
    name: "read",
    arguments: { path: "README.md" },
  };
  const journal = new StreamingToolJournal(manager, () => {});
  await journal.observe({
    type: "message_start",
    message: { ...emptyAssistant(fakeModel("")), content: [call] },
  });
  await journal.observe({
    type: "tool_execution_start",
    toolCallId: call.id,
    toolName: call.name,
    args: call.arguments,
    executionTiming: "during_stream",
  });
  await journal.observe({
    type: "tool_execution_end",
    toolCallId: call.id,
    toolName: call.name,
    isError: false,
    result: { content: [{ type: "text", text: "known result before crash" }], details: undefined },
  });
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  cleanup.push(() => reopened.close());
  await reopened.init();
  // Do not open a snapshot or session manager for the parent before this call.
  const child = await reopened.createSideChat(parent.id);
  const childIndex = isolatedHistory(reopened.sessionPath(child.id));
  await childIndex.load();
  const context = SessionManager.fromStore(childIndex).buildSessionContext();
  const results = context.messages.filter((message) => message.role === "toolResult");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    toolCallId: call.id,
    content: [{ type: "text", text: "known result before crash" }],
  });
  expect(
    context.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.content.some((part) => part.type === "toolCall" && part.id === call.id),
    ),
  ).toBe(true);
  expect(f.server.requests).toHaveLength(1);
});

it("recovers a committed side chat after catalog publication failed and the parent was deleted", async () => {
  const f = await fixture((_, res) => done(res));
  const parent = await f.host.createSession(f.a.id);
  const file = await f.host.importAttachment(parent.id, "proof.txt", Buffer.from("immutable payload"));
  if (!("path" in file)) throw new Error("Missing file attachment");
  await f.host.startRun({
    sessionId: parent.id,
    text: "original input with attachment",
    attachments: [file.id],
  });
  await f.host.activeRuns.get(parent.id)?.done;
  vi.spyOn(f.settings.state, "completeIntent").mockImplementationOnce(() => {
    throw new Error("catalog unavailable");
  });
  await expect(f.host.createSideChat(parent.id)).rejects.toThrow("catalog unavailable");
  const id = f.settings.state.listIntents().find((intent) => intent.kind === "create")?.taskId;
  if (!id) throw new Error("Missing side chat creation intent");
  await f.host.deleteSession(parent.id);
  await f.host.close();
  const host = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  cleanup.push(() => host.close());
  await host.init();
  expect(host.listRecentSessions().map((s) => s.id)).toContain(id);
  expect(await readFile(file.path, "utf8")).toBe("immutable payload");
  await host.startRun({ sessionId: id, text: "continued after restart" });
  await host.activeRuns.get(id)?.done;
  expect(JSON.stringify(f.server.requests.at(-1)?.messages)).toContain("original input with attachment");
  await host.deleteSession(id);
  await expect(readFile(file.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("lists summaries, shares a concurrent resume, and leaves closed side histories on disk", async () => {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "answer" }));
    done(response);
  });
  const parent = await f.host.createSession(f.a.id);
  const other = await f.host.createSession(f.a.id);
  await f.host.startRun({ sessionId: parent.id, text: "parent history marker" });
  await f.host.activeRuns.get(parent.id)?.done;
  const child = await f.host.createSideChat(parent.id);
  await f.host.startRun({ sessionId: child.id, text: "private child marker" });
  await f.host.activeRuns.get(child.id)?.done;
  await f.host.closeSideChat(child.id);
  await f.host.close();

  const restored = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  cleanup.push(() => restored.close());
  const load = vi.spyOn(restored["historyStorage"], "open");
  await restored.init();
  expect(restored.listRecentSessions().map((record) => record.id)).toEqual(
    expect.arrayContaining([parent.id, other.id]),
  );
  expect(restored.listRecentSessions().some((record) => record.id === child.id)).toBe(false);
  expect(restored["records"].has(child.id)).toBe(false);
  expect((await restored.searchTasks("parent history marker"))[0]?.snippets).toHaveLength(1);
  expect(await restored.searchTasks("private child marker")).toEqual([]);
  expect(restored["indexes"].size).toBe(0);
  await Promise.all([restored.prepareHistory(parent.id), restored.prepareHistory(parent.id)]);
  expect(load).toHaveBeenCalledTimes(1);
  await restored.startRun({ sessionId: parent.id, text: "first send after restart" });
  await restored.activeRuns.get(parent.id)?.done;
  expect(JSON.stringify(f.server.requests.at(-1)?.messages)).toContain("parent history marker");
  expect([...restored["indexes"].keys()]).toEqual([parent.id]);
  expect(restored.getSessionSnapshot(child.id).view.runs.map((run) => run.userMessage)).toEqual([
    "private child marker",
  ]);
});
