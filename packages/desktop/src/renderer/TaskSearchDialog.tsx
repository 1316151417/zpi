// Ported from ZCode command-center/CommandCenterDialog and quickPickStyles (Apache-2.0).
import * as Dialog from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { ChevronDown, MessageSquare, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectRecord, SessionRecord, TaskSearchResult } from "../shared/bridge.ts";
import { type TaskSearchSnippet, unassignedTaskWorkspace } from "../shared/task-search.ts";
import { HighlightedMatchText } from "./HighlightedMatchText.tsx";
import { formatTaskRelativeTime } from "./sidebar-task-model.ts";
import { report, useStore } from "./store.ts";
import { clearTaskSearchHistory, readTaskSearchHistory, rememberTaskSearch } from "./task-search-history.ts";
import { distinctTaskSnippets } from "./task-search-model.ts";
import { unwrap } from "./unwrap.ts";
import { useDialogDismiss } from "./use-dialog-dismiss.ts";
import { useOverlayShortcut } from "./use-overlay-shortcut.ts";
import { userErrorMessage } from "./user-error.ts";

export function TaskSearchDialog({
  selected,
  workspaceKey,
  projects,
  onClose: onClosed,
  onSelectTask,
}: {
  selected?: SessionRecord;
  workspaceKey: string;
  projects: ProjectRecord[];
  onClose: () => void;
  onSelectTask: (task: SessionRecord, query?: string, snippet?: TaskSearchSnippet) => Promise<void>;
}) {
  const [open, close] = useDialogDismiss(onClosed);
  useOverlayShortcut("search", open, close);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef(document.activeElement);
  const composing = useRef(false);
  const [raw, setRaw] = useState("");
  const query = raw.trim();
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [history, setHistory] = useState(() => readTaskSearchHistory(workspaceKey));
  const workspace = query ? null : selected?.projectId ? workspaceKey : unassignedTaskWorkspace;
  const [result, setResult] = useState<{
    query: string;
    workspace: string | null;
    tasks: TaskSearchResult[];
  }>();
  const [taskError, setTaskError] = useState("");
  const taskSelected = useRef(false);
  const taskRevision = useStore((state) =>
    [...state.sessions.values()]
      .filter((task) => !task.assistant && !task.draft && !task.parentSessionId && task.archivedAt == null)
      .map((task) => `${task.id}:${task.title}:${task.status}`)
      .join("\n"),
  );
  useEffect(() => {
    setTaskError("");
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(
      () =>
        void window.zpi
          .searchTasks(query, workspace)
          .then(unwrap)
          .then((tasks) => {
            if (!cancelled) setResult({ query, workspace, tasks });
          })
          .catch((error) => {
            if (!cancelled) setTaskError(userErrorMessage(error));
          }),
      query ? 200 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, workspace, taskRevision]);
  const loading = result?.query !== query || result?.workspace !== workspace;
  const tasks =
    !result || loading ? [] : query ? result.tasks : result.tasks.filter((task) => task.id !== selected?.id);
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const taskItem = (task: TaskSearchResult) => {
    const label =
      query &&
      ((task.projectId && projectNames.get(task.projectId)) ??
        task.cwd?.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ??
        "ZPI");
    const time = formatTaskRelativeTime(task.updatedAt);
    const snippets = distinctTaskSnippets(task.snippets);
    return (snippets.length ? snippets : [undefined]).map((snippet, index) => {
      const key = snippet ? `${task.id}:${index}` : task.id;
      return (
        <Command.Item
          key={key}
          value={key}
          className="task-search-item"
          onSelect={() => {
            if (query) rememberTaskSearch(workspaceKey, query);
            taskSelected.current = true;
            close();
            void onSelectTask(task, query || undefined, snippet).catch(report);
          }}
        >
          <MessageSquare size={14} className="task-search-icon" />
          <span className={query ? "task-search-task-text" : "task-search-title"}>
            <span className="task-search-title">
              <HighlightedMatchText text={task.title.trim() || "未命名任务"} query={query} />
            </span>
            {snippet && (
              <span className="task-search-snippet">
                <HighlightedMatchText text={snippet.text} query={query} />
              </span>
            )}
          </span>
          {query && <span className="task-search-metadata">{label}</span>}
          <span className={query ? "task-search-timestamp" : "task-search-metadata"}>{time}</span>
        </Command.Item>
      );
    });
  };
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-backdrop" />
        <Dialog.Content
          className="task-search-dialog"
          data-shortcut-owner="search"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (taskSelected.current) {
              // Focus the selected hit after Radix releases the exiting dialog's focus scope.
              document.querySelector<HTMLInputElement>(".task-find-bar input")?.focus();
              return;
            }
            if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (composing.current || event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
        >
          <Dialog.Title className="task-search-sr-only">搜索任务</Dialog.Title>
          <Command
            shouldFilter={false}
            loop
            className="task-search-command"
            onKeyDownCapture={(event) => {
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                if (event.key === "Enter" || event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                event.stopPropagation();
              }
            }}
          >
            <div className="task-search-header">
              <div className="task-search-input-wrap">
                <Search size={16} />
                <Command.Input
                  ref={input}
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={() => {
                    composing.current = false;
                  }}
                  value={raw}
                  onValueChange={setRaw}
                  placeholder="搜索任务"
                  aria-label="搜索任务"
                />
              </div>
            </div>
            <Command.List className="task-search-list">
              <Command.Group heading={query ? "任务" : "最近任务"} className="task-search-group">
                {taskError ? (
                  <div role="alert" className="task-search-empty">
                    {taskError}
                  </div>
                ) : loading ? (
                  <div className="task-search-empty">正在搜索任务…</div>
                ) : tasks.length ? (
                  tasks.map(taskItem)
                ) : (
                  <div className="task-search-empty">{query ? "暂无相关结果" : "暂无最近任务"}</div>
                )}
              </Command.Group>
            </Command.List>

            {!query && history.length > 0 && (
              <>
                <div className="task-search-history-heading">
                  搜索历史
                  <button
                    type="button"
                    aria-label="清除搜索历史"
                    onClick={() => {
                      clearTaskSearchHistory(workspaceKey);
                      setHistory([]);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className={`task-search-history ${historyExpanded ? "expanded" : ""}`}>
                  {history.map((entry) => (
                    <button
                      type="button"
                      key={entry}
                      className="task-search-history-chip"
                      onClick={() => {
                        setRaw(entry);
                        input.current?.focus();
                      }}
                    >
                      <span>{entry}</span>
                    </button>
                  ))}
                  {history.length > 6 && (
                    <button
                      type="button"
                      className="task-search-history-expand"
                      aria-label={historyExpanded ? "折叠搜索历史" : "展开搜索历史"}
                      onClick={() => setHistoryExpanded(!historyExpanded)}
                    >
                      <ChevronDown
                        size={14}
                        style={{ transform: historyExpanded ? "rotate(180deg)" : undefined }}
                      />
                    </button>
                  )}
                </div>
              </>
            )}
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
