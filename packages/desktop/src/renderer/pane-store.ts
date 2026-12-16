import { type BackgroundTask, type ConversationSelection, type SubagentTask, toolFile } from "@zpi-dev/ui";
import {
  type FileLocation,
  type FileOpenOrigin,
  markdownHtmlBrowserUrl,
  resolveLinkTarget,
  type WebOpenOptions,
  webOpenTarget,
} from "@zpi-dev/ui/links";
import { useEffect } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type {
  BrowserState,
  FilePreview,
  PaneEvent,
  SessionRecord,
  TerminalProfile,
} from "../shared/bridge.ts";
import type { ReviewSource } from "../shared/review.ts";
import {
  accept,
  addConversationSelection,
  closeSideChat,
  deletedSessionIds,
  focusComposer,
  forgetDeletedSession,
  loadDraft,
  refreshSuggestions,
  report,
  retainedSessionViews,
  useStore,
} from "./store.ts";
import { terminalTitle } from "./terminal-presentation.ts";
import { unwrap } from "./unwrap.ts";
import { userErrorMessage } from "./user-error.ts";

type PaneTabData<Preview> = (
  | { id: string; type: "background-task"; title: string; sessionId: string; taskId: string }
  | {
      id: string;
      type: "side-chat";
      title: string;
      sessionId: string;
      childSessionId: string;
      ordinal: number;
    }
  | { id: string; type: "side-chat-loading"; title: string; sessionId: string; ordinal: number }
  | { id: string; type: "task-directory"; title: string; sessionId: string }
  | { id: string; type: "assistant-automation"; title: string; sessionId: string; automationId: string }
  | {
      id: string;
      type: "subagent";
      assistantTask?: boolean;
      title: string;
      sessionId: string;
      childSessionId: string;
    }
  | {
      id: string;
      type: "file-diff";
      sessionId: string;
      runId: string;
      path: string;
      toolCallId?: string;
      title: string;
      cwd?: string;
    }
  | {
      id: string;
      type: "review";
      sessionId: string;
      reviewSource: ReviewSource;
      title: string;
      cwd?: string;
    }
  | { id: string; type: "terminal"; title: string; sessionId: string; cwd: string; profile?: TerminalProfile }
  | { id: string; type: "new-tab"; title: string; sessionId?: string }
  | {
      id: string;
      type: "file-manager";
      title: string;
      sessionId: string;
      cwd: string;
      workspaceName: string;
      preview?: Preview;
      revealPath?: string;
    }
  | { id: string; type: "file"; title: string; sessionId: string; preview: Preview; cwd?: string }
  | { id: string; type: "browser"; title: string; sessionId?: string; state: BrowserState; fileKey?: string }
) & { ownerSessionId?: string; openedAt?: number };
export type PaneTab = PaneTabData<FilePreview>;
export type PaneTabSummary = PaneTabData<Pick<FilePreview, "path" | "location">>;
type ClosedFileTab = Extract<PaneTabSummary, { type: "file" | "file-manager" }>;
export type FilePaneTab = Extract<PaneTab, { type: "file-manager" | "file" | "file-diff" }>;
export function isFilePaneTab(
  tab: PaneTabSummary,
): tab is Extract<PaneTabSummary, { type: FilePaneTab["type"] }> {
  return tab.type === "file-manager" || tab.type === "file" || tab.type === "file-diff";
}
type PaneFullView = "side-pane" | "conversation";
interface PanePreference {
  open: boolean;
  active?: string;
  fullView?: PaneFullView | null;
}
interface PaneState {
  open: boolean;
  tabs: PaneTab[];
  recentClosed: { tab: PaneTabSummary; closedAt: number }[];
  fullView: PaneFullView | null;
  active?: string;
  ratio: number;
  preferences: Map<string | undefined, PanePreference>;
}
let savedRatio = 0.45;
try {
  const value = Number(localStorage.getItem("zpi.rightPaneRatio"));
  if (value >= 0.2 && value <= 0.7) savedRatio = value;
} catch {
  /* Optional UI preference. */
}
export const usePane = create<PaneState>(() => ({
  open: false,
  tabs: [],
  recentClosed: [],
  fullView: null,
  ratio: savedRatio,
  preferences: new Map(),
}));
export function useSideChatBlocked(parentId: string | undefined) {
  const childId = usePane((state) => {
    const tab = state.tabs.find(
      (tab) => tab.id === state.active && tab.type === "side-chat" && tab.sessionId === parentId,
    );
    return tab?.type === "side-chat" ? tab.childSessionId : undefined;
  });
  return useStore((state) => Boolean(state.views.get(childId ?? "")?.question));
}
export function useUnreadSideChatParents() {
  const tabs = usePane(useShallow((state) => state.tabs.filter((tab) => tab.type === "side-chat")));
  useEffect(() => {
    if (window.zpi.platform === "darwin")
      paneTask(window.zpi.setOpenSideChats(tabs.map((tab) => tab.childSessionId)).then(unwrap));
  }, [tabs]);
  return useStore(
    useShallow(
      (state) =>
        new Set(
          tabs.flatMap((tab) =>
            state.sessions.get(tab.childSessionId)?.unreadAt !== undefined ? [tab.sessionId] : [],
          ),
        ),
    ),
  );
}
export function canOpenSideChat(record: SessionRecord | undefined) {
  return Boolean(
    record &&
      !record.assistant &&
      !record.draft &&
      !record.parentSessionId &&
      !(record.newWorktree && !record.worktree),
  );
}
export function visiblePaneTabs(sessionId: string | undefined, tabs?: PaneTab[]): PaneTab[];
export function visiblePaneTabs(sessionId: string | undefined, tabs: PaneTabSummary[]): PaneTabSummary[];
export function visiblePaneTabs(
  sessionId: string | undefined,
  tabs: PaneTabSummary[] = usePane.getState().tabs,
) {
  return tabs.filter((tab) => tabOwner(tab) === sessionId);
}
function paneOwner(id: string | undefined) {
  if (id === undefined) return;
  const record = useStore.getState().sessions.get(id);
  if (record?.assistant?.kind === "task") return record.assistant.ownerId;
  if (record) return record.parentSessionId ?? id;
  // Archived child records leave the recent list, but their retained panes can still navigate.
  return (
    usePane.getState().tabs.find((tab) => tab.sessionId === id && tab.ownerSessionId !== undefined)
      ?.ownerSessionId ?? id
  );
}
function tabOwner(tab: PaneTabSummary) {
  return tab.ownerSessionId ?? paneOwner(tab.sessionId);
}
function ownerDeleted(id: string | undefined) {
  return id !== undefined && deletedSessionIds.has(id);
}
function restorePane() {
  const sessionId = useStore.getState().selected;
  const state = usePane.getState();
  const tabs = visiblePaneTabs(sessionId, state.tabs);
  const saved = state.preferences.get(sessionId);
  usePane.setState({
    open: saved?.open ?? tabs.length > 0,
    fullView: (saved?.open ?? tabs.length > 0) ? (saved?.fullView ?? null) : null,
    active: tabs.find((tab) => tab.id === saved?.active)?.id ?? tabs.at(-1)?.id,
  });
}
export function setPaneOpen(open: boolean) {
  if (open && visiblePaneTabs(useStore.getState().selected).length === 0) {
    openNewPaneTab();
    return;
  }
  const state = usePane.getState();
  const preferences = new Map(state.preferences);
  preferences.set(useStore.getState().selected, {
    open,
    active: state.active,
    fullView: open ? state.fullView : null,
  });
  usePane.setState({ open, preferences, fullView: open ? state.fullView : null });
}
export function activatePaneTab(id: string) {
  const sessionId = useStore.getState().selected;
  if (!visiblePaneTabs(sessionId).some((tab) => tab.id === id)) return;
  const state = usePane.getState();
  const preferences = new Map(state.preferences);
  const fullView = state.fullView ? "side-pane" : null;
  preferences.set(sessionId, { open: state.open, active: id, fullView });
  usePane.setState({ active: id, preferences, fullView });
}
export function revealSideChat(childId: string, before: PaneState["preferences"]): string | undefined {
  const state = usePane.getState();
  const tab = state.tabs.find((tab) => tab.type === "side-chat" && tab.childSessionId === childId);
  if (tab?.type !== "side-chat") return;
  const parentId = tab.sessionId;
  // Switching tabs (even away and back) or collapsing replaces this parent's preference.
  if (state.preferences.get(parentId) !== before.get(parentId)) return;
  const preferences = new Map(state.preferences);
  const fullView = preferences.get(parentId)?.fullView;
  preferences.set(parentId, {
    open: true,
    active: tab.id,
    fullView: fullView ? "side-pane" : null,
  });
  usePane.setState({ preferences });
  if (parentId === useStore.getState().selected) restorePane();
  return parentId;
}
export function reorderPaneTab(id: string, targetId: string) {
  const state = usePane.getState();
  const visible = visiblePaneTabs(useStore.getState().selected, state.tabs);
  const source = visible.find((tab) => tab.id === id);
  if (!source || id === targetId || !visible.some((tab) => tab.id === targetId)) return;
  const reordered = visible.filter((tab) => tab.id !== id);
  reordered.splice(
    visible.findIndex((tab) => tab.id === targetId),
    0,
    source,
  );
  const ids = new Set(visible.map((tab) => tab.id));
  let index = 0;
  usePane.setState({ tabs: state.tabs.map((tab) => (ids.has(tab.id) ? (reordered[index++] ?? tab) : tab)) });
}
const terminalReplayLimit = 512 * 1024;
export const terminalOutput = new Map<string, string>();
export const terminalExited = new Set<string>();
export const terminalListeners = new Map<string, (event: Extract<PaneEvent, { type: "terminal" }>) => void>();
const orphanedTerminals = new Set<string>();
export function terminalReplay(id: string) {
  const tail = (terminalOutput.get(id) ?? "").slice(-terminalReplayLimit);
  const first = tail.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}
