import { type DesktopEventEnvelope, emptySession, reduceSession } from "@zpi-dev/ui";
import { afterEach, expect, it, vi } from "vitest";
import { shallow } from "zustand/shallow";
import { deferred } from "../../../tests/fake-server.ts";
import { sessionActivityAt } from "../src/main/session-activity.ts";
import { selectAppState, selectTaskRecords } from "../src/renderer/app-state.ts";
import type { DesktopBridge, PublicSettings, SessionRecord, SessionSnapshot } from "../src/shared/bridge.ts";
import { eventBatchMaxEvents } from "../src/shared/event-batches.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["missing", "partial"])(
  "loads only through the page completing a %s reading anchor even if the old cursor was zero",
  async (kind) => {
    const f = await setup();
    const run = (n: number) => ({
      runId: `run-${n}`,
      status: "completed" as const,
      startedAt: 1,
      userMessage: "Question",
      orderedBlocks: [],
      finalAnswerBlockIds: [],
    });
    const first = kind === "partial" ? { ...run(85), userMessage: "", historyContinuation: true } : run(90);
    Object.assign(f.snapshot, { historyCursor: 90, view: { ...f.snapshot.view, runs: [first] } });
    localStorage.setItem(
      `zpi.reading.${f.session.id}`,
      JSON.stringify({ top: 50_000, following: false, cursor: 0, runId: "run-85", offset: 9 }),
    );
    const page = vi.fn(async () => ({
      ok: true,
      value: { cursor: 80, view: { ...f.snapshot.view, runs: [run(85)] } },
    }));
    Object.assign(f.bridge, { getHistoryPage: page });
    await f.store.selectSession(f.session.id);
    expect(page).toHaveBeenCalledExactlyOnceWith(f.session.id, 90);
    expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(80);
    f.unsubscribe();
  },
);

it("keeps unloaded suggestion defaults stable across unrelated app updates", async () => {
  const f = await setup();
  const first = selectAppState(f.store.useStore.getState()).activeSuggestions;
  expect(selectAppState({ ...f.store.useStore.getState(), errorVersion: 1 }).activeSuggestions).toBe(first);
  f.unsubscribe();
});

async function setup() {
  vi.resetModules();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  let emit!: (events: readonly DesktopEventEnvelope[]) => void;
  let beforeQuit!: () => Promise<void>;
  let settingsChanged!: Parameters<DesktopBridge["onSettings"]>[0];
  const session: SessionRecord = {
    id: "session",
    title: "Task",
    projectId: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const snapshot = {
    session,
    view: { sessionId: session.id, title: session.title, seq: 0, runs: [] },
    seq: 0,
  };
  const bridge = {
    listProjects: vi.fn(async () => ({ ok: true, value: [] })),
    listRecentSessions: vi.fn(async () => ({ ok: true, value: [session] })),
    getSettings: vi.fn(async () => ({ ok: true, value: {} })),
    onSettings: (listener: typeof settingsChanged) => {
      settingsChanged = listener;
      return () => {};
    },
    activateSession: vi.fn(async () => ({ ok: true, value: { unreadAt: undefined } })),
    getDraft: vi.fn(async () => ({
      ok: true,
      value: { text: "", fileReferences: [], selection: [0, 0], revision: 0 },
    })),
    saveDraft: vi.fn(async () => ({ ok: true, value: undefined })),
    closeSideChat: vi.fn(async () => ({ ok: true, value: undefined })),
    createSession: vi.fn(async (_projectId: string | null) => ({
      ok: true,
      value: { ...session, id: "created", draft: true },
    })),
    getSessionSnapshot: vi.fn(async (_id?: string) => ({ ok: true, value: snapshot })),
    listSessionCustomCommands: vi.fn(async () => ({
      ok: true,
      value: { commands: [], diagnostics: [], directoryPath: "/fixture/.zpi/commands", subagents: [] },
    })),
    listCommands: vi.fn(async () => ({
      ok: true,
      value: [] as ReturnType<typeof import("@zpi-dev/coding-agent").listCommands>,
    })),
    listSessionSkills: vi.fn(async (_id?: string) => ({ ok: true, value: { skills: [], diagnostics: [] } })),
    onEvents: vi.fn((listener: typeof emit) => {
      emit = listener;
      return () => {};
    }),
    onBeforeQuit: vi.fn((listener: typeof beforeQuit) => {
      beforeQuit = listener;
      return () => {};
    }),
    logError: vi.fn(),
  };
  const window = Object.assign(new EventTarget(), { zpi: bridge });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  const store = await import("../src/renderer/store.ts");
  store.useStore.setState({ sessions: new Map([[session.id, session]]) });
  const unsubscribe = store.subscribeEvents();
  return {
    store,
    bridge,
    controls: {
      selection: null,
      presets: [],
      selectionValid: false,
      model: null,
      thinkingLevel: "off",
      lastThinkingLevel: "off",
      thinkingLevels: [],
      diagnostics: [],
      usage: { contextWindow: 0, inputTokens: null, percent: null, timestamp: null, source: "unknown" },
    } satisfies SessionSnapshot["controls"],
    snapshot,
    session,
    window,
    document,
    unsubscribe,
    settingsChanged,
    beforeQuit: () => beforeQuit(),
    emit: (event: DesktopEventEnvelope) => emit([event]),
    batch: (events: readonly DesktopEventEnvelope[]) => emit(events),
    frame: () => {
      for (const callback of frames.splice(0)) callback(0);
    },
  };
}

it("reports friendly error copy while retaining diagnostics and replacing identical notifications", async () => {
  const f = await setup();
  const error = new Error("not_found: 文件不存在：/private/example/missing.md");
  f.store.report(error);
  expect(f.store.useStore.getState().error).toContain("找不到文件");
  expect(f.store.useStore.getState().error).not.toMatch(/not_found|\/private\//);
  expect(f.bridge.logError).toHaveBeenCalledWith(expect.objectContaining({ message: error.message }));
  const version = f.store.useStore.getState().errorVersion;
  f.store.report(error);
  expect(f.store.useStore.getState().errorVersion).toBe(version + 1);
  f.unsubscribe();
});

it("sidebar changes skip list refresh and survive an older pending task response", async () => {
  const f = await setup();
  const settings = { interface: { sidebarCollapsed: true } } as PublicSettings;
  f.bridge.listRecentSessions.mockResolvedValueOnce({
    ok: true,
    value: [{ ...f.session, title: "Updated" }],
  });
  const pending = f.store.refresh();
  f.settingsChanged(settings, false);
  await pending;
  expect(f.bridge.listProjects).toHaveBeenCalledOnce();
  expect(f.bridge.listRecentSessions).toHaveBeenCalledOnce();
  expect(f.bridge.getSettings).toHaveBeenCalledOnce();
  const state = f.store.useStore.getState();
  expect(state.settings).toBe(settings);
  expect(state.sessions.get(f.session.id)?.title).toBe("Updated");
  f.settingsChanged(settings);
  expect(f.bridge.listRecentSessions).toHaveBeenCalledTimes(2);
  f.unsubscribe();
});

it.each([false, true])(
  "keeps the latest suggestions when an older refresh finishes last (error=%s)",
  async (fail) => {
    const f = await setup();
    const gate = deferred();
    f.bridge.listCommands
      .mockImplementationOnce(async () => {
        await gate.promise;
        if (fail) throw new Error("outdated lookup failed");
        return { ok: true, value: [{ name: "old", description: "Outdated" }] };
      })
      .mockResolvedValueOnce({ ok: true, value: [{ name: "new", description: "Current" }] });
    const first = f.store.refreshSuggestions(f.session.id);
    await f.store.refreshSuggestions(f.session.id);
    gate.resolve();
    await expect(first).resolves.toBeUndefined();
    expect(
      f.store.useStore
        .getState()
        .suggestions.get(f.session.id)
        ?.map((item) => item.name),
    ).toEqual(["new"]);
    f.unsubscribe();
  },
);

it("suggestion refreshes are isolated by session and can retry after the latest failure", async () => {
  const f = await setup();
  const gate = deferred();
  f.bridge.listCommands
    .mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true, value: [{ name: "first", description: "First session" }] };
    })
    .mockResolvedValueOnce({ ok: true, value: [{ name: "second", description: "Second session" }] });
  const first = f.store.refreshSuggestions(f.session.id);
  await f.store.refreshSuggestions("another-session");
  gate.resolve();
  await first;
  expect(f.store.useStore.getState().suggestions.get(f.session.id)?.[0].name).toBe("first");
  expect(f.store.useStore.getState().suggestions.get("another-session")?.[0].name).toBe("second");
  f.bridge.listCommands.mockRejectedValueOnce(new Error("latest lookup failed"));
  await expect(f.store.refreshSuggestions(f.session.id)).rejects.toThrow("latest lookup failed");
  await f.store.refreshSuggestions(f.session.id);
  expect(f.store.useStore.getState().suggestions.get(f.session.id)).toEqual([]);
  f.unsubscribe();
});

