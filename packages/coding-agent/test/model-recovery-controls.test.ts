import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  emptyAssistant,
  type ModelRetryStatus,
  type TranscriptContext,
} from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { fakeConfig, fakeModel } from "../../../tests/fake-server.ts";
import { directory } from "./helpers/session-fixture.ts";

afterEach(() => vi.useRealTimers());

it.each(["prepareRequest", "beforeModelRequest", "beginAssistantStep"])(
  "stop during %s prevents later request hooks and preserves a usable transcript",
  async (stage) => {
    const cwd = await directory();
    const manager = SessionManager.create(cwd, join(cwd, "sessions"));
    const runtime = await ModelRuntime.create();
    const requests: TranscriptContext[] = [];
    runtime.registerProvider("fake", {
      models: [fakeConfig("")],
      streamSimple(model, context) {
        requests.push(context);
        const events = createAssistantMessageEventStream();
        events.end({ ...emptyAssistant(model), content: [{ type: "text", text: "ready" }] });
        return events;
      },
    });
    const beforeModelRequest = vi.fn();
    const modelRequestOptions = vi.fn(() => ({}));
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: runtime,
      sessionManager: manager,
      resourceLoader: new StaticResourceLoader(),
      beforeModelRequest,
      modelRequestOptions,
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const prepare = manager.prepareRequest.bind(manager);
    const begin = manager.beginAssistantStep.bind(manager);
    const steps = vi.spyOn(manager, "beginAssistantStep");
    if (stage === "prepareRequest")
      vi.spyOn(manager, "prepareRequest").mockImplementationOnce(async (...args) => {
        const context = await prepare(...args);
        entered.resolve();
        await release.promise;
        return context;
      });
    else if (stage === "beginAssistantStep")
      steps.mockImplementationOnce(async (message) => {
        await begin(message);
        entered.resolve();
        await release.promise;
      });
    else beforeModelRequest.mockImplementationOnce(() => void session.abort());
    try {
      const running = session.prompt("first");
      if (stage !== "beforeModelRequest") {
        await entered.promise;
        const stop = session.abort();
        release.resolve();
        await stop;
      }
      await running;
      expect(session.isIdle).toBe(true);
      expect(requests).toHaveLength(0);
      expect(beforeModelRequest).toHaveBeenCalledTimes(stage === "prepareRequest" ? 0 : 1);
      expect(steps).toHaveBeenCalledTimes(stage === "beginAssistantStep" ? 1 : 0);
      expect(modelRequestOptions).not.toHaveBeenCalled();
      await session.prompt("next");
      expect(requests).toHaveLength(1);
      expect(modelRequestOptions).toHaveBeenCalledOnce();
      const reopened = SessionManager.open(manager.getSessionFile() as string);
      const assistants = reopened
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
        );
      expect(assistants).toMatchObject([
        { stopReason: "aborted", content: [] },
        { stopReason: "stop", content: [{ text: "ready" }] },
      ]);
    } finally {
      release.resolve();
      session.dispose();
    }
  },
);

it.each([false, true])("stop wins over a just-released retry backoff (pending guide=%s)", async (guide) => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  let requests = 0;
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model) {
      const events = createAssistantMessageEventStream();
      if (++requests === 1)
        events.end({ ...emptyAssistant(model), stopReason: "error", errorMessage: "network error" });
      else events.end({ ...emptyAssistant(model), content: [{ type: "text", text: "next run" }] });
      return events;
    },
  });
  const manager = SessionManager.inMemory(cwd);
  const settle = vi.spyOn(manager, "settleInputs");
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({ retry: { baseDelayMs: 60_000 } }),
  });
  const backoff = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (event.type === "model_retry" && event.status?.origin === "auto") backoff.resolve();
  });
  try {
    const running = session.prompt("retry");
    await backoff.promise;
    if (guide) expect(session.steer("cancel me", { inputId: "guide" })).toBe(true);
    expect(session.retryModelRequest()).toBe(!guide);
    // The backoff has resolved, but its continuation has not resumed yet.
    await Promise.all([session.abort(), running]);
    expect(requests).toBe(1);
    expect(session.isIdle).toBe(true);
    expect(session.retryModelRequest()).toBe(false);
    expect(settle).toHaveBeenCalledWith(guide ? ["guide"] : [], "cancelled", "turn_cancelled");
    await session.prompt("next");
    expect(requests).toBe(2);
    expect(session.messages.some((m) => m.role === "user" && m.inputId === "guide")).toBe(false);
    expect(session.messages.at(-1)).toMatchObject({ content: [{ text: "next run" }] });
  } finally {
    session.dispose();
  }
});

