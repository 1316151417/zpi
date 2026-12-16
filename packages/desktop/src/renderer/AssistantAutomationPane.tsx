import { ChevronLeft, ChevronRight, Loader, Pause, Play } from "lucide-react";
import { useEffect, useState } from "react";
import type { AutomationRun, AutomationSnapshot } from "../shared/automations.ts";
import { scheduleText } from "./AssistantMenu.tsx";
import { formatDateTime } from "./automations/automationFormat.ts";
import { openAssistantTask, paneTask } from "./pane-store.ts";
import { useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { userErrorMessage } from "./user-error.ts";

function outcome(run: AutomationRun) {
  if (run.dispatchStatus === "skipped") return "已跳过";
  if (run.dispatchStatus === "failed_to_dispatch") return "派发失败";
  return run.outcome
    ? { running: "运行中", succeeded: "已完成", failed: "失败", stopped: "已停止" }[run.outcome]
    : "派发中";
}

export function AssistantAutomationPane({ id, visible }: { id: string; visible: boolean }) {
  const job = useStore((s) => s.assistant?.automations.find((a) => a.automationId === id));
  const project = useStore((s) => s.projects.find((p) => p.id === job?.projectId));
  const [history, setHistory] = useState<AutomationSnapshot>();
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const runningTask = useStore((s) => {
    for (const task of s.sessions.values()) {
      if (task.running && task.assistant?.kind === "task" && task.assistant.automationId === id) return true;
    }
    return false;
  });
  useEffect(() => {
    if (!visible || !job) return;
    let current = true;
    window.zpi
      .assistantAutomation({ action: "list", history: job.automationId, page })
      .then(unwrap)
      .then((result) => {
        if (!current) return;
        setHistoryError("");
        setHistory(result);
      })
      .catch((e) => {
        if (current) setHistoryError(userErrorMessage(e));
      });
    return () => {
      current = false;
    };
  }, [job, visible, page]);
  if (!job) return <div className="side-chat-loading">定时任务已删除</div>;
  const action = job.lifecycleStatus === "failed" ? "restart" : job.enabled ? "pause" : "resume";
  const apply = async (action: "pause" | "resume" | "restart" | "run") => {
    setBusy(true);
    setError("");
    try {
      unwrap(await window.zpi.assistantAutomation({ action, id }));
      if (action === "run") setPage(1);
    } catch (e) {
      setError(userErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const running =
    runningTask || history?.runs.some((run) => run.outcome === "running" || run.dispatchStatus === "claimed");
  return (
    <section className="assistant-schedule" aria-label="助理定时任务详情">
      <h2>{job.title}</h2>
      <div className="assistant-meta">
        {job.projectId ? (project?.name ?? "已移除的项目") : "独立任务"} · {scheduleText(job)}
      </div>
      <div className="assistant-meta">
        {job.enabled
          ? `下次执行 ${formatDateTime(job.nextRunAt)}`
          : job.lifecycleStatus === "completed"
            ? "已完成"
            : job.lifecycleStatus === "failed"
              ? "已失败"
              : "已暂停"}
      </div>
      <p>{job.prompt}</p>
      <div className="assistant-actions">
        <button disabled={busy || running} onClick={() => void apply("run")}>
          {running ? <Loader size={14} className="task-running-icon" /> : <Play size={14} />}立即运行
        </button>
        {job.lifecycleStatus !== "completed" && (
          <button disabled={busy} onClick={() => void apply(action)}>
            {job.enabled ? <Pause size={14} /> : <Play size={14} />}
            {job.enabled ? "暂停" : action === "restart" ? "重新启动" : "恢复"}
          </button>
        )}
      </div>
      {(error || job.lastError) && <p role="alert">{error || userErrorMessage(job.lastError)}</p>}
      <h3>运行记录</h3>
      {historyError && <p role="alert">{historyError}</p>}
      {!history && !historyError && <span className="assistant-meta">加载中…</span>}
      {history?.runs.length === 0 && <span className="assistant-meta">暂无运行记录</span>}
      {history?.runs.map((run) => {
        const sessionId = run.sessionId;
        return (
          <div key={run.runId}>
            <button
              className="assistant-row"
              disabled={!sessionId}
              onClick={() => sessionId && paneTask(openAssistantTask(sessionId))}
            >
              <span>
                {formatDateTime(run.scheduledAt)} · {run.trigger === "manual" ? "手动" : "定时"}
              </span>
              <small>{outcome(run)}</small>
              {sessionId && <ChevronRight size={14} />}
            </button>
            {run.error && (
              <div className="assistant-meta">
                {run.dispatchStatus === "skipped"
                  ? run.error === "assistant_disabled"
                    ? "助理已关闭，已跳过本次执行。"
                    : "电脑休眠或应用未运行，已错过执行时间。"
                  : userErrorMessage(run.error)}
              </div>
            )}
          </div>
        );
      })}
      {history && history.pages > 1 && (
        <div className="assistant-actions">
          <button aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            <ChevronLeft size={14} />
          </button>
          {page} / {history.pages}
          <button aria-label="下一页" disabled={page >= history.pages} onClick={() => setPage(page + 1)}>
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