it("keeps a late input-scoped failure off a draft changed after submit", async () => {
  const f = await setup();
  f.store.useStore.setState({ selected: f.session.id });
  f.store.drafts.set(f.session.id, { text: "old", fileReferences: [], attachments: [], pending: 0 });
  const revision = f.store.drafts.revision(f.session.id);
  f.store.report(new Error("not_found: 文件不存在：/private/missing.md"), {
    input: f.session.id,
    revision,
  });
  expect(f.store.drafts.get(f.session.id)?.error).toContain("找不到文件");
  expect(f.store.useStore.getState().error).toBeUndefined();

  f.store.drafts.set(f.session.id, { text: "new", fileReferences: [], attachments: [], pending: 0 });
  f.store.report(new Error("not_found: 文件不存在：/private/missing.md"), {
    input: f.session.id,
    revision,
  });
  expect(f.store.drafts.get(f.session.id)?.error).toBeUndefined();
  expect(f.store.useStore.getState().error).toBe(
    "上一次发送失败：找不到文件“missing.md”，请确认文件是否已移动或删除。",
  );
  f.unsubscribe();
});

it("lists built-in commands without auxiliary slash shortcuts", async () => {
  const f = await setup();
  const { listCommands } = await import("@zpi-dev/coding-agent");
  const { builtinPlugins } = await import("@zpi-dev/builtin-plugins");
  f.bridge.listCommands.mockResolvedValue({
    ok: true,
    value: listCommands(builtinPlugins.flatMap((plugin) => plugin.commands ?? [])),
  });
  await f.store.refreshSuggestions(f.session.id);
  const names = f.store.useStore
    .getState()
    .suggestions.get(f.session.id)
    ?.map((item) => item.name);
  expect(names).toContain("init");
  expect(names).toContain("compact");
  expect(names).not.toContain("side");
  expect(names).not.toContain("btw");
  f.unsubscribe();
});

it("opens a manual auxiliary chat once without submitting a prompt", async () => {
  const f = await setup();
  const child = { ...f.session, id: "manual-side", parentSessionId: f.session.id };
  const createSideChat = vi.fn(async () => ({ ok: true, value: child }));
  const submitInput = vi.fn();
  Object.assign(f.bridge, { createSideChat, submitInput });
  f.bridge.getSessionSnapshot.mockResolvedValue({
    ok: true,
    value: { session: child, view: { ...f.snapshot.view, sessionId: child.id }, seq: 0 },
  });
  f.store.useStore.setState({ selected: f.session.id });
  const { openSideChat, usePane } = await import("../src/renderer/pane-store.ts");
  await Promise.all([openSideChat(f.session.id), openSideChat(f.session.id)]);
  expect(createSideChat).toHaveBeenCalledExactlyOnceWith(f.session.id);
  expect(submitInput).not.toHaveBeenCalled();
  expect(usePane.getState()).toMatchObject({
    open: true,
    active: usePane.getState().tabs[0].id,
    tabs: [{ type: "side-chat", sessionId: f.session.id, childSessionId: child.id }],
  });
  expect(f.store.drafts.get(child.id)?.text).toBe("");
  f.unsubscribe();
});

it("side-chat streaming keeps the main app selection stable without losing activity or deltas", async () => {
  const f = await setup();
  const child = { ...f.session, id: "side", parentSessionId: f.session.id };
  f.store.useStore.setState({
    selected: f.session.id,
    sessions: new Map([
      [f.session.id, f.session],
      [child.id, child],
    ]),
    views: new Map([[child.id, { sessionId: child.id, title: "Side", seq: 0, runs: [] }]]),
  });
  const app = selectAppState(f.store.useStore.getState());
  const tasks = selectTaskRecords(f.store.useStore.getState());
  let broadChanges = 0;
  let appChanges = 0;
  const off = f.store.useStore.subscribe((state, previous) => {
    if (state.sessions !== previous.sessions) broadChanges++;
    if (!shallow(selectAppState(state), app) || !shallow(selectTaskRecords(state), tasks)) appChanges++;
  });
  let seq = 0;
  const emit = (event: DesktopEventEnvelope["event"]) => {
    f.emit({ sessionId: child.id, runId: "run", seq: ++seq, activityAt: seq * 10, event });
    f.frame();
  };
  emit({ type: "started", text: "Side question", startedAt: 10, modelLabel: "model" });
  emit({ type: "block_start", messageId: "message", contentIndex: 0, kind: "text" });
  for (let i = 0; i < 100; i++)
    emit({ type: "block_delta", messageId: "message", contentIndex: 0, delta: "x" });
  expect(broadChanges).toBe(102);
  expect(appChanges).toBe(0);
  expect(f.store.useStore.getState().sessions.get(child.id)).toMatchObject({
    updatedAt: 1020,
    activitySeq: 102,
    running: true,
  });
  expect(f.store.useStore.getState().views.get(child.id)?.runs[0].orderedBlocks[0]).toMatchObject({
    text: "x".repeat(100),
  });
  off();
  f.unsubscribe();
});

it("main app selectors retain active streaming, history, task metadata and unread updates", async () => {
  const f = await setup();
  f.store.useStore.setState({
    selected: f.session.id,
    views: new Map([[f.session.id, f.snapshot.view]]),
  });
  const before = selectAppState(f.store.useStore.getState());
  const tasks = selectTaskRecords(f.store.useStore.getState());
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    activityAt: 10,
    event: { type: "started", text: "hello", startedAt: 10, modelLabel: "model" },
  });
  f.frame();
  expect(selectAppState(f.store.useStore.getState()).activeView).not.toBe(before.activeView);
  expect(shallow(selectTaskRecords(f.store.useStore.getState()), tasks)).toBe(false);
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 2,
    activityAt: 20,
    event: { type: "settled", status: "completed", endedAt: 20, unreadAt: 20 },
  });
  f.frame();
  expect(selectAppState(f.store.useStore.getState()).activeRecord).toMatchObject({
    updatedAt: 20,
    unreadAt: 20,
    running: false,
  });
  f.store.useStore.setState({ historyCursors: new Map([["side", 50]]), historyLoading: new Set(["side"]) });
  const selected = selectAppState(f.store.useStore.getState());
  f.store.useStore.setState({ historyCursors: new Map([["side", 10]]), historyLoading: new Set() });
  expect(shallow(selectAppState(f.store.useStore.getState()), selected)).toBe(true);
  f.store.useStore.setState({
    historyCursors: new Map([[f.session.id, 10]]),
    historyLoading: new Set([f.session.id]),
  });
  expect(selectAppState(f.store.useStore.getState())).toMatchObject({
    historyCursor: 10,
    loadingEarlier: true,
  });
  f.unsubscribe();
});

it("keeps task-list records stable during content streaming and publishes sampled activity and terminal state", async () => {
  const f = await setup();
  f.store.useStore.setState({ selected: f.session.id, views: new Map([[f.session.id, f.snapshot.view]]) });
  let seq = 0;
  let now = 10_000;
  const emit = (event: DesktopEventEnvelope["event"]) => {
    const record = f.store.useStore.getState().sessions.get(f.session.id);
    if (!record) throw new Error("Missing fixture session");
    const activityAt = sessionActivityAt(event, record.updatedAt, now);
    f.emit({ sessionId: f.session.id, runId: "run", seq: ++seq, event, activityAt });
    f.frame();
  };
  emit({ type: "started", text: "hello", startedAt: now, modelLabel: "m" });
  emit({ type: "block_start", messageId: "m", contentIndex: 0, kind: "text" });
  const records = f.store.useStore.getState().sessions;
  const tasks = selectTaskRecords(f.store.useStore.getState());
  const view = selectAppState(f.store.useStore.getState()).activeView;
  for (let i = 0; i < 100; i++) {
    now += 10;
    emit({ type: "block_delta", messageId: "m", contentIndex: 0, delta: "x" });
  }
  expect(f.store.useStore.getState().sessions).toBe(records);
  expect(shallow(selectTaskRecords(f.store.useStore.getState()), tasks)).toBe(true);
  expect(selectAppState(f.store.useStore.getState()).activeView).not.toBe(view);
  expect(f.store.useStore.getState().views.get(f.session.id)?.runs[0].orderedBlocks[0]).toMatchObject({
    text: "x".repeat(100),
  });
  now = 15_000;
  emit({ type: "block_delta", messageId: "m", contentIndex: 0, delta: "y" });
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.updatedAt).toBe(now);
  emit({ type: "settled", status: "error", endedAt: now + 1, error: "failed", unreadAt: now + 1 });
  expect(selectAppState(f.store.useStore.getState()).activeRecord).toMatchObject({
    status: "error",
    running: false,
    updatedAt: now + 1,
    unreadAt: now + 1,
  });
  f.unsubscribe();
});