function clearTerminalState(id: string) {
  terminalOutput.delete(id);
  terminalExited.delete(id);
  terminalListeners.delete(id);
}
async function closeTerminal(id: string, owner: string | undefined) {
  if (ownerDeleted(owner)) {
    // A failed kill leaves the PTY protecting its workspace until it exits.
    // Drop only that owner's events, including those racing the close reply.
    if (!terminalExited.has(id)) orphanedTerminals.add(id);
    clearTerminalState(id);
  }
  unwrap(await window.zpi.closeTerminal(id));
  orphanedTerminals.delete(id);
  clearTerminalState(id);
}
export function listenPanes() {
  restorePane();
  const offSelection = useStore.subscribe((state, previous) => {
    if (state.sessions !== previous.sessions) {
      for (const [child, request] of subagentRequests) {
        const parent = state.sessions.get(request.owner);
        if (!parent || parent.archivedAt != null) subagentRequests.delete(child);
      }
      for (const tab of usePane.getState().tabs) {
        const parent = state.sessions.get(tabOwner(tab) ?? "");
        if (
          (!parent || parent.archivedAt != null) &&
          (tab.type === "side-chat" ||
            tab.type === "side-chat-loading" ||
            tab.type === "subagent" ||
            tab.type === "task-directory" ||
            tab.type === "background-task")
        )
          paneTask(closeTab(tab.id));
      }
    }
    if (state.selected !== previous.selected) restorePane();
  });
  const offActive = usePane.subscribe((state, previous) => {
    if (!state.open || (state.open === previous.open && state.active === previous.active)) return;
    const tab = state.tabs.find((tab) => tab.id === state.active);
    if (tab?.type !== "side-chat" || !retainedSessionViews.has(tab.childSessionId)) return;
    const id = tab.childSessionId;
    void refreshSuggestions(id, () => retainedSessionViews.has(id)).catch(report);
  });
  const offEvents = window.zpi.onPaneEvent((event) => {
    if (event.type === "terminal") {
      if (orphanedTerminals.has(event.id)) {
        if (event.exited) orphanedTerminals.delete(event.id);
        return;
      }
      // Trim in batches so small PTY writes don't copy the entire replay buffer each time.
      const output = (terminalOutput.get(event.id) ?? "") + event.data;
      terminalOutput.set(
        event.id,
        output.length > terminalReplayLimit + 32 * 1024 ? output.slice(-terminalReplayLimit) : output,
      );
      if (event.exited) terminalExited.add(event.id);
      terminalListeners.get(event.id)?.(event);
    } else {
      const current = usePane.getState();
      usePane.setState({
        tabs: current.tabs.map((tab) =>
          tab.type === "browser" && tab.id === event.state.id
            ? { ...tab, state: event.state, title: event.state.title || "浏览器" }
            : tab,
        ),
      });
    }
  });
  return () => {
    subagentRequests.clear();
    offSelection();
    offActive();
    offEvents();
  };
}
function showTab(tab: PaneTab) {
  const ownerSessionId = tabOwner(tab);
  if (ownerDeleted(ownerSessionId)) return;
  // Archival removes child records from the session list; retain their original owner.
  tab = { ...tab, ownerSessionId, openedAt: tab.openedAt ?? Date.now() };
  const current = usePane.getState();
  const preferences = new Map(current.preferences);
  const fullView = current.preferences.get(ownerSessionId)?.fullView;
  preferences.set(ownerSessionId, {
    open: true,
    active: tab.id,
    fullView: fullView ? "side-pane" : null,
  });
  const launcher = current.tabs.find(
    (item) =>
      item.id === current.preferences.get(ownerSessionId)?.active &&
      item.type === "new-tab" &&
      tabOwner(item) === ownerSessionId,
  );
  const existing = current.tabs.some((item) => item.id === tab.id);
  const replaceLauncher = launcher && tab.type !== "new-tab";
  const tabs = replaceLauncher
    ? existing
      ? current.tabs
          .filter((item) => item.id !== launcher.id)
          .map((item) => (item.id === tab.id ? tab : item))
      : current.tabs.map((item) => (item.id === launcher.id ? tab : item))
    : existing
      ? current.tabs.map((item) => (item.id === tab.id ? tab : item))
      : [...current.tabs, tab];
  usePane.setState({ preferences, tabs });
  // 异步打开时冻结来源任务；迟到结果只更新来源任务，不能展开或激活当前任务的侧栏。
  if (ownerSessionId === useStore.getState().selected) restorePane();
}
const pendingSideChats = new Map<string, { tabId: string; promise: Promise<string | undefined> }>();
let sideChatRequest = 0;
export async function loadSideChat(id: string, current = () => true) {
  retainedSessionViews.add(id);
  try {
    // Draft readiness is required before mounting the editor; optional suggestions are not.
    const [snapshot, draft] = await Promise.allSettled([
      window.zpi.getSessionSnapshot(id).then(unwrap),
      loadDraft(id),
    ]);
    if (!current()) return;
    if (snapshot.status === "rejected") throw snapshot.reason;
    if (draft.status === "rejected") throw draft.reason;
    accept(snapshot.value);
    const retained = () => retainedSessionViews.has(id) && current();
    void refreshSuggestions(id, retained).catch((error) => {
      if (retained()) report(error);
    });
  } catch (error) {
    retainedSessionViews.delete(id);
    throw error;
  }
}
export async function openSideChat(parentId: string, reference?: ConversationSelection) {
  const focusOrigin = document.activeElement;
  const state = usePane.getState();
  const active = state.tabs.find(
    (tab) => tab.id === state.active && tab.type === "side-chat" && tab.sessionId === parentId,
  );
  let childId = reference && active?.type === "side-chat" ? active.childSessionId : undefined;
  if (childId && active) {
    showTab(active);
    const snapshot = await window.zpi.getSessionSnapshot(childId);
    if (
      !usePane
        .getState()
        .tabs.some(
          (tab) => tab.id === active.id && tab.type === "side-chat" && tab.childSessionId === childId,
        )
    )
      return;
    if (!snapshot.ok && snapshot.error.code === "not_found") {
      await closeTab(active.id);
      childId = undefined;
    } else {
      const view = unwrap(snapshot).view;
      if (view.question) throw new Error("辅助对话正在等待你处理请求");
    }
  }
  if (!childId) {
    let pending = pendingSideChats.get(parentId);
    if (!pending) {
      const used = new Set(
        visiblePaneTabs(parentId).flatMap((tab) =>
          tab.type === "side-chat" || tab.type === "side-chat-loading" ? [tab.ordinal] : [],
        ),
      );
      let ordinal = 1;
      while (used.has(ordinal)) ordinal++;
      const tabId = `side-chat:request:${++sideChatRequest}`;
      const tab = {
        id: tabId,
        type: "side-chat-loading" as const,
        title: `辅助对话 ${ordinal}`,
        ordinal,
        sessionId: parentId,
      };
      showTab(tab);
      const current = () => usePane.getState().tabs.some((item) => item.id === tabId);
      const promise = (async () => {
        let created: string | undefined;
        try {
          const record = unwrap(await window.zpi.createSideChat(parentId));
          created = record.id;
          if (current()) await loadSideChat(record.id, current);
          const parent = useStore.getState().sessions.get(parentId);
          if (!current() || !parent || parent.archivedAt != null || ownerDeleted(parentId)) {
            await releaseSideChatTab(parentId, record.id);
            await closeTab(tabId);
            return;
          }
          // Replace in place: completion must not reopen a collapsed pane or change the active tab.
          usePane.setState((state) => ({
            tabs: state.tabs.map((item) =>
              item.id === tabId && item.type === "side-chat-loading"
                ? { ...item, type: "side-chat", childSessionId: record.id }
                : item,
            ),
          }));
          return record.id;
        } catch (error) {
          if (created) await releaseSideChatTab(parentId, created).catch(report);
          const stillOpen = current();
          await closeTab(tabId);
          if (stillOpen) throw error;
        } finally {
          if (pendingSideChats.get(parentId)?.tabId === tabId) pendingSideChats.delete(parentId);
        }
      })();
      pending = { tabId, promise };
      pendingSideChats.set(parentId, pending);
    }
    childId = await pending.promise;
  }
  if (!childId) return;
  const pane = usePane.getState();
  const tab = pane.tabs.find((tab) => tab.type === "side-chat" && tab.childSessionId === childId);
  if (!tab) return;
  if (reference) addConversationSelection(reference, childId, false);
  if (pane.open && pane.active === tab.id && useStore.getState().selected === parentId)
    focusComposer(childId, {
      onlyIfFocusLost: true,
      trigger: focusOrigin?.matches('input, textarea, [contenteditable="true"]') ? undefined : focusOrigin,
    });
}
const subagentRequests = new Map<string, { owner: string }>();
async function showSubagent(tab: Extract<PaneTab, { type: "subagent" }>) {
  const child = tab.childSessionId;
  const owner = tabOwner(tab) ?? tab.sessionId;
  const parent = useStore.getState().sessions.get(owner);
  if (!parent || parent.archivedAt != null || ownerDeleted(owner)) return false;
  const request = { owner };
  subagentRequests.set(child, request);
  try {
    const result = await window.zpi.getSessionSnapshot(child);
    // Check before accept: it also inserts the child into the session and history caches.
    if (subagentRequests.get(child) !== request) return false;
    const snapshot = unwrap(result);
    const binding = snapshot.session.assistant;
    if (tab.assistantTask && (binding?.kind !== "task" || binding.ownerId !== owner))
      throw new Error("助理任务不存在");
    accept(snapshot);
    showTab({ ...tab, title: tab.assistantTask ? snapshot.session.title : tab.title, ownerSessionId: owner });
    retainedSessionViews.add(child);
    return true;
  } catch (error) {
    if (subagentRequests.get(child) !== request) return false;
    throw error;
  } finally {
    if (subagentRequests.get(child) === request) subagentRequests.delete(child);
  }
}
export async function openAssistantTask(taskId: string) {
  const owner = useStore.getState().assistant?.rootId;
  if (!owner) throw new Error("助理会话不存在");
  await showSubagent({
    id: `assistant-task:${taskId}`,
    type: "subagent",
    assistantTask: true,
    title: "助理任务",
    sessionId: owner,
    childSessionId: taskId,
  });
}
export function openAssistantAutomation(automationId: string) {
  const assistant = useStore.getState().assistant;
  const job = assistant?.automations.find((task) => task.automationId === automationId);
  if (!assistant?.rootId || !job) throw new Error("助理定时任务已删除");
  showTab({
    id: `assistant-automation:${automationId}`,
    type: "assistant-automation",
    title: job.title,
    sessionId: assistant.rootId,
    automationId,
  });
}
export async function openSubagent(task: SubagentTask) {
  await showSubagent({
    id: `subagent:${task.childSessionId}`,
    type: "subagent",
    title: task.description,
    sessionId: task.parentSessionId,
    childSessionId: task.childSessionId,
  });
}
export function openNewPaneTab() {
  showTab({
    id: `new-tab:${crypto.randomUUID()}`,
    type: "new-tab",
    title: "新标签页",
    sessionId: useStore.getState().selected,
  });
}
export async function openFileManager(sessionId: string, revealPath?: string) {
  const ownerSessionId = paneOwner(sessionId);
  const workspace = unwrap(await window.zpi.getWorkspaceInfo(sessionId));
  if (ownerDeleted(ownerSessionId)) return;
  showTab({
    id: `file-manager:${crypto.randomUUID()}`,
    type: "file-manager",
    title: "文件",
    sessionId,
    ownerSessionId,
    cwd: workspace.cwd,
    workspaceName: workspace.projectId
      ? workspace.projectName
      : workspace.cwd.split(/[\\/]/).at(-1) || "Workspace",
    revealPath,
  });
}
const fileManagerRequests = new Map<string, number>();
let fileManagerVersion = 0;
export async function navigateFileManager(tabId: string, path: string) {
  const tab = usePane.getState().tabs.find((tab) => tab.id === tabId);
  if (!tab || !isFilePaneTab(tab)) return;
  if (tab.type === "file" && pendingFileReads)
    fileOpenVersions.set(`file:${tab.sessionId}:${tab.preview.path}`, ++fileOpenVersion);
  const version = ++fileManagerVersion;
  fileManagerRequests.set(tabId, version);
  const owner = tabOwner(tab);
  try {
    const result = await window.zpi.readFilePreview(tab.sessionId, path);
    if (fileManagerRequests.get(tabId) !== version || ownerDeleted(owner)) return;
    const preview = unwrap(result);
    // Navigation updates this instance without activating a tab or changing task ownership.
    usePane.setState((state) => ({
      tabs: state.tabs.map((item) => {
        if (item.id !== tabId) return item;
        const title = preview.path.split(/[\\/]/).at(-1) || "文件";
        if (item.type === "file-manager") return { ...item, preview, title };
        if (item.type === "file" || item.type === "file-diff")
          return {
            id: item.id,
            type: "file",
            sessionId: item.sessionId,
            ownerSessionId: item.ownerSessionId,
            cwd: item.cwd,
            preview,
            title,
          };
        return item;
      }),
    }));
  } finally {
    if (fileManagerRequests.get(tabId) === version) fileManagerRequests.delete(tabId);
  }
}
export function openFileDiff(sessionId: string, runId: string, path: string, toolCallId?: string) {
  if (!path || !runId) return;
  const existing = usePane
    .getState()
    .tabs.find(
      (tab) =>
        tab.type === "file-diff" &&
        tab.sessionId === sessionId &&
        tab.runId === runId &&
        tab.path === path &&
        tab.toolCallId === toolCallId,
    );
  if (existing) {
    fileManagerRequests.delete(existing.id);
    showTab(existing);
    return;
  }
  showTab({
    id: availableTabId(`file-diff:${JSON.stringify([sessionId, runId, toolCallId, path])}`),
    type: "file-diff",
    sessionId,
    runId,
    path,
    toolCallId,
    cwd: useStore.getState().sessions.get(sessionId)?.cwd,
    title: path.split(/[\\/]/).at(-1) || path,
  });
}
export function openReview(sessionId: string) {
  const existing = usePane
    .getState()
    .tabs.find((tab) => tab.type === "review" && tab.sessionId === sessionId);
  showTab(
    existing ?? {
      id: `review:${sessionId}`,
      type: "review",
      sessionId,
      reviewSource: "unstaged",
      title: "审查",
      cwd: useStore.getState().sessions.get(sessionId)?.cwd,
    },
  );
}
export function selectReviewSource(id: string, reviewSource: ReviewSource) {
  usePane.setState((state) => ({
    tabs: state.tabs.map((tab) => (tab.id === id && tab.type === "review" ? { ...tab, reviewSource } : tab)),
  }));
}
export async function openTerminal(sessionId: string, ownerSessionId = paneOwner(sessionId)) {
  const cwd = unwrap(await window.zpi.getWorkspaceInfo(sessionId)).cwd;
  if (ownerDeleted(ownerSessionId)) return;
  const created = unwrap(await window.zpi.createTerminal(sessionId));
  if (ownerDeleted(ownerSessionId)) return closeTerminal(created.id, ownerSessionId);
  const title = terminalTitle(
    cwd,
    usePane
      .getState()
      .tabs.filter((tab) => tab.type === "terminal" && tabOwner(tab) === ownerSessionId)
      .map((tab) => tab.title),
  );
  showTab({
    type: "terminal",
    id: created.id,
    title,
    sessionId,
    ownerSessionId,
    cwd,
    profile: created.profile,
  });
}
export async function openBrowser(
  url = "",
  sessionId = useStore.getState().selected,
  ownerSessionId = paneOwner(sessionId),
) {
  if (ownerDeleted(ownerSessionId)) return;
  const created = unwrap(await window.zpi.createBrowser(url));
  if (ownerDeleted(ownerSessionId)) {
    unwrap(await window.zpi.closeBrowser(created.id));
    return;
  }
  showTab({ type: "browser", id: created.id, title: "浏览器", sessionId, ownerSessionId, state: created });
}
export async function openWebLink(
  url: string,
  options?: WebOpenOptions,
  sessionId = useStore.getState().selected,
) {
  if (webOpenTarget(url, options) === "app-browser") await openBrowser(url, sessionId);
  else unwrap(await window.zpi.openExternal(url));
}
const fileOpenVersions = new Map<string, number>();
let fileOpenVersion = 0;
let pendingFileReads = 0;
function availableTabId(preferred: string) {
  return usePane.getState().tabs.some((tab) => tab.id === preferred)
    ? `${preferred}:${crypto.randomUUID()}`
    : preferred;
}
export async function openFile(
  sessionId: string,
  path: string,
  location?: FileLocation,
  origin?: FileOpenOrigin,
) {
  await openFileTab(sessionId, path, location, origin);
}
function findOpenFile(sessionId: string, path: string) {
  return usePane
    .getState()
    .tabs.find((tab) => tab.type === "file" && tab.sessionId === sessionId && tab.preview.path === path);
}
function isCurrentFileClosure(tab: ClosedFileTab) {
  const record = useStore.getState().sessions.get(tab.sessionId);
  return (
    (!record || (record.parentSessionId ?? record.id) === tabOwner(tab)) &&
    usePane.getState().recentClosed.some((entry) => entry.tab === tab)
  );
}
async function openFileTab(
  sessionId: string,
  path: string,
  location?: FileLocation,
  origin?: FileOpenOrigin,
  restoring?: ClosedFileTab,
): Promise<boolean> {
  const ownerSessionId = restoring?.ownerSessionId ?? paneOwner(sessionId);
  if (restoring?.type === "file") {
    const live = findOpenFile(sessionId, path);
    if (live) {
      if (tabOwner(live) !== ownerSessionId) return false;
      fileManagerRequests.delete(live.id);
      showTab(live);
      return true;
    }
  }
  const state = useStore.getState();
  const cwd = restoring?.cwd ?? state.sessions.get(sessionId)?.cwd;
  const target = resolveLinkTarget(path, { cwd });
  // Streamed write/edit parameters are a preview, not a file that already exists on disk.
  const runs = restoring?.type === "file-manager" ? [] : (state.views.get(sessionId)?.runs ?? []);
  for (const run of runs) {
    if (run.status !== "running") continue;
    for (const block of run.orderedBlocks) {
      if (
        block.type !== "tool" ||
        !["write", "edit"].includes(block.name) ||
        !["preparing", "running"].includes(block.status)
      )
        continue;
      const file = toolFile(block);
      const pending = file && resolveLinkTarget(file.path, { cwd });
      if (
        file &&
        (file.path === path ||
          (target?.kind === "file" && pending?.kind === "file" && target.path === pending.path))
      ) {
        openFileDiff(sessionId, run.runId, file.path, block.toolCallId);
        return true;
      }
    }
  }
  const requestKey =
    restoring?.type === "file-manager"
      ? restoring.id
      : `file:${sessionId}:${target?.kind === "file" ? target.path : path}`;
  const version = ++fileOpenVersion;
  fileOpenVersions.set(requestKey, version);
  pendingFileReads++;
  try {
    const result = await window.zpi.readFilePreview(sessionId, path, location);
    if (ownerDeleted(ownerSessionId) || fileOpenVersions.get(requestKey) !== version) return false;
    if (restoring && !isCurrentFileClosure(restoring)) return false;
    const preview = unwrap(result);
    if (restoring?.type === "file-manager") {
      showTab({ ...restoring, openedAt: Date.now(), preview });
      return true;
    }
    const id = `file:${sessionId}:${preview.path}`;
    // 相对路径和符号链接可能指向同一标签；较旧的读取或关闭前的刷新不得重新提交。
    if ((fileOpenVersions.get(id) ?? 0) > version) return false;
    fileOpenVersions.set(id, version);
    if (preview.kind === "directory") {
      unwrap(await window.zpi.fileAction(sessionId, preview.path, "reveal"));
      return true;
    }
    const url = markdownHtmlBrowserUrl(
      preview.path,
      preview.location ?? location ?? (target?.kind === "file" ? target : undefined),
      origin,
    );
    if (url) {
      const existing = usePane
        .getState()
        .tabs.find(
          (tab): tab is Extract<PaneTab, { type: "browser" }> =>
            tab.type === "browser" && tab.sessionId === sessionId && tab.state.url === url,
        );
      if (existing) {
        showTab({ ...existing, fileKey: id });
        return true;
      }
      const created = unwrap(await window.zpi.createBrowser(url));
      if (
        ownerDeleted(ownerSessionId) ||
        fileOpenVersions.get(id) !== version ||
        fileOpenVersions.get(requestKey) !== version
      ) {
        unwrap(await window.zpi.closeBrowser(created.id));
        return false;
      }
      showTab({
        type: "browser",
        id: created.id,
        title: "浏览器",
        sessionId,
        ownerSessionId,
        state: created,
        fileKey: id,
      });
      return true;
    }
    const existing = findOpenFile(sessionId, preview.path);
    if (existing && restoring) {
      if (tabOwner(existing) !== ownerSessionId) return false;
      showTab(existing);
      return true;
    }
    if (existing) fileManagerRequests.delete(existing.id);
    showTab({
      id: existing?.id ?? availableTabId(restoring?.id ?? id),
      type: "file",
      title: preview.path.split("/").at(-1) ?? preview.path,
      sessionId,
      ownerSessionId,
      preview,
      cwd,
    });
    return true;
  } finally {
    // 仅在读取未结束时保留版本，避免已关闭文件永久占用状态。
    if (--pendingFileReads === 0) fileOpenVersions.clear();
  }
}
/** Only a successful explicit deletion proves that retained native panes must be closed. */
export async function deleteSessionWithPanes(sessionId: string) {
  unwrap(await window.zpi.deleteSession(sessionId));
  const state = usePane.getState();
  forgetDeletedSession(sessionId);
  for (const [child, request] of subagentRequests) {
    if (request.owner === sessionId) subagentRequests.delete(child);
  }
  await Promise.all(
    state.tabs
      .filter((tab) => tabOwner(tab) === sessionId)
      .map((tab) =>
        closeTab(tab.id).catch((error) =>
          report(new Error(`任务已删除，但侧栏清理失败：${userErrorMessage(error)}`, { cause: error })),
        ),
      ),
  );
  // A failed native close cannot leave a tab owned by a permanently deleted task.
  const current = usePane.getState();
  const tabs = current.tabs.filter((tab) => tabOwner(tab) !== sessionId);
  const preferences = new Map(current.preferences);
  preferences.delete(sessionId);
  usePane.setState({
    tabs,
    preferences,
    recentClosed: current.recentClosed.filter(({ tab }) => tabOwner(tab) !== sessionId),
  });
  if (tabs.length !== current.tabs.length) restorePane();
}
async function releaseSideChatTab(parent: string, child: string) {
  if (ownerDeleted(parent)) retainedSessionViews.delete(child);
  else await closeSideChat(child);
}
function summarizeTab(tab: PaneTab): PaneTabSummary {
  if ((tab.type === "file" || tab.type === "file-manager") && tab.preview) {
    const { path, location } = tab.preview;
    return { ...tab, preview: { path, location } };
  }
  return tab;
}
export async function closeTab(id: string) {
  const state = usePane.getState(),
    tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  fileManagerRequests.delete(id);
  if (tab.type === "side-chat-loading" && pendingSideChats.get(tab.sessionId)?.tabId === id)
    pendingSideChats.delete(tab.sessionId);
  if (pendingFileReads) {
    if (tab.type === "file")
      fileOpenVersions.set(`file:${tab.sessionId}:${tab.preview.path}`, ++fileOpenVersion);
    if (tab.type === "browser" && tab.fileKey) fileOpenVersions.set(tab.fileKey, ++fileOpenVersion);
  }
  if (tab.type === "terminal") await closeTerminal(id, tabOwner(tab));
  if (tab.type === "browser") unwrap(await window.zpi.closeBrowser(id));
  if (tab.type === "subagent") {
    subagentRequests.delete(tab.childSessionId);
    retainedSessionViews.delete(tab.childSessionId);
  }
  if (tab.type === "side-chat") await releaseSideChatTab(tab.sessionId, tab.childSessionId);
  const current = usePane.getState();
  const tabs = current.tabs.filter((item) => item.id !== id);
  const preferences = new Map(current.preferences);
  const owner = tabOwner(tab);
  const saved = preferences.get(owner);
  if (saved) {
    const visible = visiblePaneTabs(owner, tabs);
    const previous = visiblePaneTabs(owner, current.tabs);
    const index = previous.findIndex((item) => item.id === id);
    preferences.set(owner, {
      open: saved.open && visible.length > 0,
      fullView: visible.length > 0 ? saved.fullView : null,
      active: saved.active === id ? visible[Math.min(index, visible.length - 1)]?.id : saved.active,
    });
  }
  const recentClosed =
    ownerDeleted(owner) || ["new-tab", "side-chat", "side-chat-loading"].includes(tab.type)
      ? current.recentClosed
      : [
          { tab: summarizeTab(tab), closedAt: Date.now() },
          ...current.recentClosed.filter((item) => item.tab.id !== tab.id),
        ].slice(0, 8);
  usePane.setState({ tabs, preferences, recentClosed });
  restorePane();
}
export function paneTask(task: Promise<unknown>) {
  void task.catch(report);
}

