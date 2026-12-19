import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, emptyAssistant } from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeConfig, fakeModel } from "../../../tests/fake-server.ts";
import { directory } from "./helpers/session-fixture.ts";

it("compacts repeatedly between tool turns within one user request and keeps each next request projected", async () => {
  const cwd = await directory();
  await writeFile(join(cwd, "x"), "tool result ".repeat(1500));
  let turns = 0;
  const contexts: string[] = [];
  const runtime = await ModelRuntime.create();
  runtime.registerProvider("fake", {
    models: [{ ...fakeConfig(""), contextWindow: 10000 }],
    streamSimple(model, context) {
      const summary = JSON.stringify(context.messages.at(-1)).includes("CRITICAL: Respond with TEXT ONLY");
      const events = createAssistantMessageEventStream();
      const output = emptyAssistant(model);
      if (summary) output.content = [{ type: "text", text: "checkpoint" }];
      else {
        contexts.push(JSON.stringify(context));
        turns++;
        output.timestamp = Date.now() + turns;
        output.usage.totalTokens = 100;
        output.usage.input = 100;
        output.content =
          turns <= 3
            ? [{ type: "toolCall", id: `read${turns}`, name: "read", arguments: { path: "x" } }]
            : [{ type: "text", text: "done" }];
        output.stopReason = turns <= 3 ? "toolUse" : "stop";
      }
      events.push({ type: "start", partial: output });
      events.end(output);
      return events;
    },
  });
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: "previous question", timestamp: 0 });
  manager.appendMessage({
    ...emptyAssistant(fakeModel("")),
    content: [{ type: "text", text: "previous answer" }],
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir: join(cwd, "agent"),
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: new StaticResourceLoader(),
    tools: ["read"],
    compaction: { reserveTokens: 7000 },
  });
  try {
    await session.prompt("read three times then answer");
    expect(turns).toBe(4);
    expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(3);
    expect(
      contexts.slice(1).every((context) => context.includes("The summary below covers the earlier portion")),
    ).toBe(true);
    expect(contexts[3]).not.toContain('"id":"read1"');
    expect(session.messages).toEqual(manager.buildSessionContext().messages);
    expect(manager.getEntries().findLast((entry) => entry.type === "compaction")).toMatchObject({
      details: { protocol: "zcode", keptMessageCount: 2 },
    });
  } finally {
    session.dispose();
  }
});

it("history queries share records but not their array, and project only the latest checkpoint", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({
    role: "system",
    content: "instructions",
    sections: { keep: "kept" },
    timestamp: 1,
  });
  const discarded = manager.appendMessage({ role: "user", content: "old payload", timestamp: 2 });
  const first = manager.appendMessage({ role: "user", content: "first kept", timestamp: 3 });
  manager.appendCompaction("first checkpoint", first);
  const last = manager.appendMessage({ role: "user", content: "last kept", timestamp: 4 });
  manager.appendCompaction("latest checkpoint", last);
  const entries = manager.getEntries();
  expect(manager.getEntries()).not.toBe(entries);
  expect(manager.getEntries()[0]).toBe(entries[0]);
  entries.pop();
  expect(manager.getEntries()).toHaveLength(entries.length + 1);
  const context = manager.buildSessionContext().messages;
  expect(JSON.stringify(context)).not.toContain("old payload");
  expect(JSON.stringify(context)).not.toContain("first checkpoint");
  const keptEntry = manager.getEntries().find((entry) => entry.id === last);
  expect(keptEntry?.type).toBe("message");
  if (keptEntry?.type === "message") expect(context.at(-1)).toBe(keptEntry.message);
  expect(JSON.stringify(context)).toContain("kept");
  expect(manager.getEntries().some((entry) => entry.id === discarded)).toBe(true);
});

it.each(["overflow", "length", "successful overflow"])(
  "handles %s using one consecutive recovery budget",
  async (kind) => {
    const cwd = await directory();
    let requests = 0;
    let summaries = 0;
    const runtime = await ModelRuntime.create();
    const model = { ...fakeModel(""), contextWindow: 10000 };
    runtime.registerProvider("fake", {
      models: [{ ...fakeConfig(""), contextWindow: 10000 }],
      streamSimple(m, context) {
        const message = emptyAssistant(m);
        if (JSON.stringify(context.messages.at(-1)).includes("CRITICAL: Respond with TEXT ONLY")) {
          summaries++;
          message.content = [{ type: "text", text: "summary" }];
        } else {
          requests++;
          message.timestamp = Date.now() + requests;
          message.content = [{ type: "text", text: "partial" }];
          if (kind === "overflow") {
            message.stopReason = "error";
            message.errorMessage = "maximum context length is 2000 tokens";
          } else if (kind === "length") {
            message.stopReason = "length";
            message.usage.output = 1;
          } else {
            message.stopReason = "stop";
            message.usage.input = 10001;
          }
        }
        const events = createAssistantMessageEventStream();
        events.end(message);
        return events;
      },
    });
    const manager = SessionManager.inMemory(cwd);
    manager.appendMessage({ role: "user", content: "previous question", timestamp: 0 });
    manager.appendMessage({
      ...emptyAssistant(fakeModel("")),
      content: [{ type: "text", text: "previous answer" }],
    });
    manager.appendMessage({ role: "user", content: "more context", timestamp: 1 });
    manager.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "more work" }] });
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(cwd, "agent"),
      modelRuntime: runtime,
      model,
      sessionManager: manager,
      noTools: "all",
      resourceLoader: new StaticResourceLoader(),
      compaction: { reserveTokens: 100 },
    });
    try {
      await session.prompt("request");
      expect(summaries).toBe(kind === "overflow" ? 1 : 0);
      expect(requests).toBe(kind === "overflow" ? 2 : 1);
      expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(
        kind === "overflow" ? 1 : 0,
      );
      if (kind === "overflow")
        expect(
          manager
            .getEntries()
            .filter((entry) => entry.type === "message" && entry.message.role === "assistant"),
        ).toHaveLength(4);
    } finally {
      session.dispose();
    }
  },
);

it("retries whole failed turns three times and cancels backoff without erasing durable failures", async () => {
  const cwd = await directory();
  let requests = 0;
  const runtime = await ModelRuntime.create();
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model) {
      requests++;
      const events = createAssistantMessageEventStream();
      events.end({ ...emptyAssistant(model), stopReason: "error", errorMessage: "503 busy" });
      return events;
    },
  });
  const manager = SessionManager.inMemory(cwd);
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { maxRetries: 3, baseDelayMs: 0, provider: { maxRetries: 0 } },
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir: join(cwd, "agent"),
    modelRuntime: runtime,
    sessionManager: manager,
    settingsManager: settings,
    resourceLoader: new StaticResourceLoader(),
    noTools: "all",
  });
  const attempts: number[] = [];
  session.subscribe((event) => {
    if (event.type === "model_retry" && event.status) attempts.push(event.status.attempt);
  });
  try {
    await session.prompt("retry");
    expect(requests).toBe(4);
    expect(attempts).toEqual([1, 2, 3]);
    expect(
      manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant"),
    ).toHaveLength(4);
    expect(session.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    settings.applyOverrides({ retry: { baseDelayMs: 60000 } });
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "model_retry" && event.status) void session.abort();
    });
    await session.prompt("cancel retry");
    unsubscribe();
    expect(requests).toBe(5);
    expect(session.isIdle).toBe(true);
    settings.applyOverrides({ retry: { enabled: false } });
    await session.prompt("no agent retry");
    expect(requests).toBe(6);
  } finally {
    session.dispose();
  }
});