it("ignores replayed and unknown events without replacing maps or notifying subscribers", async () => {
  const f = await setup();
  f.store.useStore.setState({ views: new Map([[f.session.id, f.snapshot.view]]) });
  const event: DesktopEventEnvelope = {
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    activityAt: 10,
    event: { type: "started", text: "hello", startedAt: 10, modelLabel: "model" },
  };
  f.emit(event);
  f.frame();
  const state = f.store.useStore.getState();
  const changed = vi.fn();
  const off = f.store.useStore.subscribe(changed);
  f.emit(event);
  f.frame();
  f.emit({ ...event, sessionId: "closed" });
  f.frame();
  expect(f.store.useStore.getState()).toBe(state);
  expect(changed).not.toHaveBeenCalled();
  off();
  f.unsubscribe();
});

it.each([true, false])(
  "replays a batch spanning the pending snapshot watermark exactly once (frame=%s)",
  async (frame) => {
    const f = await setup();
    const gate = deferred();
    const events: DesktopEventEnvelope[] = [
      {
        sessionId: f.session.id,
        runId: "run",
        seq: 1,
        event: { type: "started", text: "hello", startedAt: 1, modelLabel: "fake" },
      },
      {
        sessionId: f.session.id,
        runId: "run",
        seq: 2,
        event: { type: "block_start", messageId: "m", contentIndex: 0, kind: "text" },
      },
      ...["a", "b", "c"].map(
        (delta, i): DesktopEventEnvelope => ({
          sessionId: f.session.id,
          runId: "run",
          seq: i + 3,
          event: { type: "block_delta", messageId: "m", contentIndex: 0, delta },
        }),
      ),
    ];
    const view = events.slice(0, 4).reduce(reduceSession, emptySession(f.session.id));
    Object.assign(f.snapshot, { seq: 4, view });
    f.bridge.getSessionSnapshot.mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true, value: f.snapshot };
    });
    const selecting = f.store.selectSession(f.session.id);
    await vi.waitFor(() => expect(f.bridge.getSessionSnapshot).toHaveBeenCalledOnce());
    f.batch(events);
    if (frame) f.frame();
    gate.resolve();
    await selecting;
    const restored = f.store.useStore.getState().views.get(f.session.id);
    expect(restored?.seq).toBe(5);
    expect(restored?.runs[0].orderedBlocks[0]).toMatchObject({ text: "abc" });
    f.unsubscribe();
  },
);

it("drains a full frame event budget even when animation frames have not run", async () => {
  const f = await setup();
  const prefix: DesktopEventEnvelope[] = [
    {
      sessionId: f.session.id,
      runId: "run",
      seq: 1,
      event: { type: "started", text: "hello", startedAt: 1, modelLabel: "fake" },
    },
    {
      sessionId: f.session.id,
      runId: "run",
      seq: 2,
      event: { type: "block_start", messageId: "m", contentIndex: 0, kind: "text" },
    },
  ];
  f.store.useStore.setState({
    views: new Map([[f.session.id, prefix.reduce(reduceSession, emptySession(f.session.id))]]),
  });
  f.batch(
    Array.from({ length: eventBatchMaxEvents }, (_, i) => ({
      sessionId: f.session.id,
      runId: "run",
      seq: i + 3,
      event: { type: "block_delta", messageId: "m", contentIndex: 0, delta: "x" },
    })),
  );
  expect(f.store.useStore.getState().views.get(f.session.id)?.runs[0].orderedBlocks[0]).toMatchObject({
    text: "x".repeat(eventBatchMaxEvents),
  });
  f.frame();
  f.unsubscribe();
});

it.each([false, true])(
  "keeps the latest successful task list when refreshes overlap (failure=%s)",
  async (failure) => {
    const f = await setup();
    const gate = deferred();
    f.bridge.listRecentSessions.mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true, value: [{ ...f.session, title: "first rename" }] };
    });
    const earlier = f.store.refresh();
    if (failure) {
      f.bridge.listRecentSessions.mockRejectedValueOnce(new Error("list unavailable"));
      await expect(f.store.refresh()).rejects.toThrow("list unavailable");
    } else {
      f.bridge.listRecentSessions.mockResolvedValueOnce({
        ok: true,
        value: [{ ...f.session, title: "latest" }],
      });
      await f.store.refresh();
    }
    gate.resolve();
    await earlier;
    expect(f.store.useStore.getState().sessions.get(f.session.id)?.title).toBe(
      failure ? "first rename" : "latest",
    );
    f.unsubscribe();
  },
);

it.each(["pin", "archive"])(
  "a late history snapshot cannot undo a newer %s in the sidebar",
  async (action) => {
    const f = await setup();
    const gate = deferred();
    f.bridge.getSessionSnapshot.mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true, value: f.snapshot };
    });
    const opening = f.store.selectSession(f.session.id);
    const pinned = { ...f.session, pinnedAt: 500 };
    f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: action === "pin" ? [pinned] : [] });
    await f.store.refresh();
    gate.resolve();
    await opening;
    const record = () => f.store.useStore.getState().sessions.get(f.session.id);
    const expected = action === "pin" ? pinned : undefined;
    expect(record()).toEqual(expected);
    f.store.accept({ ...f.snapshot, controls: f.controls });
    expect(record()).toEqual(expected);
    f.unsubscribe();
  },
);

it("does not reuse a running task as a draft when a pre-send list finishes late", async () => {
  const f = await setup();
  f.session.draft = true;
  const draft = { ...f.session, id: "sending" };
  f.store.useStore.setState({ sessions: new Map([[draft.id, draft]]) });
  f.bridge.listRecentSessions.mockResolvedValueOnce({ ok: true, value: [draft] });
  const loading = f.store.refresh();
  f.emit({
    sessionId: draft.id,
    runId: "run",
    seq: 1,
    activityAt: 20,
    event: { type: "started", text: "hello", startedAt: 20, modelLabel: "model" },
  });
  f.frame();
  await loading;
  expect(f.store.useStore.getState().sessions.get(draft.id)).toMatchObject({ running: true, draft: false });
  f.bridge.createSession.mockResolvedValueOnce({ ok: true, value: { ...f.session, draft: true } });
  expect(await f.store.newSession(null)).toBe(f.session.id);
  f.unsubscribe();
});

it("keeps newer read, title and question events without reordering the task", async () => {
  const f = await setup();
  const old = { ...f.session, unreadAt: 9, updatedAt: 9 };
  f.store.useStore.setState({ sessions: new Map([[old.id, old]]) });
  f.bridge.listRecentSessions.mockResolvedValueOnce({ ok: true, value: [old] });
  const loading = f.store.refresh();
  const common = { sessionId: old.id, runId: "run" };
  f.batch([
    { ...common, seq: 1, event: { type: "session_read", unreadAt: 9 } },
    { ...common, seq: 2, event: { type: "session_changed", title: "new" } },
    { ...common, seq: 3, event: { type: "question_changed", question: { id: "q", questions: [] } } },
  ]);
  f.frame();
  await loading;
  const row = f.store.useStore.getState().sessions.get(old.id);
  expect(row).toMatchObject({ title: "new", pendingQuestion: { id: "q" }, updatedAt: 9 });
  expect(row?.unreadAt).toBeUndefined();
  f.unsubscribe();
});

it("late list snapshots preserve newer activity and running facts while applying metadata", async () => {
  const f = await setup();
  const gate = deferred();
  f.bridge.listRecentSessions.mockImplementationOnce(async () => {
    await gate.promise;
    return {
      ok: true,
      value: [{ ...f.session, title: "renamed", pinnedAt: 500, updatedAt: 10, activitySeq: 1 }],
    };
  });
  const refreshing = f.store.refresh();
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 2,
    activityAt: 20,
    event: { type: "started", text: "hello", startedAt: 20, modelLabel: "model" },
  });
  f.frame();
  gate.resolve();
  await refreshing;
  expect(f.store.useStore.getState().sessions.get(f.session.id)).toMatchObject({
    title: "renamed",
    pinnedAt: 500,
    updatedAt: 20,
    activitySeq: 2,
    running: true,
  });
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    activityAt: 10,
    event: { type: "settled", status: "completed", endedAt: 10 },
  });
  f.frame();
  expect(f.store.useStore.getState().sessions.get(f.session.id)).toMatchObject({
    updatedAt: 20,
    activitySeq: 2,
    running: true,
  });
  f.unsubscribe();
});

it("snapshot failure replays both buffered and pending-frame events and allows a later retry", async () => {
  const f = await setup();
  const gate = deferred();
  f.bridge.getSessionSnapshot.mockImplementationOnce(async () => {
    await gate.promise;
    throw new Error("snapshot unavailable");
  });
  const selecting = f.store.selectSession(f.session.id);
  const rejection = expect(selecting).rejects.toThrow("snapshot unavailable");
  await vi.waitFor(() => expect(f.bridge.getSessionSnapshot).toHaveBeenCalledOnce());
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    event: { type: "started", text: "accepted", startedAt: 1, modelLabel: "model" },
  });
  f.frame();
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 2,
    event: { type: "settled", status: "completed", endedAt: 2 },
  });
  gate.resolve();
  await rejection;
  expect(f.store.useStore.getState().views.get(f.session.id)?.runs[0]).toMatchObject({
    userMessage: "accepted",
    status: "completed",
  });
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.status).toBe("completed");
  await f.store.selectSession(f.session.id);
  expect(f.bridge.getSessionSnapshot).toHaveBeenCalledTimes(2);
  f.unsubscribe();
});

