import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, emptyAssistant, type ToolCall } from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { expect, it, vi } from "vitest";
import { deferred, fakeConfig } from "../../../tests/fake-server.ts";
import { storedRows } from "./helpers/session-database.ts";
import { directory } from "./helpers/session-fixture.ts";

it.each([
  ["start", "resolve"],
  ["start", "reject"],
  ["end", "resolve"],
  ["end", "reject"],
])("a late tool %s cannot reopen a committed journal or stop the next run on %s", async (phase, outcome) => {
  const cwd = await directory();
  await writeFile(join(cwd, "file"), "known result");
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const runtime = await ModelRuntime.create();
  const pending = deferred(),
    release = deferred(),
    next = deferred();
  const waitForAck = async () => {
    // An asynchronous store has written the native record, but its acknowledgement
    // remains outstanding beyond the cancellation drain.
    pending.resolve();
    await release.promise;
    if (outcome === "reject") throw new Error("late acknowledgement failed");
  };
  if (phase === "start") {
    const start = manager.startAssistantTool.bind(manager);
    vi.spyOn(manager, "startAssistantTool").mockImplementationOnce(async (...args) => {
      await start(...args);
      await waitForAck();
    });
  } else {
    const settle = manager.settleAssistantTool.bind(manager);
    vi.spyOn(manager, "settleAssistantTool").mockImplementationOnce(async (result) => {
      await settle(result);
      await waitForAck();
    });
  }
  let requests = 0;
  let nextSignal: AbortSignal | undefined;
  const response = createAssistantMessageEventStream();
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model, _, options) {
      if (++requests === 2) {
        nextSignal = options?.signal;
        next.resolve();
        return response;
      }
      const events = createAssistantMessageEventStream();
      if (requests > 2) {
        events.end({ ...emptyAssistant(model), content: [{ type: "text", text: "ready" }] });
        return events;
      }
      const call: ToolCall = { type: "toolCall", id: "old", name: "read", arguments: { path: "file" } };
      const message = emptyAssistant(model);
      message.content = [call];
      message.stopReason = "toolUse";
      events.push({ type: "start", partial: message });
      events.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
      events.end(message);
      return events;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: new StaticResourceLoader(),
  });
  const first = session.prompt("read");
  let second: Promise<void> | undefined;
  try {
    await pending.promise;
    await Promise.all([session.abort(), first]);
    expect(manager.getLastEntry()).toMatchObject({ data: { committed: true } });
    expect(session.messages.filter((m) => m.role === "toolResult")).toMatchObject([
      { toolCallId: "old", isError: phase === "start" },
    ]);
    second = session.prompt("next");
    await next.promise;
    const before = storedRows(manager);
    const late: string[] = [];
    session.subscribe((event) => {
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end")
        late.push(event.toolCallId);
    });
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await manager.flushAsync();
    expect(nextSignal?.aborted).toBe(false);
    expect(late).toEqual([]);
    expect(storedRows(manager)).toEqual(before);
    response.end({ ...emptyAssistant(session.model), content: [{ type: "text", text: "next completed" }] });
    await second;
    expect(session.messages.at(-1)).toMatchObject({ content: [{ text: "next completed" }] });
    await session.prompt("again");
    expect(session.messages.at(-1)).toMatchObject({ content: [{ text: "ready" }] });
    const rows = storedRows(manager);
    SessionManager.open(manager.getSessionFile() as string);
    expect(storedRows(manager)).toEqual(rows);
  } finally {
    release.resolve();
    response.end(emptyAssistant(session.model));
    await Promise.allSettled([first, second]);
    session.dispose();
  }
});
