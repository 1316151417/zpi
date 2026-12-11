import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@zpi-dev/agent";
import { calculateContextTokens, emptyAssistant, type Message } from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, it } from "vitest";
import { chunk, done, fakeConfig, fakeModel, fakeServer, send } from "../../../tests/fake-server.ts";
import {
  calculateContextTokens as compactionContextTokens,
  DEFAULT_COMPACTION_SETTINGS,
  estimateContextTokens,
  estimateTokens,
  prepareCompaction,
} from "../src/core/compaction.ts";
import { fixture } from "./helpers/resource-fixture.ts";

const cleanups: (() => Promise<unknown>)[] = [];
it("keeps system and extension messages outside the compaction cut-point estimate", () => {
  expect(estimateTokens({ role: "system", content: "system instructions", timestamp: 0 })).toBe(0);
  expect(estimateTokens({ role: "custom", content: "extension context" } as unknown as AgentMessage)).toBe(0);
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});
it.each([
  { usage: { totalTokens: 999, input: 100, output: 20, cacheRead: 30, cacheWrite: 5 }, tokens: 999 },
  { usage: { totalTokens: 0, input: 100, output: 20, cacheRead: 30, cacheWrite: 5 }, tokens: 155 },
  { usage: { cacheWrite: 11 }, tokens: 11 },
  { usage: {}, tokens: 0 },
])("shares the provider and compaction usage total for $usage", ({ usage: patch, tokens }) => {
  const usage = Object.assign(emptyAssistant(fakeModel("http://localhost")).usage, patch);
  expect(compactionContextTokens).toBe(calculateContextTokens);
  expect(calculateContextTokens(usage)).toBe(tokens);
});

it("Pi estimates usage plus trailing text and both image sources; compaction cuts preserve tool batches", () => {
  const model = fakeModel("http://localhost");
  const messages: Message[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "abcd" },
        { type: "image", data: "x", mimeType: "image/png" },
      ],
      timestamp: 1,
    },
    {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      content: [{ type: "image", data: "x", mimeType: "image/png" }],
      isError: false,
      timestamp: 2,
    },
  ];
  expect(estimateContextTokens(messages).tokens).toBe(2401);
  const reply = emptyAssistant(model);
  reply.stopReason = "stop";
  reply.usage.input = 800;
  reply.usage.cacheRead = 200;
  reply.usageAvailable = true;
  expect(
    estimateContextTokens([...messages, reply, { role: "user", content: "x".repeat(9606), timestamp: 3 }]),
  ).toMatchObject({ tokens: 3402, usageTokens: 1000, trailingTokens: 2402, lastUsageIndex: 2 });
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "old", timestamp: 0 });
  const call = {
    ...emptyAssistant(model),
    stopReason: "toolUse" as const,
    content: [{ type: "toolCall" as const, id: "read", name: "read", arguments: { path: "x" } }],
  };
  const callId = manager.appendMessage(call);
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "read",
    toolName: "read",
    content: [{ type: "text", text: "x".repeat(4000) }],
    isError: false,
    timestamp: 2,
  });
  const boundary = prepareCompaction(manager.getEntries(), {
    ...DEFAULT_COMPACTION_SETTINGS,
    keepRecentTokens: 10,
  });
  expect(boundary?.firstKeptEntryId).toBe(callId);
  manager.appendCompaction("summary", callId);
  expect(manager.buildSessionContext().messages.map((m) => m.role)).toEqual([
    "system",
    "user",
    "assistant",
    "toolResult",
  ]);
});