it.each(["getSessionSnapshot", "activateSession", "getDraft"] as const)(
  "%s failure cannot expose an empty editor ahead of a saved draft",
  async (failed) => {
    const f = await setup();
    vi.useFakeTimers();
    const { id } = f.session;
    const gate = deferred();
    f.bridge.getDraft.mockImplementation(async () => {
      await gate.promise;
      return { ok: true, value: { text: "saved", revision: 9, selection: [2, 2], fileReferences: [] } };
    });
    f.bridge[failed].mockRejectedValueOnce(new Error("unavailable"));
    const selecting = expect(f.store.selectSession(id)).rejects.toThrow("unavailable");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.useStore.getState().views.has(id)).toBe(false);
    gate.resolve();
    await selecting;
    if (failed === "getDraft") await f.store.selectSession(id);
    expect(f.store.useStore.getState().views.has(id)).toBe(true);
    const draft = f.store.drafts.get(id);
    if (!draft) throw new Error("missing draft");
    expect(draft).toMatchObject({ text: "saved", selection: [2, 2] });
    expect(f.bridge.saveDraft).not.toHaveBeenCalled();
    f.store.drafts.set(id, { ...draft, text: "saved + edit" });
    await f.beforeQuit();
    expect(f.bridge.saveDraft).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.objectContaining({ text: "saved + edit", revision: 10 }),
    );
    f.unsubscribe();
  },
);

it("keeps the latest task selection when an earlier navigation waits for a draft save", async () => {
  const f = await setup();
  await f.store.selectSession(f.session.id);
  const gate = deferred();
  f.bridge.saveDraft.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: undefined };
  });
  const draft = f.store.drafts.get(f.session.id);
  if (!draft) throw new Error("draft missing");
  f.store.drafts.set(f.session.id, { ...draft, text: "unsaved draft" });
  const earlier = f.store.selectSession("other");
  expect(f.bridge.saveDraft).toHaveBeenCalledOnce();
  expect(f.store.useStore.getState().selected).toBe(f.session.id);
  // Clicking the still-selected row is a newer explicit intent, without another save wait.
  await f.store.selectSession(f.session.id);
  gate.resolve();
  await earlier;
  expect(f.store.useStore.getState().selected).toBe(f.session.id);
  expect(localStorage.getItem("zpi.selectedSession")).toBe(f.session.id);
  expect(f.bridge.activateSession).not.toHaveBeenCalledWith("other");
  expect(f.bridge.getSessionSnapshot).toHaveBeenCalledOnce();
  expect(f.store.drafts.get(f.session.id)?.text).toBe("unsaved draft");
  f.unsubscribe();
});

it.each(["scheduled", "in flight"])(
  "quitting waits for %s saves and subsequent draft changes",
  async (mode) => {
    const f = await setup();
    await f.store.selectSession(f.session.id);
    vi.useFakeTimers();
    const gate = deferred();
    f.bridge.saveDraft.mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true, value: undefined };
    });
    const update = (text: string) => {
      const draft = f.store.drafts.get(f.session.id);
      if (!draft) throw new Error("draft missing");
      f.store.drafts.set(f.session.id, { ...draft, text });
    };
    update("first save");
    if (mode === "in flight") vi.advanceTimersByTime(200);
    let flushed = false;
    const flushing = f.beforeQuit().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(f.bridge.saveDraft).toHaveBeenCalledOnce();
    expect(flushed).toBe(false);
    update("latest draft");
    gate.resolve();
    await flushing;
    expect(f.bridge.saveDraft).toHaveBeenCalledTimes(2);
    expect(f.bridge.saveDraft.mock.calls[1]).toEqual([
      f.session.id,
      expect.objectContaining({ text: "latest draft" }),
    ]);
    f.unsubscribe();
  },
);

it("a failed quit flush keeps the draft dirty so the next attempt can retry", async () => {
  const f = await setup();
  await f.store.selectSession(f.session.id);
  vi.useFakeTimers();
  const draft = f.store.drafts.get(f.session.id);
  if (!draft) throw new Error("draft missing");
  f.store.drafts.set(f.session.id, { ...draft, text: "unsaved draft" });
  f.bridge.saveDraft.mockRejectedValueOnce(new Error("disk full"));
  await expect(f.beforeQuit()).rejects.toThrow("disk full");
  await f.beforeQuit();
  expect(f.bridge.saveDraft).toHaveBeenCalledTimes(2);
  expect(f.bridge.saveDraft.mock.calls[1]).toEqual(f.bridge.saveDraft.mock.calls[0]);
  f.unsubscribe();
});

it("only a successful permanent deletion releases a dirty draft and its retained view", async () => {
  const f = await setup();
  const { deleteSessionWithPanes } = await import("../src/renderer/pane-store.ts");
  const id = f.session.id;
  const remove = vi.fn(async () => ({ ok: true, value: undefined }));
  Object.assign(f.bridge, { deleteSession: remove });
  await f.store.selectSession(id);
  const bookmark = `zpi.reading.${id}`;
  localStorage.setItem(bookmark, "saved");
  localStorage.setItem("zpi.reading.other", "other");
  f.store.drafts.set(id, { text: "unsaved", fileReferences: [], attachments: [], pending: 0 });
  f.bridge.saveDraft.mockRejectedValue(new Error("disk full"));
  remove.mockRejectedValueOnce(new Error("delete failed"));
  await expect(deleteSessionWithPanes(id)).rejects.toThrow("delete failed");
  expect(localStorage.getItem(bookmark)).toBe("saved");
  expect(f.store.drafts.get(id)?.text).toBe("unsaved");
  await expect(f.beforeQuit()).rejects.toThrow("disk full");
  await deleteSessionWithPanes(id);
  await f.beforeQuit();
  expect(f.bridge.saveDraft).toHaveBeenCalledOnce();
  expect(f.store.drafts.has(id)).toBe(false);
  expect(localStorage.getItem(bookmark)).toBeNull();
  expect(localStorage.getItem("zpi.reading.other")).toBe("other");
  expect(f.store.useStore.getState().views.has(id)).toBe(false);
  expect(f.store.useStore.getState().suggestions.has(id)).toBe(false);
  f.unsubscribe();
});

it("a late draft or recent-list response cannot restore a permanently deleted task", async () => {
  const f = await setup();
  const { deleteSessionWithPanes } = await import("../src/renderer/pane-store.ts");
  const id = f.session.id;
  Object.assign(f.bridge, { deleteSession: async () => ({ ok: true }) });
  const release = deferred();
  const draft = await f.bridge.getDraft();
  f.bridge.getDraft.mockImplementation(() => release.promise.then(() => draft));
  f.bridge.listRecentSessions.mockImplementation(() =>
    release.promise.then(() => ({ ok: true, value: [f.session] })),
  );
  const pending = Promise.all([f.store.selectSession(id), f.store.refresh()]);
  await deleteSessionWithPanes(id);
  release.resolve();
  await pending;
  const state = f.store.useStore.getState();
  expect(state.sessions.has(id)).toBe(false);
  expect(state.views.has(id)).toBe(false);
  expect(state.suggestions.has(id)).toBe(false);
  expect(f.store.drafts.has(id)).toBe(false);
  expect(state.selected).toBeUndefined();
  f.unsubscribe();
});

it("does not overwrite a withdrawn draft with an error-only notification or its dismissal", async () => {
  const f = await setup();
  const id = f.session.id;
  await f.store.selectSession(id);
  vi.useFakeTimers();
  const draft = f.store.drafts.get(id);
  if (!draft) throw new Error("draft missing");
  const failed = { ...draft, error: "receipt unavailable" };
  f.store.drafts.set(id, failed);
  expect(f.store.drafts.get(id)?.error).toBe(failed.error);
  await vi.advanceTimersByTimeAsync(200);
  f.store.drafts.set(id, { ...draft, pending: 1, warnings: ["checking"] });
  await f.beforeQuit();
  expect(f.bridge.saveDraft).not.toHaveBeenCalled();
  f.store.drafts.set(id, { ...draft, text: "恢复" });
  await f.beforeQuit();
  expect(f.bridge.saveDraft.mock.calls[0]).toEqual([
    id,
    expect.objectContaining({ text: "恢复", revision: 1 }),
  ]);
  f.store.drafts.set(id, { ...draft, text: "恢复", selection: [1, 2] });
  await f.beforeQuit();
  expect(f.bridge.saveDraft.mock.calls[1]).toEqual([
    id,
    expect.objectContaining({ selection: [1, 2], revision: 2 }),
  ]);
  f.unsubscribe();
});

