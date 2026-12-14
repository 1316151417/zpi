import { ActionHint, type FindRequest, type FindState } from "@zpi-dev/ui";
import { Maximize2, MessageCircle, Minimize2, Plus } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { formatShortcut } from "../shared/shortcuts.ts";
import { BackgroundTaskPane } from "./BackgroundTaskPane.tsx";
import { BrowserPane } from "./BrowserPane.tsx";
import { ChangesPane } from "./ChangesPane.tsx";
import { FileManagerPane } from "./FileManagerPane.tsx";
import { PaneLauncher } from "./PaneLauncher.tsx";
import { PaneTabOverview } from "./PaneTabOverview.tsx";
import { PaneTabs } from "./PaneTabs.tsx";
import {
  canOpenSideChat,
  openNewPaneTab,
  paneTask,
  selectReviewSource,
  togglePaneFullView,
  updatePaneFullView,
  usePane,
  visiblePaneTabs,
} from "./pane-store.ts";
import "./pane-tabs.css";
import { ReviewPane } from "./ReviewPane.tsx";
import { SideChatPane } from "./SideChatPane.tsx";
import { SubagentPane } from "./SubagentPane.tsx";
import { useStore } from "./store.ts";
import { TaskDirectory } from "./TaskActivity.tsx";
import { TerminalPane } from "./TerminalPane.tsx";
import { unwrap } from "./unwrap.ts";
export function RightPane({
  available,
  leftCollapsed = false,
  sessionId,
  findRequest,
  onFindStateChange,
  onSettings,
  workspaceVisible = true,
}: {
  findRequest?: FindRequest;
  onFindStateChange?: (state: FindState) => void;
  available: number;
  leftCollapsed?: boolean;
  sessionId?: string;
  onSettings: () => void;
  workspaceVisible?: boolean;
}) {
  const sideChatAvailable = useStore((state) => {
    const record = state.sessions.get(sessionId ?? "");
    return canOpenSideChat(record);
  });
  const state = usePane();
  const conversationTitle = useStore((state) => state.sessions.get(sessionId ?? "")?.title ?? "对话");
  const fullViewShortcut = useStore((state) =>
    state.settings?.shortcuts.enabled ? state.settings.shortcuts.bindings["pane-full-view"] : null,
  );
  const panel = useRef<HTMLElement>(null);
  const fullView = Boolean(state.fullView);
  const followLeft = state.open && leftCollapsed;
  const previous = useRef({ open: state.open, fullView, sessionId, followLeft });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { open: state.open, fullView, sessionId, followLeft };
    if (before.sessionId !== sessionId || before.fullView || fullView) return;
    const toggled = before.open !== state.open;
    if (!toggled && before.followLeft === followLeft) return;
    const element = panel.current;
    if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // 左栏开合时右栏的目标宽度也会变化，两者必须同步。仅右栏自身开合时锁住内容宽度。
    element.dataset.animating = toggled ? "true" : "sidebar";
    let active = true;
    const finish = () => {
      if (!active) return;
      active = false;
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", finish);
      element.removeAttribute("data-animating");
    };
    // 依实际过渡结束或取消清理。快速反向时，上一轮完成回调不得移除新一轮样式。
    const frame = requestAnimationFrame(() => {
      const transitions = element.getAnimations().filter((animation) => animation instanceof CSSTransition);
      void Promise.allSettled(transitions.map((animation) => animation.finished)).then(finish);
    });
    window.addEventListener("resize", finish);
    return finish;
  }, [fullView, sessionId, state.open, followLeft]);
  const tabs = visiblePaneTabs(sessionId, state.tabs);
  const activeTab =
    state.fullView === "conversation" ? undefined : tabs.find((tab) => tab.id === state.active);
  const active = activeTab?.id;
  const visibleTabId = workspaceVisible && state.open ? active : undefined;
  const sideChatId =
    workspaceVisible && state.open && activeTab?.type === "side-chat" ? activeTab.childSessionId : null;
  useLayoutEffect(() => {
    const sync = () => {
      const viewing = document.visibilityState === "visible" && document.hasFocus();
      paneTask(window.zpi.setVisibleSideChat(viewing ? sideChatId : null).then(unwrap));
    };
    sync();
    if (sideChatId === null) return;
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [sideChatId]);
  return (
    <aside ref={panel} className="right-pane" hidden={!state.open} inert={!state.open} aria-label="右侧栏">
      <hr
        className="right-resizer"
        aria-label="右侧栏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={(event) => {
          panel.current?.removeAttribute("data-animating");
          panel.current?.setAttribute("data-resizing", "true");
          event.currentTarget.setPointerCapture(event.pointerId);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            usePane.setState({
              ratio: Math.max(0.2, Math.min(0.7, (window.innerWidth - event.clientX) / available)),
            });
        }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId);
          localStorage.setItem("zpi.rightPaneRatio", String(usePane.getState().ratio));
        }}
        onLostPointerCapture={() => panel.current?.removeAttribute("data-resizing")}
        onKeyDown={(event) => {
          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
            event.preventDefault();
            panel.current?.removeAttribute("data-animating");
            const ratio = Math.max(
              0.2,
              Math.min(0.7, state.ratio + (event.key === "ArrowLeft" ? 0.03 : -0.03)),
            );
            usePane.setState({ ratio });
            localStorage.setItem("zpi.rightPaneRatio", String(ratio));
          }
        }}
      />
      <div className="right-pane-frame">
        <div className="right-pane-content">
          <div className="pane-header">
            {state.open && <PaneTabOverview key={`overview:${sessionId ?? ""}`} sessionId={sessionId} />}
            <PaneTabs key={sessionId ?? ""} tabs={tabs} active={active}>
              {state.fullView && (
                <button
                  className={`pane-tab pane-conversation-tab ${state.fullView === "conversation" ? "selected" : ""}`}
                  role="tab"
                  aria-selected={state.fullView === "conversation"}
                  aria-label={conversationTitle}
                  onClick={() => updatePaneFullView("conversation")}
                >
                  <MessageCircle size={16} />
                  <span className="pane-conversation-title">{conversationTitle}</span>
                </button>
              )}
            </PaneTabs>
            <button className="pane-add-tab" aria-label="新增侧栏标签" onClick={openNewPaneTab}>
              <Plus size={16} />
            </button>
            <div className="pane-drag-space" aria-hidden="true" />
            <ActionHint
              label={state.fullView ? "退出完整视图" : "进入完整视图"}
              shortcut={fullViewShortcut ? formatShortcut(fullViewShortcut, window.zpi.platform) : ""}
              appearance="control"
              side="bottom"
            >
              <button
                className="pane-header-action"
                aria-label={state.fullView ? "退出完整视图" : "进入完整视图"}
                aria-pressed={Boolean(state.fullView)}
                onClick={togglePaneFullView}
              >
                {state.fullView ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
            </ActionHint>
          </div>
          {tabs.length === 0 && (
            <PaneLauncher sessionId={sessionId} sideChatAvailable={sideChatAvailable} hasReview={false} />
          )}
          {state.tabs.map((tab) => (
            <div
              key={tab.id}
              className="pane-content"
              role="tabpanel"
              aria-label={tab.title}
              hidden={tab.id !== active}
            >
              {tab.type === "new-tab" ? (
                <PaneLauncher
                  sessionId={sessionId}
                  sideChatAvailable={sideChatAvailable}
                  hasReview={tabs.some((tab) => tab.type === "changes" && Boolean(tab.reviewSource))}
                />
              ) : tab.type === "file-manager" ||
                tab.type === "file" ||
                (tab.type === "changes" && tab.path) ? (
                <FileManagerPane
                  tab={tab}
                  visible={tab.id === visibleTabId}
                  findRequest={tab.id === active ? findRequest : undefined}
                  onFindStateChange={onFindStateChange}
                />
              ) : tab.type === "background-task" ? (
                <BackgroundTaskPane
                  sessionId={tab.sessionId}
                  taskId={tab.taskId}
                  visible={tab.id === visibleTabId}
                />
              ) : tab.type === "task-directory" ? (
                <TaskDirectory sessionId={tab.sessionId} visible={tab.id === visibleTabId} />
              ) : tab.type === "subagent" ? (
                <SubagentPane tab={tab} visible={tab.id === visibleTabId} />
              ) : tab.type === "side-chat-loading" ? (
                <div
                  className="side-chat-loading"
                  role="status"
                  aria-busy="true"
                  aria-label="正在创建辅助对话"
                />
              ) : tab.type === "side-chat" ? (
                <SideChatPane
                  sessionId={tab.childSessionId}
                  visible={tab.id === visibleTabId}
                  onSettings={onSettings}
                />
              ) : tab.type === "changes" && tab.reviewSource ? (
                <ReviewPane
                  sessionId={tab.sessionId}
                  visible={tab.id === visibleTabId}
                  source={tab.reviewSource ?? "unstaged"}
                  onSourceChange={(source) => selectReviewSource(tab.id, source)}
                  findRequest={tab.id === active ? findRequest : undefined}
                  onFindStateChange={onFindStateChange}
                />
              ) : tab.type === "changes" ? (
                <ChangesPane
                  findRequest={tab.id === active ? findRequest : undefined}
                  onFindStateChange={onFindStateChange}
                  sessionId={tab.sessionId}
                  runId={tab.runId}
                  path={tab.path}
                  toolCallId={tab.toolCallId}
                  visible={tab.id === visibleTabId}
                />
              ) : tab.type === "terminal" ? (
                <TerminalPane
                  id={tab.id}
                  sessionId={tab.sessionId}
                  cwd={tab.cwd}
                  profile={tab.profile}
                  visible={tab.id === visibleTabId}
                />
              ) : (
                <BrowserPane state={tab.state} visible={tab.id === visibleTabId} />
              )}
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}
