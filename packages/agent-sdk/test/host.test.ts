import { createAgentSession, SessionManager, StaticResourceLoader } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { chunk, deferred, fakeModel } from "../../../tests/fake-server.ts";
import { cleanup, directory } from "../../coding-agent/test/helpers/session-fixture.ts";
import { ModelRuntime, type Query, query, type SDKMessage } from "../src/index.ts";

function reply(text: string) {
  const events = [chunk({ content: text }), chunk({}, "stop")];
  return new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}
async function host(
  fetch: typeof globalThis.fetch,
  api: "openai-completions" | "anthropic-messages" = "openai-completions",
) {
  const cwd = await directory();
  const modelRuntime = await ModelRuntime.create({ fetch });
  const { provider, baseUrl, api: _, ...model } = fakeModel("https://example.invalid/v1");
  modelRuntime.registerProvider(provider, { baseUrl, api, apiKey: "test", models: [model] });
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    modelRuntime,
    sessionManager,
    resourceLoader: new StaticResourceLoader(),
    noTools: "all",
  });
  cleanup.push(async () => {
    await session.abort();
    session.dispose();
  });
  return { session, sessionManager, modelRuntime };
}
async function collect(response: Query) {
  const messages: SDKMessage[] = [];
  for await (const message of response) messages.push(message);
  return messages;
}

test("a borrowed query cannot promise request budgets controlled by its host", async () => {
  const zpi = await host(async () => reply("unused"), "anthropic-messages");
  const initial = zpi.session.thinkingLevel;
  const configured = query({ prompt: "Hello", options: { zpi, maxThinkingTokens: 2048 } });
  try {
    await expect(configured.initializationResult()).rejects.toThrow("host-owned");
  } finally {
    await configured.return();
  }
  const response = query({ prompt: "Hello", options: { zpi } });
  try {
    await expect(response.setMaxThinkingTokens(2048)).rejects.toThrow("host-owned");
    expect(zpi.session.thinkingLevel).toBe(initial);
  } finally {
    await response.return();
  }
});

test("a completed query cannot change its borrowed session", async () => {
  const zpi = await host(async () => reply("done"));
  const response = query({ prompt: "Hello", options: { zpi } });
  await collect(response);
  await expect(response.setModel("fake")).rejects.toThrow("Query is closed");
  await expect(response.setMaxThinkingTokens(0)).rejects.toThrow("Query is closed");
});

test.each([
  "completed close",
  "completed interrupt",
  "inspection close",
  "inspection interrupt",
  "inspection abort",
])("%s cannot abort another query on the same borrowed session", async (mode) => {
  const started = deferred(),
    release = deferred();
  const abortController = new AbortController();
  let aborted = false,
    earlier = mode.startsWith("completed");
  const zpi = await host(async (_, init) => {
    if (earlier) {
      earlier = false;
      return reply("previous");
    }
    init?.signal?.addEventListener(
      "abort",
      () => {
        aborted = true;
      },
      { once: true },
    );
    started.resolve();
    await release.promise;
    return reply("later");
  });
  const previous = query({ prompt: "previous", options: { zpi, abortController } });
  if (mode.startsWith("completed")) await collect(previous);
  else await previous.getContextUsage();
  const current = collect(query({ prompt: "next", options: { zpi } }));
  await started.promise;
  const interrupted = mode.endsWith("interrupt") ? previous.interrupt() : undefined;
  if (mode.endsWith("abort")) abortController.abort();
  if (mode.endsWith("close")) previous.close();
  release.resolve();
  await interrupted;
  const messages = await current;
  await previous.return();
  expect(aborted).toBe(false);
  expect(messages.at(-1)).toMatchObject({ subtype: "success", result: "later", num_turns: 1 });
});

test("inspection does not subscribe to earlier user or assistant messages", async () => {
  let earlier = true;
  const zpi = await host(async () => reply(earlier ? "earlier answer" : "later answer"));
  const later = query({ prompt: "later", options: { zpi, includePartialMessages: true } });
  await later.getContextUsage();
  await collect(query({ prompt: "earlier", options: { zpi } }));
  earlier = false;
  const messages = await collect(later);
  expect(JSON.stringify(messages)).not.toContain("earlier");
  expect(messages.filter((message) => message.type === "assistant")).toHaveLength(1);
  expect(messages.at(-1)).toMatchObject({ subtype: "success", result: "later answer", num_turns: 1 });
});

test("a borrowed query stays detached while waiting for the next input", async () => {
  const waiting = deferred(),
    release = deferred();
  const answers = ["first", "unrelated", "last"];
  const zpi = await host(async () => reply(answers.shift() ?? "extra"));
  async function* inputs() {
    const input = (content: string) =>
      ({ type: "user", parent_tool_use_id: null, message: { role: "user", content } }) as const;
    yield input("one");
    waiting.resolve();
    await release.promise;
    yield input("two");
  }
  const pending = collect(query({ prompt: inputs(), options: { zpi } }));
  await waiting.promise;
  const other = await collect(query({ prompt: "unrelated", options: { zpi } }));
  release.resolve();
  const messages = await pending;
  expect(other.at(-1)).toMatchObject({ result: "unrelated" });
  expect(JSON.stringify(messages)).not.toContain("unrelated");
  expect(messages.filter((message) => message.type === "result")).toMatchObject([
    { result: "first", num_turns: 1 },
    { result: "last", num_turns: 1 },
  ]);
});