it("a guide wakes retry backoff and reaches the next request without advancing the timer", async () => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  const contexts: TranscriptContext[] = [];
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model, context) {
      contexts.push(context);
      const stream = createAssistantMessageEventStream();
      if (contexts.length === 1)
        stream.end({ ...emptyAssistant(model), stopReason: "error", errorMessage: "network error" });
      else stream.end({ ...emptyAssistant(model), content: [{ type: "text", text: "recovered" }] });
      return stream;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({ retry: { baseDelayMs: 60_000 } }),
  });
  const backoff = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (event.type === "model_retry" && event.status) backoff.resolve();
  });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = session.prompt("initial");
    await backoff.promise;
    expect(session.steer("new instruction")).toBe(true);
    await run;
    expect(contexts).toHaveLength(2);
    expect(contexts[1].messages.at(-1)).toMatchObject({ role: "user", content: "new instruction" });
    expect(session.messages.at(-1)).toMatchObject({ content: [{ text: "recovered" }] });
  } finally {
    session.dispose();
  }
});

it("stop when reactive compaction finishes prevents its continuation", async () => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  const manager = SessionManager.inMemory(cwd);
  for (const round of [1, 2]) {
    manager.appendMessage({ role: "user", content: `earlier question ${round}`, timestamp: round });
    manager.appendMessage({
      ...emptyAssistant(fakeModel("")),
      content: [{ type: "text", text: `earlier answer ${round}` }],
    });
  }
  let requests = 0;
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model) {
      const events = createAssistantMessageEventStream();
      if (++requests === 1)
        events.end({
          ...emptyAssistant(model),
          stopReason: "error",
          errorMessage: "maximum context length is 2000 tokens",
        });
      else events.end({ ...emptyAssistant(model), content: [{ type: "text", text: "summary" }] });
      return events;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: new StaticResourceLoader(),
    compaction: { reserveTokens: 100, keepRecentTokens: 0 },
  });
  let stopping: Promise<void> | undefined;
  session.subscribe((event) => {
    if (event.type === "compaction" && event.status === "completed") stopping = session.abort();
  });
  try {
    await session.prompt("overflow");
    expect(stopping).toBeDefined();
    await stopping;
    expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(requests).toBe(2);
    expect(session.isIdle).toBe(true);
  } finally {
    session.dispose();
  }
});

it("guidance interrupts a stalled request without a retry or replaying a completed write", async () => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  const contexts: TranscriptContext[] = [];
  const signals: AbortSignal[] = [];
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model, context, options) {
      contexts.push(structuredClone(context));
      if (options?.signal) signals.push(options.signal);
      const events = createAssistantMessageEventStream();
      const output = emptyAssistant(model);
      if (contexts.length === 1) {
        output.content = [
          { type: "toolCall", id: "once", name: "write", arguments: { path: "once.txt", content: "once" } },
        ];
        output.stopReason = "toolUse";
        events.end(output);
      } else if (contexts.length >= 3) {
        output.content = [{ type: "text", text: "recovered" }];
        events.end(output);
      }
      return events;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
  });
  let writes = 0;
  const retries: ModelRetryStatus[] = [];
  session.subscribe((event) => {
    if (event.type === "tool_execution_start" && event.toolName === "write") writes++;
    if (event.type === "model_retry" && event.status) retries.push(event.status);
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const running = session.prompt("write once");
  try {
    await vi.waitFor(() => expect(contexts).toHaveLength(2), { interval: 1 });
    expect(
      session.steer("use this revised requirement", {
        inputId: "retry-guide",
        userGuide: { text: "use this revised requirement", attachments: [], fileReferences: [] },
      }),
    ).toBe(true);
    expect(session.retryModelRequest()).toBe(false);
    expect(signals[1].reason).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(contexts).toHaveLength(3);
    await running;
    expect(writes).toBe(1);
    expect(await readFile(join(cwd, "once.txt"), "utf8")).toBe("once");
    expect(contexts[2].messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
    expect(contexts[2].messages.filter((message) => message.role === "user").at(-1)).toMatchObject({
      content: expect.stringContaining("use this revised requirement"),
      inputId: "retry-guide",
    });
    expect(retries).toEqual([]);
    expect(session.messages.at(-1)).toMatchObject({ content: [{ text: "recovered" }] });
    expect(session.retryModelRequest()).toBe(false);
  } finally {
    session.dispose();
  }
});

it.each(["request", "backoff"])(
  "distinguishes a manual retry during %s from a later automatic recovery",
  async (stage) => {
    const cwd = await directory();
    const runtime = await ModelRuntime.create();
    const responses: ReturnType<typeof createAssistantMessageEventStream>[] = [];
    runtime.registerProvider("fake", {
      models: [fakeConfig("")],
      streamSimple(model) {
        const events = createAssistantMessageEventStream();
        responses.push(events);
        if (responses.length === 1 && stage === "backoff")
          events.end({ ...emptyAssistant(model), stopReason: "error", errorMessage: "network error" });
        return events;
      },
    });
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: runtime,
      sessionManager: SessionManager.inMemory(cwd),
      resourceLoader: new StaticResourceLoader(),
      settingsManager: SettingsManager.inMemory({ retry: { baseDelayMs: 60_000 } }),
    });
    const retries: ModelRetryStatus[] = [];
    session.subscribe((event) => {
      if (event.type === "model_retry" && event.status) retries.push(event.status);
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const running = session.prompt("retry");
    try {
      await vi.waitFor(() => expect(responses).toHaveLength(1), { interval: 1 });
      if (stage === "backoff")
        await vi.waitFor(() => expect(retries.at(-1)?.origin).toBe("auto"), { interval: 1 });
      expect(session.retryModelRequest()).toBe(true);
      expect(retries.at(-1)?.origin).toBe("manual");
      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(() => expect(responses).toHaveLength(2), { interval: 1 });
      expect(retries.at(-1)?.origin).toBe("manual");
      responses[1].end({
        ...emptyAssistant(session.model),
        stopReason: "error",
        errorMessage: "network error",
      });
      await vi.waitFor(() => expect(retries.at(-1)).toMatchObject({ origin: "auto", attempt: 2 }), {
        interval: 1,
      });
    } finally {
      await session.abort();
      await running;
      session.dispose();
    }
  },
);

it("ends recovery at its absolute deadline despite arriving output and resets the budget for new prompts", async () => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  let calls = 0;
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model, _context, options) {
      const events = createAssistantMessageEventStream();
      const output = emptyAssistant(model);
      calls++;
      if (calls === 1)
        setTimeout(() => events.end({ ...output, stopReason: "error", errorMessage: "network error" }), 50);
      else if (calls === 2) {
        const timer = setInterval(() => {
          output.content = [{ type: "text", text: "still streaming" }];
          events.push({ type: "text_delta", contentIndex: 0, delta: "still streaming", partial: output });
        }, 25);
        options?.signal?.addEventListener("abort", () => clearInterval(timer), { once: true });
      } else events.end({ ...output, content: [{ type: "text", text: "new prompt" }] });
      return events;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({
      streamIdleTimeoutMs: 1_000,
      retry: { baseDelayMs: 0, maxElapsedMs: 250 },
    }),
  });
  vi.useFakeTimers();
  try {
    const running = session.prompt("recover");
    await vi.advanceTimersByTimeAsync(1_400);
    await running;
    expect(calls).toBe(2);
    expect(session.messages.at(-1)).toMatchObject({
      stopReason: "error",
      errorDetails: { code: "MODEL_RECOVERY_DEADLINE" },
    });
    await session.prompt("new prompt");
    expect(calls).toBe(3);
    expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    session.dispose();
  }
});