it("typing batches draft writes and hiding or closing the window flushes the latest text", async () => {
  const f = await setup();
  await f.store.selectSession(f.session.id);
  vi.useFakeTimers();
  const update = (text: string) => {
    const draft = f.store.drafts.get(f.session.id);
    if (!draft) throw new Error("draft missing");
    f.store.drafts.set(f.session.id, { ...draft, text, selection: [text.length, text.length] });
  };
  for (let i = 0; i < 20; i++) update(`typing ${i}`);
  expect(f.bridge.saveDraft).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(f.bridge.saveDraft).toHaveBeenCalledOnce();
  expect(f.bridge.saveDraft.mock.calls[0]).toEqual([
    f.session.id,
    expect.objectContaining({ text: "typing 19" }),
  ]);
  update("hidden draft");
  f.document.visibilityState = "hidden";
  f.document.dispatchEvent(new Event("visibilitychange"));
  expect(f.bridge.saveDraft).toHaveBeenCalledTimes(2);
  update("closing draft");
  f.window.dispatchEvent(new Event("beforeunload"));
  expect(f.bridge.saveDraft.mock.calls[2]).toEqual([
    f.session.id,
    expect.objectContaining({ text: "closing draft" }),
  ]);
  f.unsubscribe();
});

it("saves a newer draft when its timer fires while an earlier request is still pending", async () => {
  const f = await setup();
  await f.store.selectSession(f.session.id);
  vi.useFakeTimers();
  const gate = deferred();
  f.bridge.saveDraft.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: undefined };
  });
  const update = (text: string) => {
    const draft = f.store.drafts.get(f.session.id);
    if (!draft) throw new Error("Missing draft");
    f.store.drafts.set(f.session.id, { ...draft, text, selection: [text.length, text.length] });
  };
  update("first");
  await vi.advanceTimersByTimeAsync(200);
  update("latest");
  await vi.advanceTimersByTimeAsync(200);
  expect(f.bridge.saveDraft.mock.calls).toEqual([
    [f.session.id, expect.objectContaining({ text: "first" })],
    [f.session.id, expect.objectContaining({ text: "latest" })],
  ]);
  gate.resolve();
  await f.beforeQuit();
  f.unsubscribe();
});

it("keeps the saved worktree choice across older list and model replies", async () => {
  const f = await setup();
  const draft = { ...f.session, draft: true, newWorktree: true, worktreeBaseRef: "refs/heads/main" };
  const saved = { ...draft, newWorktree: false };
  f.store.useStore.setState({ sessions: new Map([[draft.id, draft]]) });
  f.bridge.listRecentSessions.mockResolvedValueOnce({ ok: true, value: [draft] });
  const loading = f.store.refresh();
  const setNewWorktree = vi.fn(async () => ({ ok: true, value: saved }));
  Object.assign(f.bridge, { setNewWorktree });
  const saving = f.store.saveDraftWorktree(draft.id, false, draft.worktreeBaseRef);
  await f.store.saveDraftWorktree(draft.id, true, "HEAD");
  await Promise.all([saving, loading]);
  expect(setNewWorktree).toHaveBeenCalledOnce();
  expect(f.store.useStore.getState().sessions.get(draft.id)).toEqual(saved);
  f.store.accept({ ...f.snapshot, session: draft, controls: f.controls });
  expect(f.store.useStore.getState().sessions.get(draft.id)).toEqual(saved);
  f.unsubscribe();
});

it("synchronizes the complete worktree environment on creation", async () => {
  const f = await setup();
  const worktree = { branch: "abcd", path: "/trees/abcd/project", sourceCwd: "/project" };
  const loading = f.store.refresh();
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    activityAt: 30,
    event: { type: "environment_changed", cwd: worktree.path, newWorktree: true, worktree },
  });
  f.frame();
  expect(f.store.useStore.getState().sessions.get(f.session.id)).toMatchObject({
    cwd: worktree.path,
    newWorktree: true,
    worktree,
  });
  await loading;
  expect(f.store.useStore.getState().sessions.get(f.session.id)).toMatchObject({
    cwd: worktree.path,
    newWorktree: true,
    worktree,
  });
  f.unsubscribe();
});

it("retains question drafts across timing updates and releases them when questions end", async () => {
  const f = await setup();
  const draft = { requestId: "q", index: 0, answers: [{ selected: [], custom: "my answer" }] };
  f.store.questionDrafts.set(f.session.id, draft);
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 1,
    event: { type: "question_changed", question: { id: "q", questions: [] } },
  });
  f.frame();
  expect(f.store.questionDrafts.get(f.session.id)).toBe(draft);
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 2,
    event: { type: "question_changed", question: null },
  });
  f.frame();
  expect(f.store.questionDrafts.has(f.session.id)).toBe(false);
  f.store.questionDrafts.set(f.session.id, draft);
  f.emit({
    sessionId: f.session.id,
    runId: "run",
    seq: 3,
    event: { type: "settled", status: "aborted", endedAt: 2 },
  });
  f.frame();
  expect(f.store.questionDrafts.has(f.session.id)).toBe(false);
  f.unsubscribe();
});

it.each(["refused", "disconnected"])(
  "a %s side chat close keeps pending edits writable on quit",
  async (fault) => {
    const f = await setup();
    vi.useFakeTimers();
    const { id } = f.session;
    await f.store.loadDraft(id);
    const edit = (text: string) =>
      f.store.drafts.set(id, { text, fileReferences: [], attachments: [], pending: 0 });
    edit("unsaved");
    const gate = deferred();
    Object.assign(f.bridge, {
      closeSideChat: vi.fn(async () => {
        await gate.promise;
        if (fault === "disconnected") throw new Error("unavailable");
        return { ok: false, error: { code: "busy", message: "cannot close" } };
      }),
    });
    const closing = f.store.closeSideChat(id);
    if (fault === "disconnected") edit("newer");
    const quit = f.beforeQuit();
    await vi.advanceTimersByTimeAsync(200);
    expect(f.bridge.saveDraft).not.toHaveBeenCalled();
    gate.resolve();
    await expect(closing).rejects.toThrow();
    await quit;
    expect(f.bridge.saveDraft).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.objectContaining({ text: fault === "refused" ? "unsaved" : "newer" }),
    );
    edit("still open");
    await vi.advanceTimersByTimeAsync(200);
    expect(f.bridge.saveDraft).toHaveBeenLastCalledWith(id, expect.objectContaining({ text: "still open" }));
    f.unsubscribe();
  },
);

it("closing a side chat drains active draft writes and releases heavy caches while keeping pane ownership", async () => {
  vi.useFakeTimers();
  const f = await setup();
  const child = { ...f.session, parentSessionId: "parent" };
  f.store.useStore.setState({
    sessions: new Map([[child.id, child]]),
    views: new Map([[child.id, f.snapshot.view]]),
    historyCursors: new Map([[child.id, null]]),
  });
  await f.store.loadDraft(child.id);
  const gate = deferred();
  f.bridge.saveDraft.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: undefined };
  });
  const draft = { text: "unsent", selections: [], fileReferences: [], attachments: [], pending: 0 };
  f.store.drafts.set(child.id, draft);
  await vi.advanceTimersByTimeAsync(200);
  f.store.retainedSessionViews.add(child.id);
  f.store.questionDrafts.set(child.id, { requestId: "q", index: 0, answers: [] });
  f.store.useStore.setState({
    suggestions: new Map([[child.id, []]]),
    resourceDiagnostics: new Map([[child.id, []]]),
    historyLoading: new Set([child.id]),
  });
  const closing = f.store.closeSideChat(child.id);
  const repeated = f.store.closeSideChat(child.id);
  expect(f.bridge.closeSideChat).not.toHaveBeenCalled();
  f.store.drafts.set(child.id, { ...draft, text: "later edit" });
  await vi.advanceTimersByTimeAsync(200);
  expect(f.bridge.saveDraft).toHaveBeenCalledTimes(1);
  gate.resolve();
  await Promise.all([closing, repeated, f.beforeQuit()]);
  expect(f.bridge.closeSideChat).toHaveBeenCalledTimes(1);
  expect(f.bridge.saveDraft).toHaveBeenCalledTimes(1);
  const state = f.store.useStore.getState();
  for (const cache of [
    state.views,
    state.historyCursors,
    state.historyLoading,
    state.suggestions,
    state.resourceDiagnostics,
  ])
    expect(cache.has(child.id)).toBe(false);
  expect(state.sessions.get(child.id)?.parentSessionId).toBe("parent");
  expect(f.store.drafts.has(child.id)).toBe(false);
  expect(f.store.retainedSessionViews.has(child.id)).toBe(false);
  expect(f.store.questionDrafts.has(child.id)).toBe(false);
  f.unsubscribe();
});