test("host results stay with their own completed turn while the transcript flushes", async () => {
  const started = deferred(),
    release = deferred();
  let first = true;
  const zpi = await host(async () => reply(first ? "first answer" : "second answer"));
  const flush = zpi.sessionManager.flushAsync.bind(zpi.sessionManager);
  vi.spyOn(zpi.sessionManager, "flushAsync").mockImplementation(async () => {
    if (first && zpi.session.isIdle) {
      first = false;
      started.resolve();
      await release.promise;
    }
    await flush();
  });
  const previous = collect(query({ prompt: "one", options: { zpi } }));
  await started.promise;
  const next = await collect(query({ prompt: "two", options: { zpi } }));
  release.resolve();
  const messages = await previous;
  expect(next.at(-1)).toMatchObject({ result: "second answer" });
  expect(messages.at(-1)).toMatchObject({ result: "first answer", num_turns: 1 });
  expect(JSON.stringify(messages)).not.toContain("second answer");
});

test.each(["interrupt", "close", "abort", "interrupt after empty compact"])(
  "a finished host input cannot cancel its synchronous successor via %s",
  async (mode) => {
    let calls = 0;
    const zpi = await host(async () => reply(`answer ${++calls}`));
    const abortController = new AbortController();
    const compact = mode.endsWith("compact");
    const input = compact ? { parsed: { kind: "compact" as const, args: "" }, context: {} } : undefined;
    const previous = query({ prompt: "first", options: { zpi: { ...zpi, input }, abortController } });
    let next: Promise<void> | undefined;
    let interrupted: ReturnType<typeof previous.interrupt> | undefined;
    const unsubscribe = zpi.session.subscribe((event) => {
      if (event.type !== (compact ? "command_result" : "agent_settled") || next) return;
      next = zpi.session.prompt("second");
      if (compact)
        queueMicrotask(() => {
          interrupted = previous.interrupt();
        });
      if (mode === "interrupt") interrupted = previous.interrupt();
      if (mode === "close") previous.close();
      if (mode === "abort") abortController.abort();
    });
    const messages = await collect(previous);
    await Promise.all([next, interrupted]);
    unsubscribe();
    expect(calls).toBe(compact ? 1 : 2);
    expect(zpi.session.messages.slice(-2)).toMatchObject([
      { role: "user", content: "second" },
      { role: "assistant", content: [{ type: "text", text: `answer ${calls}` }] },
    ]);
    expect(JSON.stringify(messages)).not.toContain(`answer ${calls}`);
  },
);

test("an active borrowed query can interrupt its own model request", async () => {
  const started = deferred(),
    release = deferred();
  const zpi = await host(async () => {
    started.resolve();
    await release.promise;
    return reply("late");
  });
  const response = query({ prompt: "active", options: { zpi } });
  const messages = collect(response);
  await started.promise;
  const interrupt = response.interrupt();
  release.resolve();
  await interrupt;
  expect((await messages).at(-1)).toMatchObject({
    subtype: "error_during_execution",
    errors: ["Query interrupted"],
  });
  expect(zpi.session.isIdle).toBe(true);
});

test("a throwing task unsubscriber does not skip host cleanup after early return", async () => {
  const zpi = await host(async () => reply("unused"));
  const flush = vi.spyOn(zpi.sessionManager, "flushAsync");
  const unsubscribe = vi.fn(() => {
    throw new Error("host unsubscribe failed");
  });
  const response = query({
    prompt: "unused",
    options: { zpi: { ...zpi, taskControl: { stopTask: async () => {}, subscribe: () => unsubscribe } } },
  });
  await response.getContextUsage();
  flush.mockRejectedValueOnce(new Error("later cleanup error"));
  await expect(response.return()).rejects.toThrow("host unsubscribe failed");
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(flush).toHaveBeenCalledOnce();
  expect(await response.next()).toMatchObject({ done: true });
  expect(zpi.session.isIdle).toBe(true);
});

test("iterator completion reports a failing host cleanup once and settles", async () => {
  const zpi = await host(async () => reply("done"));
  const unsubscribe = vi.fn(() => {
    throw new Error("host unsubscribe failed");
  });
  const response = query({
    prompt: "finish",
    options: { zpi: { ...zpi, taskControl: { stopTask: async () => {}, subscribe: () => unsubscribe } } },
  });
  await expect(collect(response)).rejects.toThrow("host unsubscribe failed");
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(await response.next()).toMatchObject({ done: true });
  expect(zpi.session.isIdle).toBe(true);
});