it("does not spend the recovery budget while a long initial response is producing output", async () => {
  const cwd = await directory();
  const runtime = await ModelRuntime.create();
  let calls = 0;
  runtime.registerProvider("fake", {
    models: [fakeConfig("")],
    streamSimple(model) {
      const events = createAssistantMessageEventStream();
      const output = emptyAssistant(model);
      if (++calls === 1) {
        const timer = setInterval(() => {
          output.content = [{ type: "text", text: "initial output" }];
          events.push({ type: "text_delta", contentIndex: 0, delta: "initial output", partial: output });
        }, 25);
        setTimeout(() => {
          clearInterval(timer);
          events.end({ ...output, stopReason: "error", errorMessage: "network error" });
        }, 250);
      } else events.end({ ...output, content: [{ type: "text", text: "recovered" }] });
      return events;
    },
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({
      streamIdleTimeoutMs: 100,
      retry: { baseDelayMs: 0, maxElapsedMs: 100 },
    }),
  });
  vi.useFakeTimers();
  try {
    const running = session.prompt("long answer");
    await vi.advanceTimersByTimeAsync(300);
    await running;
    expect(calls).toBe(2);
    expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop", content: [{ text: "recovered" }] });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    session.dispose();
  }
});

it.each(["request", "backoff"])(
  "retries compaction during %s without cancelling the compact operation",
  async (stage) => {
    const cwd = await directory();
    const runtime = await ModelRuntime.create();
    let calls = 0;
    runtime.registerProvider("fake", {
      models: [fakeConfig("")],
      streamSimple(model) {
        const events = createAssistantMessageEventStream();
        const output = {
          ...emptyAssistant(model),
          content: [{ type: "text" as const, text: "summary ".repeat(100) }],
        };
        calls++;
        if (calls !== 2) events.end(output);
        else if (stage === "backoff")
          events.end({ ...output, stopReason: "error", errorMessage: "network error" });
        return events;
      },
    });
    const manager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: runtime,
      sessionManager: manager,
      resourceLoader: new StaticResourceLoader(),
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: stage === "backoff", baseDelayMs: 60_000 },
        compaction: { enabled: false, keepRecentTokens: 0 },
      }),
    });
    const retries: ModelRetryStatus[] = [];
    session.subscribe((event) => {
      if (event.type === "model_retry" && event.status) retries.push(event.status);
    });
    try {
      await session.prompt("task");
      vi.useFakeTimers();
      const compacting = session.compact();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      expect(session.retryModelRequest()).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      await compacting;
      expect(calls).toBe(3);
      expect(retries.at(-1)?.origin).toBe("manual");
      expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
      expect(session.isIdle).toBe(true);
      expect(session.retryModelRequest()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.dispose();
    }
  },
);