it("opening auxiliary views never evicts the selected main conversation", async () => {
  const f = await setup();
  f.store.useStore.setState({
    selected: f.session.id,
    views: new Map([
      [f.session.id, f.snapshot.view],
      ...Array.from({ length: 8 }, (_, index) => {
        const id = `inactive-${index}`;
        return [id, { ...f.snapshot.view, sessionId: id }] as const;
      }),
    ]),
  });
  const child = { ...f.session, id: "child", parentSessionId: f.session.id };
  f.bridge.getSessionSnapshot.mockResolvedValueOnce({
    ok: true,
    value: { ...f.snapshot, session: child, view: { ...f.snapshot.view, sessionId: child.id } },
  });
  const panes = await import("../src/renderer/pane-store.ts");
  await panes.loadSideChat(child.id);
  const views = f.store.useStore.getState().views;
  expect(views.has(f.session.id)).toBe(true);
  expect(views.has(child.id)).toBe(true);
  expect(views.size).toBe(8);
  expect(f.bridge.getDraft).toHaveBeenCalledWith(child.id);
  f.unsubscribe();
});

it("reading the current task clears its completion indicator without reloading the conversation", async () => {
  const f = await setup();
  f.store.useStore.setState({
    selected: f.session.id,
    sessions: new Map([
      [
        f.session.id,
        {
          ...f.session,
          unreadAt: 10,
        },
      ],
    ]),
  });
  await f.store.markSessionRead(f.session.id);
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.unreadAt).toBeUndefined();
  expect(f.bridge.activateSession).toHaveBeenCalledOnce();
  expect(f.bridge.getSessionSnapshot).not.toHaveBeenCalled();
  await f.store.markSessionRead(f.session.id);
  expect(f.bridge.activateSession).toHaveBeenCalledOnce();
  f.unsubscribe();
});

it("a late read acknowledgement preserves a newer completion", async () => {
  const f = await setup();
  f.store.useStore.setState({ sessions: new Map([[f.session.id, { ...f.session, unreadAt: 10 }]]) });
  const gate = deferred();
  f.bridge.activateSession.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: { unreadAt: undefined } };
  });
  const reading = f.store.markSessionRead(f.session.id);
  await f.store.markSessionRead(f.session.id);
  expect(f.bridge.activateSession).toHaveBeenCalledOnce();
  f.store.useStore.setState({ sessions: new Map([[f.session.id, { ...f.session, unreadAt: 20 }]]) });
  gate.resolve();
  await reading;
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.unreadAt).toBe(20);
  f.unsubscribe();
});

it.each(["response", "event"])(
  "late history pages cannot restore content removed by a %s reset",
  async (mode) => {
    const f = await setup();
    const run = {
      runId: "removed",
      status: "completed" as const,
      userMessage: "old message",
      orderedBlocks: [],
      finalAnswerBlockIds: [],
      startedAt: 1,
    };
    f.store.useStore.setState({
      views: new Map([[f.session.id, { ...f.snapshot.view, seq: 5, runs: [] }]]),
      historyCursors: new Map([[f.session.id, 10]]),
    });
    const gate = deferred();
    const getHistoryPage = vi.fn(async () => {
      await gate.promise;
      return { ok: true, value: { view: { ...f.snapshot.view, seq: 5, runs: [run] }, cursor: null } };
    });
    Object.assign(f.bridge, { getHistoryPage });
    const loading = f.store.loadEarlier(f.session.id);
    await f.store.loadEarlier(f.session.id);
    expect(getHistoryPage).toHaveBeenCalledOnce();
    const view = { ...f.snapshot.view, seq: 6, runs: [] };
    if (mode === "response")
      f.store.resetSession({
        ...f.snapshot,
        seq: 6,
        view,
        historyCursor: 3,
        controls: f.controls,
      });
    else {
      f.emit({ sessionId: f.session.id, runId: "reset", seq: 6, event: { type: "history_reset", view } });
      f.frame();
    }
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
    gate.resolve();
    await loading;
    expect(f.store.useStore.getState().views.get(f.session.id)?.runs).toEqual([]);
    expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(mode === "response" ? 3 : 10);
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
    await f.store.loadEarlier(f.session.id);
    expect(getHistoryPage).toHaveBeenCalledTimes(2);
    f.unsubscribe();
  },
);

it.each(["loading", "open"])(
  "paginates the reset history without waiting for an edit reply (%s)",
  async (when) => {
    const f = await setup();
    const id = f.session.id;
    const selecting = f.store.selectSession(id);
    if (when === "open") await selecting;
    const earlier = reduceSession(f.snapshot.view, {
      sessionId: id,
      seq: 1,
      runId: "earlier",
      event: { type: "started", text: "earlier", startedAt: 1, modelLabel: "fake" },
    });
    const page = vi.fn(async () => ({ ok: true, value: { view: earlier, cursor: null } }));
    Object.assign(f.bridge, { getHistoryPage: page });
    const event = { type: "history_reset", view: f.snapshot.view, historyCursor: 20 } as const;
    f.emit({ sessionId: id, runId: "edit", seq: 2, event });
    f.frame();
    await selecting;
    await f.store.loadEarlier(id);
    expect(page).toHaveBeenCalledExactlyOnceWith(id, 20);
    const reply = {
      ...f.snapshot,
      controls: f.controls,
      seq: 3,
      historyResetSeq: 2,
      historyCursor: 20,
      view: { ...f.snapshot.view, seq: 3 },
    };
    f.store.resetSession(reply);
    expect(f.store.useStore.getState().views.get(id)?.runs[0]?.runId).toBe("earlier");
    f.emit({ sessionId: id, runId: "edit", seq: 2, event });
    f.frame();
    expect(f.store.useStore.getState().historyCursors.get(id)).toBeNull();
    f.unsubscribe();
  },
);

it("replaces discarded runs when a model selection snapshot overtakes the queued reset", async () => {
  const f = await setup();
  const id = f.session.id;
  await f.store.selectSession(id);
  f.emit({
    sessionId: id,
    runId: "obsolete",
    seq: 1,
    event: { type: "started", startedAt: 1, text: "discard", modelLabel: "fake" },
  });
  f.frame();
  f.emit({
    sessionId: id,
    runId: "obsolete",
    seq: 2,
    event: { type: "history_reset", view: f.snapshot.view, historyCursor: 20 },
  });
  f.store.accept({
    ...f.snapshot,
    controls: f.controls,
    seq: 3,
    historyResetSeq: 2,
    historyCursor: 20,
    view: { ...f.snapshot.view, seq: 3 },
  });
  f.frame();
  const state = f.store.useStore.getState();
  expect(state.views.get(id)?.runs).toEqual([]);
  expect(state.historyCursors.get(id)).toBe(20);
  f.unsubscribe();
});

it("history pages still merge while newer streaming events arrive", async () => {
  const f = await setup();
  f.store.useStore.setState({
    views: new Map([[f.session.id, f.snapshot.view]]),
    historyCursors: new Map([[f.session.id, 10]]),
  });
  const gate = deferred();
  Object.assign(f.bridge, {
    getHistoryPage: vi.fn(async () => {
      await gate.promise;
      return {
        ok: true,
        value: {
          view: {
            ...f.snapshot.view,
            runs: [
              {
                runId: "old",
                status: "completed",
                userMessage: "old message",
                orderedBlocks: [],
                finalAnswerBlockIds: [],
                startedAt: 1,
              },
            ],
          },
          cursor: null,
        },
      };
    }),
  });
  const loading = f.store.loadEarlier(f.session.id);
  f.emit({
    sessionId: f.session.id,
    runId: "live",
    seq: 1,
    event: { type: "started", text: "live message", startedAt: 2, modelLabel: "model" },
  });
  f.frame();
  gate.resolve();
  await loading;
  expect(
    f.store.useStore
      .getState()
      .views.get(f.session.id)
      ?.runs.map((run) => run.runId),
  ).toEqual(["old", "live"]);
  expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBeNull();
  f.unsubscribe();
});

it("a late cached-session selection acknowledgement preserves a newer completion", async () => {
  const f = await setup();
  await f.store.selectSession(f.session.id);
  f.store.useStore.setState({ sessions: new Map([[f.session.id, { ...f.session, unreadAt: 10 }]]) });
  const gate = deferred();
  f.bridge.activateSession.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: { unreadAt: undefined } };
  });
  const selecting = f.store.selectSession(f.session.id);
  f.store.useStore.setState({ sessions: new Map([[f.session.id, { ...f.session, unreadAt: 20 }]]) });
  gate.resolve();
  await selecting;
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.unreadAt).toBe(20);
  expect(f.bridge.getSessionSnapshot).toHaveBeenCalledOnce();
  f.unsubscribe();
});