export function openTaskDirectory(sessionId: string) {
  showTab({ id: `tasks:${sessionId}`, type: "task-directory", title: "任务目录", sessionId });
}
export function openBackgroundTask(task: BackgroundTask) {
  showTab({
    id: task.taskId,
    type: "background-task",
    title: task.description,
    sessionId: task.sessionId,
    taskId: task.taskId,
  });
}

export function updatePaneFullView(fullView: PaneFullView | null) {
  const state = usePane.getState();
  const preferences = new Map(state.preferences);
  const owner = useStore.getState().selected;
  preferences.set(owner, { open: state.open, active: state.active, fullView });
  usePane.setState({ fullView, preferences });
}
export function togglePaneFullView() {
  const state = usePane.getState();
  if (!state.open) setPaneOpen(true);
  updatePaneFullView(state.fullView ? null : "side-pane");
}
export async function closePaneTabs(except?: string) {
  const tabs = visiblePaneTabs(useStore.getState().selected);
  for (const tab of tabs) if (tab.id !== except) await closeTab(tab.id);
}
export async function reopenPaneTab(id: string) {
  const item = usePane.getState().recentClosed.find((item) => item.tab.id === id);
  const owner = useStore.getState().selected;
  if (!item || tabOwner(item.tab) !== owner || ownerDeleted(owner)) return;
  const tab = item.tab;
  if (tab.type === "browser") await openBrowser(tab.state.url, tab.sessionId, owner);
  else if (tab.type === "terminal") await openTerminal(tab.sessionId, owner);
  else if (tab.type === "file" || tab.type === "file-manager") {
    if (!isCurrentFileClosure(tab)) return;
    if (tab.preview) {
      const { path, location } = tab.preview;
      if (!(await openFileTab(tab.sessionId, path, location, undefined, tab))) return;
    } else if (tab.type === "file-manager") showTab({ ...tab, openedAt: Date.now(), preview: undefined });
  } else if (tab.type === "subagent") {
    if (!(await showSubagent({ ...tab, openedAt: Date.now() }))) return;
  } else showTab({ ...tab, openedAt: Date.now() });
  usePane.setState((state) => ({ recentClosed: state.recentClosed.filter((closed) => closed !== item) }));
}
