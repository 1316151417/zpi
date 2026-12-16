import { buildMentionMarkdown } from "@zpi-dev/coding-agent/input";
import type { DesktopEventEnvelope, InputSuggestion, InteractionBehavior, SessionView } from "@zpi-dev/ui";
import {
  appendSelection,
  ComposerDraftStore,
  type ConversationSelection,
  emptySession,
  isNavigableRun,
  mergeHistory,
  mergeHistoryPages,
  reduceSession,
  sessionViewBytes,
} from "@zpi-dev/ui";
import { readReadingBookmark } from "@zpi-dev/ui/reading-position";
import { create } from "zustand";
import type {
  ArchiveWorktreeChanges,
  AssistantSnapshot,
  DesktopBridge,
  ProjectRecord,
  PublicSettings,
  SessionRecord,
  SessionSnapshot,
} from "../shared/bridge.ts";
import {
  coalesceSessionEvents,
  eventBatchMaxChars,
  eventBatchMaxEvents,
  streamEventChars,
  updatesTaskRecord,
} from "../shared/event-batches.ts";
import { workspaceShortcutBlocked } from "./app-shortcuts.ts";
import { logRendererError } from "./error-log.ts";
import { recordEventBatch } from "./performance-diagnostics.ts";
import { previewLoader } from "./preview-loader.ts";
import { hasRestorableFocus, isVisibleShortcutTarget } from "./shortcut-context.ts";
import { unwrap } from "./unwrap.ts";
import { userErrorMessage } from "./user-error.ts";

export { unwrap } from "./unwrap.ts";

