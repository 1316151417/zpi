import { ChevronRight, RefreshCw, X } from "lucide-react";
import { type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  type Automation,
  type AutomationRequest,
  type AutomationSnapshot,
  automationLimit,
  limitMessage,
} from "../../shared/automations.ts";
import { drafts, focusComposer, refresh, selectSession, useStore } from "../store.ts";
import { unwrap } from "../unwrap.ts";
import { hasAutomationFailureState } from "./automationFormat.ts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Spinner,
} from "./controls.tsx";
import { Editor } from "./Editor.tsx";
import { AutomationCreateDropdown, AutomationKeepAwakeNotice } from "./primitives.tsx";
import { RunHistory } from "./RunHistory.tsx";
import { TaskCards } from "./TaskCards.tsx";
import { cn } from "./utils.ts";

export interface AutomationsNavigation {
  leave: (navigate: () => void) => void;
  home: () => void;
}
type Confirmation = { title: string; description: string; action: string; confirm: () => void };
const filters = ["全部", "进行中", "已完成", "失败"];
function status(task: Automation) {
  if (hasAutomationFailureState(task)) return "失败";
  return task.lifecycleStatus === "completed" ? "已完成" : "进行中";
}
export function AutomationsPage({
  ref,
  defaultProject,
  keepAwake,
  onKeepAwake,
  onSettings,
  onExit,
  initialId,
}: {
  ref: Ref<AutomationsNavigation>;
  defaultProject?: string | null;
  keepAwake: boolean;
  onKeepAwake: (value: boolean) => void;
  onSettings: () => void;
  onExit: () => void;
  initialId?: string;
}) {
  const [page, setPage] = useState(initialId ?? "list");
  const [data, setData] = useState<AutomationSnapshot>();
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [filter, setFilter] = useState("全部");
  const [dialog, setDialog] = useState<Confirmation>();
  const [dirty, setDirty] = useState(false);
  const [toast, setToast] = useState<{ text: string; id?: string }>();
  const report = (error: unknown) =>
    setToast({ text: error instanceof Error ? error.message : "操作失败，请重试" });
  const version = useRef(0);
  const writing = useRef(false);
  const [runsPage, setRunsPage] = useState<number>();
  const id = page === "list" || page === "create" ? undefined : page;
  const history = runsPage ? id : undefined;
  const tasks = data?.tasks ?? [];
  const editing = tasks.find((t) => t.automationId === id);
  const visible = tasks.filter((t) => filter === "全部" || status(t) === filter);
  const home = useCallback(() => {
    setDirty(false);
    setRunsPage(undefined);
    setPage("list");
  }, []);
  const leave = useCallback(
    (navigate: () => void) => {
      if (writing.current) return;
      if (!dirty) navigate();
      else
        setDialog({
          title: "丢弃定时任务的草稿？",
          description: "你对这个定时任务的更改将会丢失",
          action: "丢弃",
          confirm: navigate,
        });
    },
    [dirty],
  );
  useImperativeHandle(ref, () => ({ leave, home: () => leave(home) }), [leave, home]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 4000);
    return () => clearTimeout(timer);
  }, [toast]);
  const load = useCallback(async () => {
    if (writing.current) return;
    const token = ++version.current;
    try {
      const snapshot = unwrap(await window.zpi.automations({ action: "list", history, page: runsPage }));
      if (token !== version.current) return;
      setData(snapshot);
      if (id && !snapshot.tasks.some((t) => t.automationId === id)) {
        home();
        setToast({ text: "未找到该定时任务，可能已被删除" });
      }
    } catch (error) {
      if (version.current === token)
        setToast({ text: error instanceof Error ? error.message : "加载失败，请重试" });
    }
  }, [id, history, runsPage, home]);
  useEffect(() => {
    if (page === "create") return;
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      clearInterval(timer);
      version.current++;
    };
  }, [load, page]);
  async function change(request: Exclude<AutomationRequest, { action: "list" | "latestManual" }>) {
    if (writing.current) return false;
    writing.current = true;
    version.current++;
    setBusy(request.id ?? "create");
    try {
      const snapshot = unwrap(await window.zpi.automations({ ...request, history, page: runsPage }));
      setData(snapshot);
      if (runsPage && runsPage > snapshot.pages) setRunsPage(snapshot.pages);
      if (request.action === "run" || (request.action === "save" && request.run)) {
        const task = snapshot.tasks.find((t) => t.automationId === request.id);
        if (task) setToast({ text: `正在运行“${task.title}”…`, id: task.automationId });
      } else if (request.action === "save" || request.action === "delete") {
        if (request.action === "save") setFilter("全部");
        home();
      }
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally {
      writing.current = false;
      setBusy(undefined);
    }
  }
  const toggle = (task: Automation, enabled: boolean) =>
    void change({ action: enabled ? "resume" : "pause", id: task.automationId });
  const remove = (task: Automation) =>
    setDialog({
      title: "删除定时任务",
      description: `确定删除“${task.title}”？此操作无法撤销。`,
      action: "删除",
      confirm: () => void change({ action: "delete", id: task.automationId }),
    });
  const openSession = (id: string) =>
    leave(() => {
      void refresh()
        .then(async () => {
          const session = useStore.getState().sessions.get(id);
          if (!session || session.archivedAt != null) throw new Error("目标会话已归档或已删除");
          await selectSession(id);
          onExit();
        })
        .catch(report);
    });
  async function viaChat() {
    const id = unwrap(await window.zpi.createSession(defaultProject ?? null)).id;
    await refresh();
    await selectSession(id);
    const text = "每个工作日 9 点，汇总当前项目的代码变更和待跟进事项。";
    const draft = drafts.get(id);
    if (draft) drafts.set(id, { ...draft, text, selection: [text.length, text.length] });
    onExit();
    focusComposer(id);
  }
  function create(chat = false) {
    if (tasks.length >= automationLimit) {
      setToast({ text: limitMessage });
      return;
    }
    if (chat) void viaChat().catch(report);
    else setPage("create");
  }
  async function showLatest(id: string) {
    const snapshot = unwrap(await window.zpi.automations({ action: "latestManual", id }));
    const sessionId = snapshot.runs[0]?.sessionId;
    if (sessionId) openSession(sessionId);
    else if (page === id) setRunsPage(1);
    else
      leave(() => {
        setRunsPage(1);
        setPage(id);
      });
    setToast(undefined);
  }
  const createButton = (
    <AutomationCreateDropdown onManually={() => create()} onViaChat={() => create(true)} />
  );
  const notice = <AutomationKeepAwakeNotice checked={keepAwake} onChange={onKeepAwake} />;
  return (
    <main className="automation-ui automation-page relative flex min-h-0 min-w-0 flex-1 flex-col text-foreground">
      <header
        data-testid="automations-main-drag-region"
        className="automation-bar flex h-12 shrink-0 items-center gap-2 px-5 text-ui-base"
      >
        {page === "list" ? (
          <span>自动化</span>
        ) : (
          <>
            <button
              type="button"
              data-testid="automation-edit-back"
              className="shrink-0 text-foreground-subtle hover:text-foreground"
              onClick={() => leave(home)}
            >
              自动化
            </button>
            <ChevronRight size={14} className="text-foreground-subtlest" />
            <span className="truncate" aria-current="page">
              {editing?.title ?? "新建任务"}
            </span>
          </>
        )}
      </header>
      <div key={page} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-5xl flex-col px-4 py-4 md:px-6 md:py-6">
          <div className="mx-auto w-full max-w-4xl px-4 pb-8 lg:px-8 lg:pb-10">
            {!data ? (
              <Spinner className="mx-auto size-5" />
            ) : page === "list" ? (
              <div data-automations-content className="flex flex-col">
                <div className="flex flex-col gap-3">
                  <h1 className="text-[30px] font-medium leading-[34px] tracking-[0.114px]">自动化</h1>
                  <p className="text-ui-base leading-5 text-foreground-subtlest">
                    按计划运行任务，或在需要时随时执行。
                  </p>
                </div>
                {tasks.length ? (
                  <>
                    <div className="mt-8 flex items-center justify-between gap-2">
                      <span className="rounded-full bg-selected px-3 py-1 text-ui-base font-medium">
                        定时任务
                      </span>
                      <div className="flex items-center gap-3">
                        <Button
                          aria-label="刷新"
                          title="刷新"
                          variant="outline"
                          size="icon-md"
                          disabled={refreshing}
                          onClick={() => {
                            setRefreshing(true);
                            void load().finally(() => setRefreshing(false));
                          }}
                        >
                          <RefreshCw className={refreshing ? "animate-spin" : ""} size={14} strokeWidth={2} />
                        </Button>
                        {createButton}
                      </div>
                    </div>
                    <div
                      className="mt-3 flex flex-wrap items-center gap-1.5"
                      data-testid="automations-status-filter"
                    >
                      {filters.map((key) => (
                        <button
                          type="button"
                          key={key}
                          aria-pressed={filter === key}
                          className={cn(
                            "rounded-full px-2.5 py-0.5 text-ui-sm font-medium",
                            filter === key
                              ? "bg-selected text-foreground"
                              : "text-foreground-subtle hover:bg-hover hover:text-foreground",
                          )}
                          onClick={() => setFilter(key)}
                        >
                          {key}
                        </button>
                      ))}
                    </div>
                    <div className="mt-5 flex flex-col gap-4">
                      {notice}
                      <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                        已创建任务
                      </h2>
                      {visible.length ? (
                        <TaskCards
                          visibleAutomations={visible}
                          operationId={busy}
                          onEdit={(task) => setPage(task.automationId)}
                          onToggle={toggle}
                          onRunNow={(task) => void change({ action: "run", id: task.automationId })}
                          onRestart={(task) => void change({ action: "restart", id: task.automationId })}
                          onDelete={remove}
                        />
                      ) : (
                        <div className="py-10 text-center text-foreground-subtle">没有符合条件的任务</div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="mt-8 flex flex-col gap-4">
                    <div
                      data-automations-empty-state
                      className="flex h-[226px] w-full items-center justify-center rounded-2xl border border-card-border bg-background px-4"
                    >
                      <div className="flex translate-y-2 flex-col items-center gap-5">
                        <p className="text-ui-base font-medium leading-5 text-foreground-subtlest">
                          还没有定时任务
                        </p>
                        {createButton}
                      </div>
                    </div>
                    {notice}
                  </div>
                )}
              </div>
            ) : (
              <Editor
                editing={editing}
                defaultProject={defaultProject}
                onDirty={setDirty}
                history={
                  runsPage && (
                    <RunHistory
                      runs={data.runs}
                      runsPage={runsPage}
                      runsTotalPages={data.pages}
                      setRunsPage={setRunsPage}
                      onDeleteRun={(runId) => void change({ action: "deleteRun", id: page, runId })}
                      onOpenSession={openSession}
                    />
                  )
                }
                onShowHistory={(show) => setRunsPage(show ? (runsPage ?? 1) : undefined)}
                saving={!!busy}
                onSave={(input, replaceSchedule, run) =>
                  change({ action: "save", id: editing?.automationId, input, replaceSchedule, run })
                }
                onToggle={toggle}
                onDelete={remove}
                onSettings={onSettings}
              />
            )}
          </div>
        </div>
      </div>
      {toast && (
        <div
          role="status"
          className="absolute top-12 left-1/2 z-30 flex max-w-[90%] -translate-x-1/2 items-center gap-3 rounded-xl border border-card-border bg-popover px-4 py-3 shadow-lg"
        >
          <span>{toast.text}</span>
          {toast.id && (
            <button
              type="button"
              className="shrink-0 font-medium"
              onClick={() => toast.id && void showLatest(toast.id).catch(report)}
            >
              查看
            </button>
          )}
          <button type="button" aria-label="关闭" onClick={() => setToast(undefined)}>
            <X size={14} />
          </button>
        </div>
      )}
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) setDialog(undefined);
        }}
      >
        {dialog && (
          <DialogContent>
            <DialogTitle className="pr-7 text-ui-xl font-semibold">{dialog.title}</DialogTitle>
            <DialogClose className="absolute right-5 top-5" aria-label="关闭">
              <X size={16} />
            </DialogClose>
            <DialogDescription className="break-words text-foreground-subtle">
              {dialog.description}
            </DialogDescription>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline">取消</Button>
              </DialogClose>
              <Button
                data-testid="confirm-dialog-confirm"
                variant="destructive"
                onClick={() => {
                  setDialog(undefined);
                  dialog.confirm();
                }}
              >
                {dialog.action}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </main>
  );
}