it.each(["eviction", "replacement"])(
  "authoritative snapshot after %s invalidates an earlier history request",
  async (mode) => {
    const f = await setup();
    Object.assign(f.snapshot, { seq: 5, view: { ...f.snapshot.view, seq: 5 }, historyCursor: 10 });
    if (mode === "eviction") await f.store.selectSession(f.session.id);
    else
      f.store.useStore.setState({
        selected: f.session.id,
        views: new Map([[f.session.id, f.snapshot.view]]),
        historyCursors: new Map([[f.session.id, 10]]),
      });
    const gate = deferred();
    Object.assign(f.bridge, {
      getHistoryPage: vi.fn(async () => {
        await gate.promise;
        return {
          ok: true,
          value: {
            view: {
              ...f.snapshot.view,
              seq: 5,
              runs: [
                {
                  runId: "removed",
                  status: "completed",
                  userMessage: "obsolete",
                  orderedBlocks: [],
                  finalAnswerBlockIds: [],
                  startedAt: 1,
                },
              ],
            },
            cursor: null,
          },
        };
      }),
    });
    const loading = f.store.loadEarlier(f.session.id);
    const suggestions = deferred();
    f.bridge.listCommands.mockImplementationOnce(async () => {
      await suggestions.promise;
      return { ok: true, value: [{ name: "old", description: "Outdated" }] };
    });
    const lookup = f.store.refreshSuggestions(f.session.id);
    for (let index = 0; mode === "eviction" && index < 9; index++) {
      const id = `other-${index}`;
      f.bridge.getSessionSnapshot.mockResolvedValueOnce({
        ok: true,
        value: { ...f.snapshot, session: { ...f.session, id }, view: { ...f.snapshot.view, sessionId: id } },
      });
      await f.store.selectSession(id);
    }
    suggestions.resolve();
    await lookup;
    if (mode === "eviction") {
      const state = f.store.useStore.getState();
      for (const cache of [state.views, state.suggestions, state.resourceDiagnostics, state.historyCursors])
        expect(cache.has(f.session.id)).toBe(false);
      expect(f.store.drafts.has(f.session.id)).toBe(true);
    }
    Object.assign(f.snapshot, { seq: 6, view: { ...f.snapshot.view, seq: 6 }, historyCursor: 3 });
    await f.store.selectSession(f.session.id);
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
    expect(f.store.useStore.getState().suggestions.get(f.session.id)).toEqual([]);
    gate.resolve();
    await loading;
    expect(f.store.useStore.getState().views.get(f.session.id)?.runs).toEqual([]);
    expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(3);
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
    f.unsubscribe();
  },
);

it("new tasks reuse the latest main draft in the selected project", async () => {
  const f = await setup();
  const otherDraft = { ...f.session, id: "other-draft", draft: true, projectId: "other", updatedAt: 99 };
  const rootDraft = { ...f.session, id: "root-draft", draft: true };
  const childDraft = {
    ...f.session,
    id: "child-draft",
    draft: true,
    parentSessionId: f.session.id,
    updatedAt: 100,
  };
  const sessions = new Map(
    [f.session, otherDraft, rootDraft, childDraft].map((record) => [record.id, record]),
  );
  f.store.useStore.setState({
    sessions,
    selected: f.session.id,
  });
  f.bridge.getSessionSnapshot.mockImplementation(async (id) => ({
    ok: true,
    value: {
      ...f.snapshot,
      session: sessions.get(id ?? "") ?? f.session,
      view: { ...f.snapshot.view, sessionId: id ?? f.session.id },
    },
  }));
  await f.store.newSession();
  expect(f.store.useStore.getState().selected).toBe(rootDraft.id);
  await f.store.newSession("other");
  expect(f.store.useStore.getState().selected).toBe(otherDraft.id);
  await f.store.newSession(null);
  expect(f.store.useStore.getState().selected).toBe(rootDraft.id);
  expect(f.bridge.createSession).not.toHaveBeenCalled();
  f.unsubscribe();
});

async function projectDraftNavigation() {
  const f = await setup();
  const first = { ...f.session, id: "draft-a", projectId: "a", draft: true };
  const second = { ...f.session, id: "draft-b", projectId: "b", draft: true };
  const sessions = new Map([first, second].map((record) => [record.id, record]));
  f.store.useStore.setState({ sessions });
  f.bridge.getSessionSnapshot.mockImplementation(async (id) => ({
    ok: true,
    value: {
      ...f.snapshot,
      session: sessions.get(id ?? "") ?? f.session,
      view: { ...f.snapshot.view, sessionId: id ?? f.session.id },
    },
  }));
  return { ...f, first, second, sessions };
}

it("keeps a manual round trip made while the folder picker was opening another project", async () => {
  const f = await projectDraftNavigation();
  const picker = deferred();
  Object.assign(f.bridge, {
    addProject: async () => {
      await picker.promise;
      return { ok: true, value: { id: "b" } };
    },
  });
  f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: [...f.sessions.values()] });
  await f.store.selectSession(f.first.id);
  const opening = f.store.openProjectFolder("draft");
  await f.store.selectSession(f.second.id);
  await f.store.selectSession(f.first.id);
  picker.resolve();
  await opening;
  expect(f.store.useStore.getState().selected).toBe(f.first.id);
  expect(f.bridge.createSession).not.toHaveBeenCalled();
  f.unsubscribe();
});

it("A-B-A new-task navigation honors the last click while the first draft's resources are still loading", async () => {
  const f = await projectDraftNavigation();
  const started = deferred(),
    gate = deferred();
  f.bridge.listSessionSkills.mockImplementationOnce(async () => {
    started.resolve();
    await gate.promise;
    return { ok: true, value: { skills: [], diagnostics: [] } };
  });
  const first = f.store.newSession("a");
  await started.promise;
  expect(f.store.useStore.getState().selected).toBe(f.first.id);
  await f.store.newSession("b");
  const last = f.store.newSession("a");
  await vi.waitFor(() => expect(f.store.useStore.getState().selected).toBe(f.first.id));
  gate.resolve();
  expect(await first).toBeUndefined();
  expect(await last).toBe(f.first.id);
  expect(f.store.useStore.getState().selected).toBe(f.first.id);
  expect(f.bridge.createSession).not.toHaveBeenCalled();
  f.unsubscribe();
});

it.each(["creation", "resources"] as const)(
  "a late new-task %s cannot steal a newer manual selection or return its draft ID",
  async (phase) => {
    const f = await projectDraftNavigation();
    const started = deferred(),
      gate = deferred();
    if (phase === "creation") {
      f.store.useStore.setState({ sessions: new Map([[f.second.id, f.second]]) });
      f.bridge.createSession.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return { ok: true, value: f.first };
      });
      f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: [...f.sessions.values()] });
    } else {
      f.bridge.listSessionSkills.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return { ok: true, value: { skills: [], diagnostics: [] } };
      });
    }
    const opening = f.store.newSession("a");
    await started.promise;
    await f.store.selectSession(f.second.id);
    gate.resolve();
    expect(await opening).toBeUndefined();
    expect(f.store.useStore.getState().selected).toBe(f.second.id);
    f.unsubscribe();
  },
);

it("deduplicates pending draft creation while allowing the latest same-project request to navigate", async () => {
  const f = await projectDraftNavigation();
  f.store.useStore.setState({ sessions: new Map([[f.second.id, f.second]]) });
  const gate = deferred();
  f.bridge.createSession.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: f.first };
  });
  f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: [...f.sessions.values()] });
  const first = f.store.newSession("a");
  await f.store.newSession("b");
  const last = f.store.newSession("a");
  gate.resolve();
  expect(await first).toBeUndefined();
  expect(await last).toBe(f.first.id);
  expect(f.bridge.createSession).toHaveBeenCalledOnce();
  expect(f.store.useStore.getState().selected).toBe(f.first.id);
  f.unsubscribe();
});

it("a slower earlier project draft creation preserves the newer project's selection and keeps its draft reusable", async () => {
  const f = await projectDraftNavigation();
  f.store.useStore.setState({ sessions: new Map([[f.second.id, f.second]]) });
  const gate = deferred();
  f.bridge.createSession.mockImplementationOnce(async () => {
    await gate.promise;
    return { ok: true, value: f.first };
  });
  f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: [...f.sessions.values()] });
  const first = f.store.newSession("a");
  expect(await f.store.newSession("b")).toBe(f.second.id);
  gate.resolve();
  expect(await first).toBeUndefined();
  expect(f.store.useStore.getState().selected).toBe(f.second.id);
  expect(await f.store.newSession("a")).toBe(f.first.id);
  expect(f.bridge.createSession).toHaveBeenCalledOnce();
  f.unsubscribe();
});

it("a failed draft creation releases its deduplication entry so the next request can retry", async () => {
  const f = await projectDraftNavigation();
  f.store.useStore.setState({ sessions: new Map([[f.second.id, f.second]]) });
  f.bridge.createSession.mockRejectedValueOnce(new Error("disk full"));
  await expect(f.store.newSession("a")).rejects.toThrow("disk full");
  f.bridge.createSession.mockResolvedValueOnce({ ok: true, value: f.first });
  f.bridge.listRecentSessions.mockResolvedValue({ ok: true, value: [...f.sessions.values()] });
  expect(await f.store.newSession("a")).toBe(f.first.id);
  expect(f.bridge.createSession).toHaveBeenCalledTimes(2);
  f.unsubscribe();
});