declare global {
  interface Window {
    zpi: DesktopBridge;
  }
}
interface Store {
  assistant?: Omit<AssistantSnapshot, "root" | "tasks"> & { rootId?: string };
  projects: ProjectRecord[];
  sessions: Map<string, SessionRecord>;
  views: Map<string, SessionView>;
  selected?: string;
  archiveReview?: ArchiveWorktreeChanges & { id: string };
  settings?: PublicSettings;
  error?: string;
  errorVersion: number;
  ready: boolean;
  historyCursors: Map<string, number | null>;
  historyLoading: Set<string>;
  savingWorktrees: Set<string>;
  suggestions: Map<string, InputSuggestion[]>;
  resourceDiagnostics: Map<string, { path: string; message: string }[]>;
}
export const useStore = create<Store>(() => ({
  projects: [],
  sessions: new Map(),
  views: new Map(),
  ready: false,
  errorVersion: 0,
  historyCursors: new Map(),
  historyLoading: new Set(),
  savingWorktrees: new Set(),
  suggestions: new Map(),
  resourceDiagnostics: new Map(),
}));
export const deletedSessionIds = new Set<string>();
export const drafts = new ComposerDraftStore();
const draftRevisions = new Map<string, number>();
const draftLoaded = new Set<string>();
const draftSaving = new Set<string>();
const draftSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftSaveRequests = new Map<string, Promise<void>>();
const closingSideChats = new Map<string, Promise<void>>();
export async function withdrawQueuedInput(id: string, itemId: string) {
  const owner = drafts.pendingAction(id);
  await saveDraft(id);
  if (drafts.pendingAction(id) !== owner) throw new Error("会话已关闭");
  const { item, draft } = unwrap(await window.zpi.editQueuedInput(id, itemId));
  // Main saved the withdrawn text before removing it from the durable queue.
  if (drafts.pendingAction(id) === owner) draftRevisions.set(id, draft.revision);
  return { ...draft, attachments: item.attachments, pending: 0 };
}
export function queueActions(id: string) {
  return {
    edit: (itemId: string) => withdrawQueuedInput(id, itemId),
    remove: (itemId: string) => window.zpi.removeQueuedInput(id, itemId).then(unwrap),
    sendNow: (itemId: string, behavior?: InteractionBehavior) =>
      window.zpi.sendQueuedNow(id, itemId, behavior).then(unwrap),
    move: (itemId: string, beforeId: string | null) =>
      window.zpi.moveQueuedInput(id, itemId, beforeId).then(unwrap),
    resume: () => window.zpi.resumeInputQueue(id).then(unwrap),
  };
}
export type QuestionDraft = {
  requestId: string;
  index: number;
  answers: { selected: string[]; custom: string }[];
};
export const questionDrafts = new Map<string, QuestionDraft>();
function retainQuestionDraft(id: string, requestId?: string) {
  if (questionDrafts.get(id)?.requestId !== requestId) questionDrafts.delete(id);
}
drafts.subscribe((id, persistentChange) => {
  if (!persistentChange || !draftLoaded.has(id)) return;
  const revision = (draftRevisions.get(id) ?? 0) + 1;
  draftRevisions.set(id, revision);
  draftSaving.add(id);
  clearTimeout(draftSaveTimers.get(id));
  draftSaveTimers.set(
    id,
    setTimeout(() => void saveDraft(id).catch(report), 200),
  );
});
function saveDraft(id: string): Promise<void> {
  // A successful close discards the draft. On failure, flush the latest edit
  // even if the timer or a quit request ran while the close was pending.
  const closing = closingSideChats.get(id);
  if (closing) return closing.catch(() => saveDraft(id));
  if (!draftSaveTimers.has(id)) {
    const pending = draftSaveRequests.get(id);
    if (pending || !draftSaving.has(id)) return pending ?? Promise.resolve();
  }
  clearTimeout(draftSaveTimers.get(id));
  draftSaveTimers.delete(id);
  const draft = drafts.get(id);
  if (!draft) {
    draftSaving.delete(id);
    return Promise.resolve();
  }
  const revision = draftRevisions.get(id) ?? 0;
  const request = window.zpi
    .saveDraft(id, {
      text: draft.text,
      selections: draft.selections,
      fileReferences: draft.fileReferences,
      selection: draft.selection ?? [draft.text.length, draft.text.length],
      revision,
    })
    .then(unwrap)
    .then(() => {
      if (draftRevisions.get(id) === revision) draftSaving.delete(id);
    });
  draftSaveRequests.set(id, request);
  const cleanup = () => {
    if (draftSaveRequests.get(id) === request) draftSaveRequests.delete(id);
  };
  void request.then(cleanup, cleanup);
  return request;
}
async function flushDrafts(): Promise<void> {
  while (draftSaving.size) await Promise.all([...draftSaving].map(saveDraft));
}
export async function loadDraft(id: string): Promise<void> {
  if (draftLoaded.has(id) || deletedSessionIds.has(id)) return;
  const result = await window.zpi.getDraft(id);
  if (deletedSessionIds.has(id) || draftLoaded.has(id)) return;
  const draft = unwrap(result);
  draftRevisions.set(id, draft.revision);
  if (!drafts.has(id)) drafts.set(id, { ...draft, attachments: [], pending: 0 });
  draftLoaded.add(id);
}
export const retainedSessionViews = new Set<string>();
function trimViews(keep?: string): void {
  const state = useStore.getState();
  const { views } = state;
  const evicted: string[] = [];
  let size = [...views.values()].reduce((n, view) => n + sessionViewBytes(view), 0);
  for (const [id, view] of views) {
    if (views.size - evicted.length <= 8 && size <= 64 * 1024 * 1024) break;
    if (
      id === keep ||
      id === state.selected ||
      retainedSessionViews.has(id) ||
      state.sessions.get(id)?.status === "running" ||
      draftSaving.has(id) ||
      drafts.pendingAction(id)
    )
      continue;
    size -= sessionViewBytes(view);
    evicted.push(id);
  }
  if (evicted.length) evictViews(evicted);
}
const loadedSessions = new Set<string>();
const historyGenerations = new Map<string, number>();
const historyRequests = new Map<string, object>();
function invalidateHistory(id: string, loading: Set<string>): Set<string> {
  historyGenerations.set(id, historyRevision(id) + 1);
  historyRequests.delete(id);
  if (!loading.has(id)) return loading;
  const next = new Set(loading);
  next.delete(id);
  return next;
}
function finishHistoryRequest(id: string, request: object): void {
  if (historyRequests.get(id) !== request) return;
  historyRequests.delete(id);
  const loading = new Set(useStore.getState().historyLoading);
  loading.delete(id);
  useStore.setState({ historyLoading: loading });
}
export function historyRevision(id: string): number {
  return historyGenerations.get(id) ?? 0;
}
const snapshotRequests = new Map<string, Promise<void>>();
const pendingSnapshots = new Map<string, DesktopEventEnvelope[]>();
export function closeSideChat(id: string): Promise<void> {
  const pending = closingSideChats.get(id);
  if (pending) return pending;
  const closing = releaseSideChat(id).finally(() => closingSideChats.delete(id));
  closingSideChats.set(id, closing);
  return closing;
}
async function releaseSideChat(id: string): Promise<void> {
  await draftSaveRequests.get(id)?.catch(report);
  const result = await window.zpi.closeSideChat(id);
  if (!result.ok && result.error.code !== "not_found") unwrap(result);
  releaseSessionView(id);
}
export function forgetDeletedSession(id: string): void {
  // The host has committed the deletion. Earlier snapshots, drafts and task
  // lists may still be in transit even after the last pane closes.
  deletedSessionIds.add(id);
  pendingSnapshots.delete(id);
  snapshotRequests.delete(id);
  releaseSessionView(id);
  historyGenerations.delete(id);
  const state = useStore.getState();
  const sessions = new Map(state.sessions);
  sessions.delete(id);
  useStore.setState({ sessions, selected: state.selected === id ? undefined : state.selected });
  try {
    if (state.selected === id) localStorage.removeItem("zpi.selectedSession");
    localStorage.removeItem(`zpi.reading.${id}`);
  } catch (error) {
    // Optional browser storage cannot block pane cleanup after deletion.
    logRendererError("session-deletion", error);
  }
}
function releaseSessionView(id: string): void {
  clearTimeout(draftSaveTimers.get(id));
  draftSaveTimers.delete(id);
  draftSaving.delete(id);
  draftLoaded.delete(id);
  draftRevisions.delete(id);
  drafts.delete(id);
  retainedSessionViews.delete(id);
  questionDrafts.delete(id);
  previewLoader.clear(id);
  evictViews([id]);
  trimViews(useStore.getState().selected);
}
// Only evict data rebuilt on selection. Drafts and their undo history outlive the view.
function evictViews(ids: string[]): void {
  const state = useStore.getState();
  const views = new Map(state.views),
    historyCursors = new Map(state.historyCursors),
    suggestions = new Map(state.suggestions),
    resourceDiagnostics = new Map(state.resourceDiagnostics);
  let historyLoading = state.historyLoading;
  for (const id of ids) {
    loadedSessions.delete(id);
    suggestionRequests.delete(id);
    historyLoading = invalidateHistory(id, historyLoading);
    for (const cache of [views, historyCursors, suggestions, resourceDiagnostics]) cache.delete(id);
  }
  useStore.setState({ views, historyCursors, historyLoading, suggestions, resourceDiagnostics });
}
let queue: DesktopEventEnvelope[] = [];
let queueChars = 0;
let frame = 0;
function reduceSessionRecord(
  record: SessionRecord,
  { event, seq, activityAt }: DesktopEventEnvelope,
): SessionRecord {
  if (updatesTaskRecord(event, activityAt)) {
    if ((record.activitySeq ?? 0) >= seq) return record;
    record = { ...record, updatedAt: activityAt ?? record.updatedAt, activitySeq: seq };
  }
  switch (event.type) {
    case "side_chat_activity_changed":
      return { ...record, sideChatActivity: event.activity };
    case "environment_changed":
      return { ...record, cwd: event.cwd, newWorktree: event.newWorktree, worktree: event.worktree };
    case "question_changed":
      return {
        ...record,
        pendingQuestion: event.question
          ? { id: event.question.id, autoResolution: event.question.autoResolution }
          : null,
      };
    case "session_changed":
      return { ...record, title: event.title };
    case "session_read":
      return record.unreadAt === event.unreadAt ? { ...record, unreadAt: undefined } : record;
    case "started":
      return { ...record, draft: false, status: "running", running: true, updatedAt: event.startedAt };
    case "settled":
      return {
        ...record,
        status: event.status,
        running: false,
        updatedAt: event.endedAt,
        unreadAt: event.unreadAt,
      };
    default:
      return record;
  }
}
function apply(events: DesktopEventEnvelope[]): void {
  const state = useStore.getState();
  let views = state.views,
    historyCursors = state.historyCursors,
    historyLoading = state.historyLoading,
    records = state.sessions;
  for (const e of coalesceSessionEvents(events, (id) =>
    pendingSnapshots.has(id) ? Number.POSITIVE_INFINITY : (state.views.get(id)?.seq ?? 0),
  )) {
    const pending = pendingSnapshots.get(e.sessionId);
    if (pending) {
      pending.push(e);
      continue;
    }
    const view = views.get(e.sessionId);
    if (!view || e.seq > view.seq) {
      if (e.event.type === "question_changed") retainQuestionDraft(e.sessionId, e.event.question?.id);
      if (e.event.type === "settled") questionDrafts.delete(e.sessionId);
      if (e.event.type === "history_reset") retainQuestionDraft(e.sessionId, e.event.view.question?.id);
    }
    if (view) {
      const next = reduceSession(view, e);
      if (next !== view) {
        if (e.event.type === "history_reset") {
          historyLoading = invalidateHistory(e.sessionId, historyLoading);
          if (e.event.historyCursor !== undefined) {
            if (historyCursors === state.historyCursors) historyCursors = new Map(historyCursors);
            historyCursors.set(e.sessionId, e.event.historyCursor);
          }
        }
        if (views === state.views) views = new Map(views);
        views.set(e.sessionId, next);
      }
    }
    const record = records.get(e.sessionId);
    if (record) {
      const next = reduceSessionRecord(record, e);
      if (next !== record) {
        if (records === state.sessions) records = new Map(records);
        records.set(e.sessionId, next);
      }
    }
  }
  if (views !== state.views || records !== state.sessions)
    useStore.setState({ views, sessions: records, historyLoading, historyCursors });
}
export type ReportScope = "window" | { input: string; revision?: number };
export function report(error: unknown, scope: ReportScope = "window"): void {
  logRendererError("reported", error);
  const message = userErrorMessage(error);
  // Input-scoped failures stay with the draft the user can still retry; everything else is window-scoped.
  if (scope !== "window") {
    const draft = drafts.get(scope.input);
    if (draft && (scope.revision === undefined || drafts.revision(scope.input) === scope.revision)) {
      drafts.set(scope.input, { ...draft, error: message });
      return;
    }
    if (scope.revision !== undefined) {
      // A late failure must not label a draft the user already changed.
      useStore.setState((state) => ({
        error: `上一次发送失败：${message}`,
        errorVersion: state.errorVersion + 1,
      }));
      return;
    }
  }
  useStore.setState((state) => ({ error: message, errorVersion: state.errorVersion + 1 }));
}
export function subscribeEvents(): () => void {
  const flush = () => void flushDrafts().catch(report);
  const offBeforeQuit = window.zpi.onBeforeQuit(flushDrafts);
  const offTasks = window.zpi.onTasksChanged?.(() => void refresh().catch(report));
  const offSettings = window.zpi.onSettings((settings, refreshLists = true) => {
    // 已在途的列表请求仍可更新任务，但不能用旧设置把刚切换的侧栏弹回去。
    settingsUpdatedThrough = requestedRefresh;
    useStore.setState({ settings });
    if (refreshLists) void refresh().catch(report);
  });
  window.addEventListener("beforeunload", flush);
  const flushEvents = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const batch = queue;
    queue = [];
    queueChars = 0;
    const startedAt = performance.now();
    try {
      apply(batch);
    } finally {
      recordEventBatch(performance.now() - startedAt, batch.length);
    }
  };
  const visibility = () => {
    if (document.visibilityState === "hidden") {
      flushEvents();
      flush();
    }
  };
  document.addEventListener("visibilitychange", visibility);
  const off = window.zpi.onEvents((events) => {
    for (const e of events) {
      if (e.event.type === "history_reset") previewLoader.clear(e.sessionId);
      const chars = streamEventChars(e);
      if (queue.length && (queue.length >= eventBatchMaxEvents || queueChars + chars > eventBatchMaxChars))
        flushEvents();
      queue.push(e);
      queueChars += chars;
      if (queue.length >= eventBatchMaxEvents || queueChars >= eventBatchMaxChars) flushEvents();
    }
    if (document.visibilityState === "hidden") flushEvents();
    else if (queue.length && !frame) frame = requestAnimationFrame(flushEvents);
  });
  return () => {
    flushEvents();
    flush();
    offBeforeQuit();
    offTasks?.();
    offSettings();
    window.removeEventListener("beforeunload", flush);
    document.removeEventListener("visibilitychange", visibility);
    off();
  };
}
const suggestionRequests = new Map<string, object>();
export async function refreshSuggestions(id: string, current = () => true): Promise<void> {
  if (deletedSessionIds.has(id)) return;
  const request = {};
  suggestionRequests.set(id, request);
  const active = () => suggestionRequests.get(id) === request && current();
  try {
    const [commands, catalog, custom] = await Promise.all([
      window.zpi.listCommands(id).then(unwrap),
      window.zpi.listSessionSkills(id).then(unwrap),
      window.zpi.listSessionCustomCommands(id).then(unwrap),
    ]);
    if (!active()) return;
    const state = useStore.getState();
    const resourceDiagnostics = new Map(state.resourceDiagnostics),
      suggestions = new Map(state.suggestions);
    resourceDiagnostics.set(id, [
      ...catalog.diagnostics,
      ...custom.diagnostics.map((item) => ({
        path: item.path ?? custom.directoryPath,
        message: item.message,
      })),
    ]);
    suggestions.set(id, [
      ...commands.map((c) => ({ ...c, insert: `/${c.name} `, group: "命令" as const })),
      ...custom.commands
        .filter(
          (command) =>
            command.enabled &&
            !command.disableNonInteractive &&
            /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(command.name.slice(1)) &&
            !commands.some((builtin) => builtin.name.toLowerCase() === command.name.slice(1).toLowerCase()),
        )
        .map((command) => ({
          name: command.name.slice(1),
          description: command.description ?? "",
          argumentHint: command.argumentHint,
          customCommand: true,
          insert: `${command.name} `,
          group: "命令" as const,
        })),
      ...catalog.skills.map((s) => ({
        name: s.name,
        description: `${s.source === "project" ? "工作区" : s.source === "user" ? "用户" : "插件"} · ${s.description}`,
        insert: `${buildMentionMarkdown(`$${s.name}`, s.path)} `,
        group: "Skill" as const,
      })),
      ...(custom.subagents ?? []).map((agent) => ({
        name: agent.name,
        description: agent.description,
        insert: `@${agent.name} `,
        group: "子智能体" as const,
      })),
    ]);
    useStore.setState({ resourceDiagnostics, suggestions });
  } catch (error) {
    if (active()) throw error;
  } finally {
    if (suggestionRequests.get(id) === request) suggestionRequests.delete(id);
  }
}
export async function saveDraftWorktree(id: string, enabled: boolean, ref: string): Promise<void> {
  // The settings menu can remount on the same draft while the first save is still pending.
  const pending = useStore.getState().savingWorktrees;
  if (pending.has(id)) return;
  useStore.setState({ savingWorktrees: new Set(pending).add(id) });
  try {
    const { newWorktree, worktreeBaseRef } = unwrap(await window.zpi.setNewWorktree(id, enabled, ref));
    const { sessions } = useStore.getState();
    const draft = sessions.get(id);
    if (!draft?.draft || draft.worktree) return;
    useStore.setState({ sessions: new Map(sessions).set(id, { ...draft, newWorktree, worktreeBaseRef }) });
  } finally {
    const savingWorktrees = new Set(useStore.getState().savingWorktrees);
    savingWorktrees.delete(id);
    useStore.setState({ savingWorktrees });
  }
}
let requestedRefresh = 0;
let appliedRefresh = 0;
let settingsUpdatedThrough = 0;
export async function refresh(): Promise<void> {
  const request = ++requestedRefresh;
  const before = useStore.getState().sessions;
  const [projects, recent, settings, assistant] = await Promise.all([
    window.zpi.listProjects().then(unwrap),
    window.zpi.listRecentSessions().then(unwrap),
    window.zpi.getSettings().then(unwrap),
    window.zpi.assistantSnapshot?.().then(unwrap),
  ]);
  // A newer failure must not discard a usable snapshot, but a newer success supersedes it.
  if (request < appliedRefresh) return;
  appliedRefresh = request;
  const current = useStore.getState();
  const leaveAssistant =
    !assistant?.enabled && current.selected && current.selected === current.assistant?.rootId;
  const records = recent.filter((record) => !deletedSessionIds.has(record.id));
  if (assistant?.root) records.push(assistant.root, ...assistant.tasks);
  const parentIds = new Set(records.map((record) => record.id));
  for (const record of useStore.getState().sessions.values()) {
    if (
      record.assistant?.kind === "task" &&
      record.assistant.ownerId === assistant?.root?.id &&
      retainedSessionViews.has(record.id) &&
      !parentIds.has(record.id)
    ) {
      records.push(record);
      parentIds.add(record.id);
    }
  }
  records.push(
    ...[...useStore.getState().sessions.values()].filter(
      (record) => record.parentSessionId && parentIds.has(record.parentSessionId),
    ),
  );
  useStore.setState({
    projects,
    assistant: assistant && {
      enabled: assistant.enabled,
      rootId: assistant.root?.id,
      automations: assistant.automations,
      selection: assistant.selection,
      selectionValid: assistant.selectionValid,
    },
    sessions: new Map(
      records.map((record) => {
        const current = useStore.getState().sessions.get(record.id);
        const previous = before.get(record.id);
        // Saving the draft's environment does not produce a conversation event.
        if (
          current &&
          record.draft &&
          (!current.draft ||
            current.newWorktree !== previous?.newWorktree ||
            current.worktreeBaseRef !== previous?.worktreeBaseRef)
        )
          return [record.id, current];
        return [
          record.id,
          current && (current.activitySeq ?? 0) > (record.activitySeq ?? 0)
            ? {
                ...record,
                title: current.title !== previous?.title ? current.title : record.title,
                ...(current.worktree && {
                  cwd: current.cwd,
                  worktree: current.worktree,
                  newWorktree: current.newWorktree,
                  worktreeBaseRef: current.worktreeBaseRef,
                }),
                draft: current.draft,
                unreadAt: current.unreadAt,
                pendingQuestion: current.pendingQuestion,
                updatedAt: current.updatedAt,
                activitySeq: current.activitySeq,
                status: current.status,
                running: current.running,
                sideChatActivity: current.sideChatActivity,
              }
            : record,
        ];
      }),
    ),
    ...(request > settingsUpdatedThrough ? { settings } : {}),
  });
  if (leaveAssistant && current.selected === useStore.getState().selected) {
    const next = recent.find((record) => !record.diagnostic && !deletedSessionIds.has(record.id));
    if (next) await selectSession(next.id);
    else await newSession(null);
  }
}
export function accept(snapshot: SessionSnapshot): void {
  applySnapshot(snapshot, false);
}
export function resetSession(snapshot: SessionSnapshot): void {
  applySnapshot(snapshot, true);
}
function applySnapshot(snapshot: SessionSnapshot, editReply: boolean): void {
  const id = snapshot.session.id;
  if (deletedSessionIds.has(id)) return;
  const state = useStore.getState();
  const current = state.views.get(id);
  if (current && current.seq > snapshot.seq) return;
  // A model change can overtake the reset event. A delayed edit reply can follow new pages.
  const reset =
    snapshot.historyResetSeq === undefined ? editReply : !current || current.seq < snapshot.historyResetSeq;
  if (reset) previewLoader.clear(id);
  const historyLoading = reset ? invalidateHistory(id, state.historyLoading) : state.historyLoading;
  retainQuestionDraft(id, snapshot.view.question?.id);
  const views = new Map(state.views),
    sessions = new Map(state.sessions),
    cursors = new Map(state.historyCursors);
  views.set(id, current && !reset ? mergeHistory(current, snapshot.view) : snapshot.view);
  // Model and edit replies carry history, but only the task list can pin or restore a main task.
  const listed = sessions.get(id);
  if (
    snapshot.session.parentSessionId ||
    (snapshot.session.assistant?.kind === "task" &&
      snapshot.session.assistant.ownerId === state.assistant?.rootId)
  )
    sessions.set(id, snapshot.session);
  else if (listed && !snapshot.session.draft)
    sessions.set(id, { ...snapshot.session, pinnedAt: listed.pinnedAt });
  if (reset || !cursors.has(id)) cursors.set(id, snapshot.historyCursor ?? null);
  useStore.setState({ views, sessions, historyCursors: cursors, historyLoading });
  trimViews(id);
}
const readingSessions = new Set<string>();
export async function markSessionRead(id: string): Promise<void> {
  const unreadAt = useStore.getState().sessions.get(id)?.unreadAt;
  if (unreadAt === undefined || readingSessions.has(id)) return;
  readingSessions.add(id);
  try {
    const active = unwrap(await window.zpi.activateSession(id));
    const sessions = new Map(useStore.getState().sessions);
    const record = sessions.get(id);
    // A later completion must retain its own unread indicator.
    if (record?.unreadAt === unreadAt) {
      sessions.set(id, { ...record, unreadAt: active.unreadAt });
      useStore.setState({ sessions });
    }
  } finally {
    readingSessions.delete(id);
  }
}
let selectionGeneration = 0;
// Reserve the user's choice before awaiting a picker, a fork or a list refresh.
export function beginNavigation() {
  const generation = ++selectionGeneration;
  return { current: () => generation === selectionGeneration, trigger: document.activeElement };
}
export async function selectSession(id: string, navigation = beginNavigation()): Promise<void> {
  if (!navigation.current() || deletedSessionIds.has(id)) return;
  if (useStore.getState().sessions.get(id)?.assistant?.kind === "task")
    throw new Error("请在助理中查看任务详情");
  const previous = useStore.getState().selected;
  if (previous && previous !== id) await saveDraft(previous);
  // 保存草稿期间用户可能已重新选择任务，迟到的导航不能覆盖最新意图。
  if (!navigation.current() || deletedSessionIds.has(id)) return;
  localStorage.setItem("zpi.selectedSession", id);
  useStore.setState({ selected: id });
  const unreadAt = useStore.getState().sessions.get(id)?.unreadAt;
  const activation = window.zpi
    .activateSession(id)
    .then(unwrap)
    .then((active) => {
      const record = useStore.getState().sessions.get(id);
      if (record && record.unreadAt === unreadAt && record.unreadAt !== active.unreadAt) {
        const sessions = new Map(useStore.getState().sessions);
        sessions.set(id, { ...record, unreadAt: active.unreadAt });
        useStore.setState({ sessions });
      }
    });
  if (loadedSessions.has(id)) {
    await Promise.all([activation, loadDraft(id), refreshSuggestions(id)]);
    return;
  }
  const existing = snapshotRequests.get(id);
  if (existing) {
    await Promise.all([activation, existing]);
    return;
  }
  const listVersion = requestedRefresh;
  pendingSnapshots.set(id, []);
  const request = (async () => {
    try {
      // Publishing a fallback view mounts the editor, which initializes an empty
      // draft. Wait for the saved draft even when another request fails first.
      const [history, draft, active] = await Promise.allSettled([
        window.zpi.getSessionSnapshot(id).then(unwrap),
        loadDraft(id),
        activation,
      ]);
      if (deletedSessionIds.has(id)) return;
      if (draft.status === "rejected") throw draft.reason;
      if (history.status === "rejected") throw history.reason;
      if (active.status === "rejected") throw active.reason;
      const snapshot = history.value;
      let view = snapshot.view,
        cursor = snapshot.historyCursor ?? null;
      try {
        const reading = readReadingBookmark(localStorage.getItem(`zpi.reading.${id}`));
        while (reading?.following === false && cursor !== null) {
          const needsEarlier = reading.cursor !== undefined && cursor > reading.cursor;
          if (reading.runId) {
            const index = view.runs.findIndex((run) => run.runId === reading.runId);
            // 首轮可能只含书签所在轮的后半段。补齐原有上文后才能恢复轮内偏移。
            if (index > 0 || (index === 0 && (!view.runs[0].historyContinuation || !needsEarlier))) break;
          } else if (!needsEarlier) break;
          const result = await window.zpi.getHistoryPage(id, cursor);
          if (deletedSessionIds.has(id)) return;
          const page = unwrap(result);
          view = mergeHistory(page.view, view);
          cursor = page.cursor;
        }
      } catch (error) {
        if (deletedSessionIds.has(id)) return;
        report(error);
      }

      const queued = queue.filter((e) => e.sessionId === id);
      queue = queue.filter((e) => e.sessionId !== id);
      queueChars = queue.reduce((chars, event) => chars + streamEventChars(event), 0);
      const buffered = [...(pendingSnapshots.get(id) ?? []), ...queued].sort((a, b) => a.seq - b.seq);
      for (const item of coalesceSessionEvents(buffered, () => snapshot.seq)) {
        if (item.seq <= view.seq) continue;
        view = reduceSession(view, item);
        if (item.event.type === "history_reset" && item.event.historyCursor !== undefined)
          cursor = item.event.historyCursor;
      }
      pendingSnapshots.delete(id);
      loadedSessions.add(id);
      const state = useStore.getState();
      const views = new Map(state.views),
        historyCursors = new Map(state.historyCursors),
        sessions = new Map(state.sessions);
      // 权威快照替换视图时，旧生命周期的分页响应必须失效。
      const historyLoading = invalidateHistory(id, state.historyLoading);
      views.delete(id);
      views.set(id, view);
      historyCursors.set(id, cursor);
      // A later list may already have renamed, pinned or archived the task while history loaded.
      let record =
        appliedRefresh > listVersion && !snapshot.session.parentSessionId
          ? sessions.get(id)
          : snapshot.session;
      if (record) {
        for (const e of buffered) if (e.seq > snapshot.seq) record = reduceSessionRecord(record, e);
        sessions.set(id, record);
      }
      retainQuestionDraft(id, view.question?.id);
      useStore.setState({ views, sessions, historyCursors, historyLoading });
      trimViews(id);
    } catch (error) {
      const buffered = [
        ...(pendingSnapshots.get(id) ?? []),
        ...queue.filter((event) => event.sessionId === id),
      ];
      queue = queue.filter((event) => event.sessionId !== id);
      queueChars = queue.reduce((chars, event) => chars + streamEventChars(event), 0);
      pendingSnapshots.delete(id);
      if (draftLoaded.has(id) && !useStore.getState().views.has(id)) {
        const state = useStore.getState();
        useStore.setState({
          views: new Map(state.views).set(id, emptySession(id, state.sessions.get(id)?.title)),
        });
      }
      apply(buffered.sort((a, b) => a.seq - b.seq));
      throw error;
    } finally {
      pendingSnapshots.delete(id);
      snapshotRequests.delete(id);
    }
  })();
  snapshotRequests.set(id, request);
  await request;
  if (loadedSessions.has(id)) await refreshSuggestions(id);
}
export async function loadEarlier(id: string): Promise<void> {
  const state = useStore.getState(),
    cursor = state.historyCursors.get(id);
  if (cursor == null || state.historyLoading.has(id)) return;
  const generation = historyGenerations.get(id) ?? 0;
  const request = {};
  historyRequests.set(id, request);
  useStore.setState({ historyLoading: new Set(state.historyLoading).add(id) });
  try {
    const page = unwrap(await window.zpi.getHistoryPage(id, cursor));
    const current = useStore.getState(),
      view = current.views.get(id);
    // 编辑/重试会替换历史；旧分页响应不能把已移除的内容重新合并回来。
    // 流式事件只增加 seq，不改变历史代次，因此仍可正常合并分页。
    if (
      !view ||
      (historyGenerations.get(id) ?? 0) !== generation ||
      historyRequests.get(id) !== request ||
      current.historyCursors.get(id) !== cursor
    )
      return;
    const views = new Map(current.views),
      cursors = new Map(current.historyCursors);
    views.set(id, mergeHistory(page.view, view));
    cursors.set(id, page.cursor);
    useStore.setState({ views, historyCursors: cursors });
  } finally {
    finishHistoryRequest(id, request);
  }
}
/** Load a complete navigation directory without publishing partial pages. */
export async function loadAllEarlier(id: string): Promise<"loaded" | "stale" | "not-enough"> {
  const initial = useStore.getState();
  const initialCursor = initial.historyCursors.get(id);
  if (initialCursor == null || initial.historyLoading.has(id) || !initial.views.has(id)) return "stale";
  const generation = historyGenerations.get(id) ?? 0;
  const request = {};
  historyRequests.set(id, request);
  const stillCurrent = () => {
    const state = useStore.getState();
    return (
      state.views.has(id) &&
      historyRequests.get(id) === request &&
      (historyGenerations.get(id) ?? 0) === generation &&
      state.historyCursors.get(id) === initialCursor
    );
  };
  useStore.setState({ historyLoading: new Set(initial.historyLoading).add(id) });
  try {
    const pages: SessionView[] = [];
    let cursor: number | null = initialCursor;
    while (cursor !== null) {
      const before: number = cursor;
      const page = unwrap(await window.zpi.getHistoryPage(id, before));
      if (!stillCurrent()) return "stale";
      if (page.cursor !== null && page.cursor >= before) throw new Error("历史分页游标未推进");
      pages.push(page.view);
      cursor = page.cursor;
    }
    if (!stillCurrent()) return "stale";
    const state = useStore.getState();
    const current = state.views.get(id);
    if (!current) return "stale";
    const view = mergeHistoryPages([...pages.reverse(), current]);
    const count = view.runs.reduce(
      (count, run) => count + Number(isNavigableRun(run)) + (run.guides?.length ?? 0),
      0,
    );
    // A partial leading run needs its earlier pages even if the rail will remain hidden.
    if (count < 2 && !current.runs[0]?.historyContinuation) return "not-enough";
    const views = new Map(state.views);
    const cursors = new Map(state.historyCursors);
    views.set(id, view);
    cursors.set(id, null);
    useStore.setState({ views, historyCursors: cursors });
    return "loaded";
  } finally {
    finishHistoryRequest(id, request);
  }
}
const openingDrafts = new Map<string | null, Promise<SessionRecord>>();
export function focusComposer(
  sessionId: string,
  options: { onlyIfFocusLost?: boolean; trigger?: Element | null } = {},
): void {
  requestAnimationFrame(() => {
    const state = useStore.getState();
    const record = state.sessions.get(sessionId);
    const parentId = record?.parentSessionId;
    if (
      !record ||
      state.selected !== (parentId ?? sessionId) ||
      document.visibilityState === "hidden" ||
      workspaceShortcutBlocked("focus-composer") ||
      (options.onlyIfFocusLost && document.activeElement !== options.trigger && hasRestorableFocus())
    )
      return;
    const editor = document.querySelector<HTMLElement>(
      parentId
        ? `[data-side-chat-session="${sessionId}"] .mention-editor[contenteditable=true]`
        : "main .composer-container .mention-editor[contenteditable=true]",
    );
    if (editor?.isConnected && isVisibleShortcutTarget(editor)) editor.focus();
  });
}
export async function openProjectFolder(source: "draft" | "sidebar"): Promise<void> {
  const navigation = beginNavigation();
  const { selected, sessions } = useStore.getState();
  const fromAssistant = selected && sessions.get(selected)?.assistant?.kind === "root";
  const project = unwrap(await window.zpi.addProject(fromAssistant ? null : (selected ?? null)));
  if (!project) return;
  await refresh();
  if (
    source === "sidebar" &&
    (fromAssistant ||
      [...useStore.getState().sessions.values()].some((r) => !r.assistant && r.projectId === project.id))
  )
    return;
  await newSession(project.id, navigation);
}
export async function openAssistant() {
  const navigation = beginNavigation();
  const { id } = unwrap(await window.zpi.openAssistant());
  if (!useStore.getState().sessions.has(id)) await refresh();
  await selectSession(id, navigation);
  if (navigation.current()) focusComposer(id, { onlyIfFocusLost: true, trigger: navigation.trigger });
}
export async function newSession(
  projectId: string | null = useStore.getState().sessions.get(useStore.getState().selected ?? "")
    ?.projectId ?? null,
  navigation = beginNavigation(),
): Promise<string | undefined> {
  // 创建去重与导航意图分开；A → B → A 的最后一次点击不能被 A 的在途资源读取吞掉。
  if (!navigation.current()) return;
  let opening = openingDrafts.get(projectId);
  if (!opening) {
    opening = (async () => {
      const draft = [...useStore.getState().sessions.values()]
        .filter(
          (record) =>
            record.draft &&
            !record.assistant &&
            !record.parentSessionId &&
            record.projectId === projectId &&
            record.archivedAt == null,
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      const record = draft ?? unwrap(await window.zpi.createSession(projectId));
      if (!draft) {
        await refresh();
      }
      return record;
    })();
    openingDrafts.set(projectId, opening);
    const cleanup = () => {
      if (openingDrafts.get(projectId) === opening) openingDrafts.delete(projectId);
    };
    void opening.then(cleanup, cleanup);
  }
  const record = await opening;
  await selectSession(record.id, navigation);
  if (!navigation.current() || useStore.getState().selected !== record.id) return;
  focusComposer(record.id, { onlyIfFocusLost: true, trigger: navigation.trigger });
  return record.id;
}
export async function archiveSession(id: string, confirmation?: string): Promise<void> {
  const review = unwrap(await window.zpi.archiveSession(id, confirmation));
  if (review) {
    useStore.setState({ archiveReview: { id, ...review } });
    return;
  }
  if (useStore.getState().archiveReview?.id === id) useStore.setState({ archiveReview: undefined });
  await refresh();
  if (useStore.getState().selected === id) {
    localStorage.removeItem("zpi.selectedSession");
    useStore.setState({ selected: undefined });
    const next = [...useStore.getState().sessions.values()].find((r) => !r.assistant && !r.diagnostic);
    if (next) await selectSession(next.id);
  }
}
export async function initialize(): Promise<void> {
  try {
    localStorage.removeItem("zpi.sidebarTaskPreferences");
    localStorage.removeItem("zpi.collapsedTaskGroups");
  } catch {
    /* Optional preferences from older versions. */
  }
  try {
    await refresh();
    const records = [...useStore.getState().sessions.values()].filter(
      (r) => !r.diagnostic && r.assistant?.kind !== "task",
    );
    const saved = localStorage.getItem("zpi.selectedSession");
    const first = records.find((r) => r.id === saved) ?? records.find((r) => !r.assistant);
    if (first) await selectSession(first.id);
    else await newSession();
    // 恢复上次打开的任务后才启动后台归档，避免冷启时先归档、后选中同一旧任务。
    const startArchive = window.zpi.startAutoArchive?.();
    if (startArchive) void startArchive.then(unwrap).catch(report);
  } catch (error) {
    report(error);
  } finally {
    useStore.setState({ ready: true });
  }
}

export function addConversationSelection(
  reference: ConversationSelection,
  sessionId = useStore.getState().selected,
  focus = true,
): void {
  if (!sessionId) return;
  const trigger = document.activeElement;
  drafts.afterEdit(sessionId, (draft) => {
    try {
      drafts.set(sessionId, {
        ...draft,
        selections: appendSelection(draft.selections ?? [], reference),
        error: undefined,
      });
      if (focus) focusComposer(sessionId, { onlyIfFocusLost: true, trigger });
    } catch (error) {
      drafts.set(sessionId, { ...draft, error: userErrorMessage(error) });
    }
  });
}