it("auto compacts before requests and after tools, writes replayable summaries; overflow recovers only once", async () => {
  let overflow = false;
  let repeatOverflow = false;
  const server = await fakeServer((body, response) => {
    const text = JSON.stringify(body.messages);
    if (text.includes("CRITICAL: Respond with TEXT ONLY")) {
      expect(text).toContain("All user messages");
      send(response, chunk({ content: "## Goal\nContinue task\n## Progress\nRead x" }));
      done(response);
    } else if (overflow) {
      if (!repeatOverflow) overflow = false;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: "maximum context length is 2000 tokens", type: "invalid_request_error" },
        }),
      );
    } else if (!text.includes("The summary below covers the earlier portion")) {
      send(
        response,
        chunk({
          tool_calls: [
            { index: 0, id: "read", type: "function", function: { name: "read", arguments: '{"path":"x"}' } },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      // Report the post-compaction context size instead of estimating the retained tool output again.
      send(response, {
        ...chunk({ content: "done" }),
        usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
      });
      done(response);
    }
  });
  cleanups.push(server.close);
  const runtime = await ModelRuntime.create();
  runtime.registerProvider("fake", {
    apiKey: "",
    baseUrl: server.url,
    models: [{ ...fakeConfig(server.url), contextWindow: 10000 }],
  });
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "old ".repeat(5000), timestamp: 1 });
  manager.appendMessage({
    ...emptyAssistant(fakeModel(server.url)),
    stopReason: "stop",
    content: [{ type: "text", text: "old answer" }],
  });
  manager.appendMessage({
    ...emptyAssistant(fakeModel(server.url)),
    content: [{ type: "text", text: "Recent answer" }],
  });
  const { session } = await createAgentSession({
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: new StaticResourceLoader(),
    noTools: "all",
    compaction: { reserveTokens: 8000, keepRecentTokens: 20 },
  });
  cleanups.push(async () => session.dispose());
  const notices: string[] = [];
  session.subscribe((e) => {
    if (e.type === "command_result") notices.push(e.message);
  });
  await session.prompt("new task");
  expect(manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
  expect(notices.join()).toContain("已自动压缩");
  expect(manager.buildSessionContext().messages).toEqual(session.messages);
  expect(
    manager
      .getEntries()
      .some(
        (e) =>
          e.type === "message" &&
          typeof e.message.content === "string" &&
          e.message.content.startsWith("old old"),
      ),
  ).toBe(true);
  expect(server.requests[1].messages).not.toEqual(server.requests[0].messages);
  // A large completed tool result crosses the next request's threshold without another user prompt.
  const dir = await mkdtemp(join(tmpdir(), "zpi-compact-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "x"), "tool result ".repeat(2000));
  const toolManager = SessionManager.inMemory(dir);
  toolManager.appendMessage({ role: "user", content: "prior question", timestamp: 0 });
  toolManager.appendMessage({
    ...emptyAssistant(fakeModel(server.url)),
    content: [{ type: "text", text: "Prior answer" }],
  });
  const toolSession = (
    await createAgentSession({
      cwd: dir,
      modelRuntime: runtime,
      sessionManager: toolManager,
      resourceLoader: new StaticResourceLoader(),
      compaction: { reserveTokens: 7000, keepRecentTokens: 10 },
      tools: ["read"],
    })
  ).session;
  cleanups.push(async () => toolSession.dispose());
  await toolSession.prompt("read x then answer");
  expect(toolManager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
  expect(toolManager.getEntries().findLast((e) => e.type === "compaction")).toMatchObject({
    details: { readFiles: [], modifiedFiles: [] },
  });
  const effective = toolManager.buildSessionContext().messages;
  expect(effective.some((m) => m.role === "assistant" && m.content.some((c) => c.type === "toolCall"))).toBe(
    true,
  );
  expect(effective.some((m) => m.role === "toolResult")).toBe(true);
  // The provider reports overflow despite the configured capacity; retry only the model request.
  await session.setModel({ ...session.model, contextWindow: 1000000 });
  overflow = true;
  await session.prompt("continue ".repeat(30));
  expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  const before = manager.getEntries().filter((e) => e.type === "compaction").length;
  overflow = repeatOverflow = true;
  await session.prompt("another request ".repeat(30));
  expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
  expect(manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(before + 1);
});

it("compaction keeps full history, pairs tools, invalidates usage and survives reopen", async () => {
  const f = await fixture((body, r) => {
    const compacting = JSON.stringify(body.messages).includes("CRITICAL: Respond with TEXT ONLY");
    send(r, chunk({ content: compacting ? "Earlier work summary" : `answer ${"long text ".repeat(100)}` }));
    send(r, {
      ...chunk({}),
      choices: [],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 10,
        total_tokens: 130,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    });
    done(r);
  });
  await expect(f.session.compact()).resolves.toBeUndefined();
  f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 200 } });
  await f.session.prompt("old task");
  await f.session.prompt("recent task");
  const read = f.session.state.tools.find((tool) => tool.name === "read");
  if (!read) throw new Error("Missing read tool");
  await writeFile(join(f.cwd, "note.md"), "File context before compaction");
  await read.execute("read-before-compact", { path: "note.md" });
  expect((await read.execute("repeat-before-compact", { path: "note.md" })).content).toEqual([
    { type: "text", text: expect.stringContaining("File unchanged") },
  ]);
  const before = f.manager.getEntries().filter((e) => e.type === "message").length;
  expect(f.session.getContextUsage().inputTokens).toBe(120);
  const compactions: unknown[] = [];
  f.session.subscribe((event) => {
    if (event.type === "compaction") compactions.push(event);
  });
  await f.session.compact("keep decisions");
  expect((await read.execute("read-after-compact", { path: "note.md" })).content).toEqual([
    { type: "text", text: expect.stringContaining("File unchanged") },
  ]);
  expect(JSON.stringify(f.session.messages)).toContain("File context before compaction");
  expect(compactions).toMatchObject([
    { type: "compaction", status: "running", origin: "manual" },
    { type: "compaction", status: "completed", origin: "manual" },
  ]);
  expect(compactions[0]).toHaveProperty("id", (compactions[1] as { id: string }).id);
  expect(f.manager.getEntries().filter((e) => e.type === "message")).toHaveLength(before);
  expect(f.session.getContextUsage().inputTokens).toBeNull();
  expect(f.session.messages.some((m) => m.role === "user" && m.content === "old task")).toBe(false);
  expect(JSON.stringify(f.session.messages)).toContain("Earlier work summary");
  expect(f.server.requests.at(-1)?.tools).toEqual(expect.arrayContaining([expect.any(Object)]));
  expect(f.server.requests.some((request) => JSON.stringify(request).includes("keep decisions"))).toBe(true);
  const reopened = SessionManager.open(f.manager.getSessionFile() as string);
  expect(reopened.buildSessionContext()).toEqual(f.manager.buildSessionContext());
  const requestCount = f.server.requests.length;
  await f.session.submit("/compact");
  expect(compactions.at(-1)).toMatchObject({ status: "noop", origin: "manual" });
  expect(f.server.requests).toHaveLength(requestCount);
  await f.session.prompt("after compact");
  expect(f.session.getContextUsage().inputTokens).toBe(120);
});

it("finds a compaction boundary for image-heavy history and underestimated server usage", () => {
  const model = { ...fakeModel(""), contextWindow: 128000 };
  for (const images of [true, false]) {
    const manager = SessionManager.inMemory();
    manager.appendModelChange(model.provider, model.id);
    manager.appendThinkingLevelChange("off");
    for (let i = 0; i < 40; i++) {
      manager.appendMessage({
        role: "user",
        content: images ? [{ type: "image", data: "local-fixture", mimeType: "image/png" }] : "short",
        timestamp: i * 2,
      });
      const reply = emptyAssistant(model);
      reply.content = [{ type: "text", text: "Reviewed" }];
      reply.usage.input = reply.usage.totalTokens = (i + 1) * 3000;
      manager.appendMessage(reply);
    }
    const preparation = prepareCompaction(manager.getEntries(), DEFAULT_COMPACTION_SETTINGS);
    expect(preparation?.messagesToSummarize.length).toBeGreaterThan(0);
    expect(preparation?.firstKeptEntryId).not.toBe(manager.getEntries()[2].id);
  }
});