it.each([true, false])(
  "new-task focus ignores hidden retained dialogs but respects visible ones (hidden=%s)",
  async (hidden) => {
    const f = await projectDraftNavigation();
    const blocker = {
      closest: () => (hidden ? {} : null),
      getClientRects: () => [{}],
    };
    const editor = { isConnected: true, closest: () => null, getClientRects: () => [{}], focus: vi.fn() };
    Object.assign(f.document, {
      querySelectorAll: () => [blocker],
      querySelector: (selector: string) => (selector.includes('[role="dialog"]') ? blocker : editor),
    });
    vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
    expect(await f.store.newSession("a")).toBe(f.first.id);
    f.frame();
    expect(editor.focus).toHaveBeenCalledTimes(hidden ? 1 : 0);
    f.unsubscribe();
  },
);

it("flushes pending and incoming events while hidden without animation frames", async () => {
  const f = await setup();
  f.emit({
    sessionId: f.session.id,
    runId: "title",
    seq: 1,
    event: { type: "session_changed", title: "before hiding" },
  });
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.title).toBe("Task");
  f.document.visibilityState = "hidden";
  f.document.dispatchEvent(new Event("visibilitychange"));
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.title).toBe("before hiding");
  f.emit({
    sessionId: f.session.id,
    runId: "title",
    seq: 2,
    event: { type: "session_changed", title: "hidden update" },
  });
  expect(f.store.useStore.getState().sessions.get(f.session.id)?.title).toBe("hidden update");
  f.unsubscribe();
});

it("loads all navigator pages atomically while retaining live updates", async () => {
  const f = await setup();
  const run = (id: string) => ({
    runId: id,
    status: "completed" as const,
    userMessage: id,
    orderedBlocks: [],
    finalAnswerBlockIds: [],
    startedAt: 1,
  });
  f.store.useStore.setState({
    views: new Map([[f.session.id, { ...f.snapshot.view, runs: [run("new")] }]]),
    historyCursors: new Map([[f.session.id, 20]]),
  });
  const gate = deferred();
  const getHistoryPage = vi.fn(async (_id: string, before: number) => {
    if (before === 10) await gate.promise;
    return {
      ok: true as const,
      value: {
        view: { ...f.snapshot.view, runs: [run(before === 20 ? "middle" : "old")] },
        cursor: before === 20 ? 10 : null,
        calls: 1,
      },
    };
  });
  Object.assign(f.bridge, { getHistoryPage });
  const request = f.store.loadAllEarlier(f.session.id);
  await vi.waitFor(() => expect(getHistoryPage).toHaveBeenCalledTimes(2));
  expect(
    f.store.useStore
      .getState()
      .views.get(f.session.id)
      ?.runs.map((r) => r.runId),
  ).toEqual(["new"]);
  await f.store.loadEarlier(f.session.id);
  expect(getHistoryPage).toHaveBeenCalledTimes(2);
  f.emit({
    sessionId: f.session.id,
    runId: "live",
    seq: 1,
    event: { type: "started", text: "live", startedAt: 2, modelLabel: "model" },
  });
  f.frame();
  gate.resolve();
  expect(await request).toBe("loaded");
  expect(
    f.store.useStore
      .getState()
      .views.get(f.session.id)
      ?.runs.map((r) => r.runId),
  ).toEqual(["old", "middle", "new", "live"]);
  expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBeNull();
  f.unsubscribe();
});

it("discards a whole navigator batch when its cursor becomes stale", async () => {
  const f = await setup();
  f.store.useStore.setState({
    views: new Map([[f.session.id, f.snapshot.view]]),
    historyCursors: new Map([[f.session.id, 20]]),
  });
  const gate = deferred();
  Object.assign(f.bridge, {
    getHistoryPage: vi.fn(async () => {
      await gate.promise;
      return { ok: true, value: { view: f.snapshot.view, cursor: null, calls: 1 } };
    }),
  });
  const request = f.store.loadAllEarlier(f.session.id);
  f.store.useStore.setState({ historyCursors: new Map([[f.session.id, 10]]) });
  gate.resolve();
  expect(await request).toBe("stale");
  expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(10);
  expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
  f.unsubscribe();
});

it("does not publish a partial navigator batch when a page fails or fails to advance", async () => {
  const f = await setup();
  f.store.useStore.setState({
    views: new Map([[f.session.id, f.snapshot.view]]),
    historyCursors: new Map([[f.session.id, 20]]),
  });
  Object.assign(f.bridge, {
    getHistoryPage: vi.fn(async () => ({ ok: true, value: { view: f.snapshot.view, cursor: 20, calls: 1 } })),
  });
  await expect(f.store.loadAllEarlier(f.session.id)).rejects.toThrow("游标未推进");
  expect(f.store.useStore.getState().views.get(f.session.id)).toBe(f.snapshot.view);
  expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(20);
  expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
  f.unsubscribe();
});

it("discards navigator pages after a history reset and preserves the replacement", async () => {
  const f = await setup();
  f.store.useStore.setState({
    views: new Map([[f.session.id, f.snapshot.view]]),
    historyCursors: new Map([[f.session.id, 20]]),
  });
  const gate = deferred();
  Object.assign(f.bridge, {
    getHistoryPage: vi.fn(async () => {
      await gate.promise;
      return { ok: true, value: { view: f.snapshot.view, cursor: null, calls: 1 } };
    }),
  });
  const request = f.store.loadAllEarlier(f.session.id);
  const replacement = { ...f.snapshot.view, seq: 3 };
  f.emit({
    sessionId: f.session.id,
    runId: "reset",
    seq: 3,
    event: { type: "history_reset", view: replacement },
  });
  f.frame();
  expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
  gate.resolve();
  expect(await request).toBe("stale");
  expect(f.store.useStore.getState().views.get(f.session.id)?.seq).toBe(3);
  f.unsubscribe();
});

it("does not retain a complete scan when fewer than two questions exist", async () => {
  const f = await setup();
  const current = {
    ...f.snapshot.view,
    runs: [
      {
        runId: "only",
        status: "completed" as const,
        userMessage: "question",
        startedAt: 1,
        orderedBlocks: [],
        finalAnswerBlockIds: [],
      },
    ],
  };
  f.store.useStore.setState({
    views: new Map([[f.session.id, current]]),
    historyCursors: new Map([[f.session.id, 20]]),
  });
  Object.assign(f.bridge, {
    getHistoryPage: vi.fn(async () => ({
      ok: true,
      value: { view: f.snapshot.view, cursor: null, calls: 1 },
    })),
  });
  expect(await f.store.loadAllEarlier(f.session.id)).toBe("not-enough");
  expect(f.store.useStore.getState().views.get(f.session.id)).toBe(current);
  expect(f.store.useStore.getState().historyCursors.get(f.session.id)).toBe(20);
  f.unsubscribe();
});

it.each(["page", "directory"])(
  "an old %s request cannot overwrite or unlock a reopened conversation",
  async (kind) => {
    const f = await setup();
    const run = (runId: string) => ({
      runId,
      status: "completed" as const,
      userMessage: runId,
      orderedBlocks: [],
      finalAnswerBlockIds: [],
      startedAt: 1,
    });
    f.store.useStore.setState({
      views: new Map([[f.session.id, { ...f.snapshot.view, runs: [run("old-current")] }]]),
      historyCursors: new Map([[f.session.id, 20]]),
    });
    const oldGate = deferred(),
      newGate = deferred();
    let calls = 0;
    Object.assign(f.bridge, {
      getHistoryPage: vi.fn(async () => {
        const old = calls++ === 0;
        await (old ? oldGate.promise : newGate.promise);
        return {
          ok: true,
          value: {
            view: { ...f.snapshot.view, runs: [run(old ? "stale" : "valid-older")] },
            cursor: null,
            calls: 1,
          },
        };
      }),
    });
    const first = kind === "page" ? f.store.loadEarlier(f.session.id) : f.store.loadAllEarlier(f.session.id);
    await f.store.closeSideChat(f.session.id);
    f.store.accept({
      ...f.snapshot,
      historyCursor: 20,
      controls: {
        selection: null,
        presets: [],
        selectionValid: false,
        model: null,
        thinkingLevel: "off",
        lastThinkingLevel: "off",
        thinkingLevels: [],
        diagnostics: [],
        usage: { contextWindow: 0, inputTokens: null, percent: null, timestamp: null, source: "unknown" },
      },
      view: { ...f.snapshot.view, runs: [run("reopened")] },
    });
    const second = f.store.loadAllEarlier(f.session.id);
    oldGate.resolve();
    await first;
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(true);
    expect(
      f.store.useStore
        .getState()
        .views.get(f.session.id)
        ?.runs.map((item) => item.runId),
    ).toEqual(["reopened"]);
    newGate.resolve();
    expect(await second).toBe("loaded");
    expect(
      f.store.useStore
        .getState()
        .views.get(f.session.id)
        ?.runs.map((item) => item.runId),
    ).toEqual(["valid-older", "reopened"]);
    expect(f.store.useStore.getState().historyLoading.has(f.session.id)).toBe(false);
    f.unsubscribe();
  },
);
