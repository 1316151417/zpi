import * as Popover from "@radix-ui/react-popover";
import {
  BotMessageSquare,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CircleStop,
  Loader,
  MessageCircleQuestion,
} from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { type Automation, isOneShotAutomation } from "../shared/automations.ts";
import type { SessionRecord } from "../shared/bridge.ts";
import {
  describeAutomationCardSchedule,
  formatDateTime,
  hasAutomationFailureState,
} from "./automations/automationFormat.ts";
import { openAssistantAutomation, openAssistantTask, paneTask } from "./pane-store.ts";
import { compareTasks, formatTaskRelativeTime } from "./sidebar-task-model.ts";
import { useStore } from "./store.ts";
import "./assistant.css";

const taskStates = {
  running: [Loader, "运行中"],
  waiting: [MessageCircleQuestion, "等待回答"],
  completed: [CircleCheck, "已完成"],
  aborted: [CircleStop, "已停止"],
  interrupted: [CircleAlert, "已中断"],
  error: [CircleAlert, "失败"],
} as const;
const jobStates = { active: "已启用", paused: "已暂停", completed: "已完成", failed: "失败" };

export function scheduleText(job: Automation) {
  if (isOneShotAutomation(job)) return job.nextRunAt ? formatDateTime(job.nextRunAt) : "仅一次";
  const text = describeAutomationCardSchedule(job);
  return text === "自定义" ? job.cronExpr : text;
}

function taskState(record: SessionRecord) {
  return record.pendingQuestion ? "waiting" : record.running ? "running" : (record.status ?? "interrupted");
}

function isClosed(task: SessionRecord) {
  return task.assistant?.kind === "task" && task.assistant.closedAt !== undefined;
}

function jobState(job: Automation) {
  if (hasAutomationFailureState(job)) return [CircleAlert, "异常"] as const;
  const icon = job.lifecycleStatus === "completed" ? CircleCheck : job.enabled ? CalendarClock : CirclePause;
  return [icon, jobStates[job.lifecycleStatus]] as const;
}

function TaskRows({ tasks, dismiss }: { tasks: SessionRecord[]; dismiss(): void }) {
  const projects = useStore((s) => s.projects);
  const [limit, setLimit] = useState(20);
  return (
    <>
      {tasks.slice(0, limit).map((task) => {
        const state = taskState(task);
        const [Icon, status] = taskStates[state];
        const project = task.projectId
          ? (projects.find((p) => p.id === task.projectId)?.name ?? "已移除的项目")
          : "独立任务";
        return (
          <button
            key={task.id}
            className="assistant-row"
            onClick={() => {
              dismiss();
              paneTask(openAssistantTask(task.id));
            }}
          >
            <Icon size={16} className={state === "running" ? "task-running-icon" : undefined} />
            <span>
              <span title={task.title}>{task.title}</span>
              <small>
                {project} · {formatTaskRelativeTime(task.updatedAt)}
              </small>
            </span>
            <small>{isClosed(task) ? "已结束" : status}</small>
          </button>
        );
      })}
      {limit < tasks.length && (
        <button className="assistant-more" onClick={() => setLimit(limit + 20)}>
          显示更多
        </button>
      )}
    </>
  );
}

function Jobs({ dismiss }: { dismiss(): void }) {
  const jobs = useStore((s) => s.assistant?.automations);
  const projects = useStore((s) => s.projects);
  if (!jobs?.length) return <p>暂无定时任务，可在对话中让助理安排。</p>;
  return jobs.map((job) => {
    const [Icon, status] = jobState(job);
    const project = job.projectId
      ? (projects.find((p) => p.id === job.projectId)?.name ?? "已移除的项目")
      : "独立任务";
    return (
      <button
        className="assistant-row"
        key={job.automationId}
        onClick={() => {
          dismiss();
          openAssistantAutomation(job.automationId);
        }}
      >
        <Icon size={16} />
        <span>
          <span title={job.title}>{job.title}</span>
          <small>
            {project} · {scheduleText(job)}
          </small>
        </span>
        <small>{status}</small>
      </button>
    );
  });
}

export function AssistantMenu() {
  const [open, setOpen] = useState(false);
  const [scheduled, setScheduled] = useState(false);
  const [ended, setEnded] = useState(false);
  const tasks = useStore(
    useShallow((s) => [...s.sessions.values()].filter((t) => t.assistant?.kind === "task")),
  );
  const waiting = tasks.filter((t) => t.pendingQuestion).length;
  const running = tasks.filter((t) => t.running).length;
  const failures = useStore((s) => s.assistant?.automations.filter(hasAutomationFailureState).length ?? 0);
  const dismiss = () => setOpen(false);
  const visible = open
    ? tasks
        .filter(
          (task) =>
            task.assistant?.kind === "task" &&
            (!task.assistant.automationId || task.running || task.pendingQuestion),
        )
        .sort((a, b) => Number(!!b.pendingQuestion) - Number(!!a.pendingQuestion) || compareTasks(a, b))
    : [];
  const active = visible.filter((task) => !isClosed(task));
  const closed = visible.filter(isClosed);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setScheduled(!waiting && !running && failures > 0);
          setEnded(false);
        }
      }}
    >
      <Popover.Trigger className="assistant-trigger" aria-label="助理任务与定时任务">
        <BotMessageSquare size={16} />
        助理
        <ChevronDown size={14} />
        {waiting ? (
          <small>
            <MessageCircleQuestion size={14} />
            {waiting} 项等待回答
          </small>
        ) : running ? (
          <small>
            <Loader size={14} className="task-running-icon" />
            {running} 项运行中
          </small>
        ) : failures ? (
          <small>
            <CircleAlert size={14} />
            {failures} 项定时任务异常
          </small>
        ) : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="assistant-menu"
          aria-label="助理任务与定时任务"
          align="start"
          sideOffset={6}
          collisionPadding={10}
        >
          <div className="assistant-tabs">
            <button aria-pressed={!scheduled} onClick={() => setScheduled(false)}>
              任务
            </button>
            <button aria-pressed={scheduled} onClick={() => setScheduled(true)}>
              定时任务
            </button>
          </div>
          <div className="assistant-list" key={String(scheduled)}>
            {scheduled ? (
              <Jobs dismiss={dismiss} />
            ) : (
              <>
                {!active.length && (
                  <p>{closed.length ? "暂无活跃任务" : "暂无任务，可在对话中让助理创建。"}</p>
                )}
                <TaskRows tasks={active} dismiss={dismiss} />
                {closed.length > 0 && (
                  <button className="assistant-more" aria-expanded={ended} onClick={() => setEnded(!ended)}>
                    已结束的任务 · {closed.length}
                    {ended ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                )}
                {ended && <TaskRows tasks={closed} dismiss={dismiss} />}
              </>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function AssistantIndicator() {
  const root = useStore((s) => s.sessions.get(s.assistant?.rootId ?? ""));
  const work = useStore((s) => {
    let running = false;
    for (const t of s.sessions.values()) {
      if (t.assistant?.kind !== "task") continue;
      if (t.pendingQuestion) return "waiting";
      if (t.running) running = true;
    }
    return running ? "running" : "idle";
  });
  if (work === "waiting") return <MessageCircleQuestion size={14} aria-label="等待回答" />;
  if (root?.running) return <Loader size={14} className="task-running-icon" aria-label="助理运行中" />;
  if (root?.unreadAt) return <span role="img" className="task-unread-dot" aria-label="助理有未读消息" />;
  if (work === "running") return <Loader size={14} className="task-running-icon" aria-label="任务运行中" />;
  return null;
}

function ResultLink({ id, scheduled, title }: { id: string; scheduled: boolean; title: string }) {
  const task = useStore((s) => s.sessions.get(id));
  const job = useStore((s) =>
    scheduled ? s.assistant?.automations.find((t) => t.automationId === id) : undefined,
  );
  if (scheduled && !job)
    return (
      <span className="assistant-link">
        <CalendarClock size={14} />
        {title} · 已删除
      </span>
    );
  const state = job
    ? job.enabled && !hasAutomationFailureState(job)
      ? ([CalendarClock, scheduleText(job)] as const)
      : jobState(job)
    : task?.assistant?.kind === "task"
      ? taskStates[taskState(task)]
      : null;
  if (!state) return null;
  const [Icon, label] = state;
  return (
    <button
      className="assistant-link"
      onClick={() => (job ? openAssistantAutomation(id) : paneTask(openAssistantTask(id)))}
    >
      <Icon size={14} className={task?.running ? "task-running-icon" : undefined} />
      <span>{job?.title ?? task?.title ?? title}</span> · {task && isClosed(task) ? "已结束" : label}
      <ChevronRight size={14} />
    </button>
  );
}

export function assistantResult(name: string, output: string) {
  if (
    !["TaskCreate", "TaskSend", "TaskClose", "CronCreate", "CronUpdate", "CronPause", "CronResume"].includes(
      name,
    )
  )
    return null;
  try {
    const result = JSON.parse(output);
    const scheduled = name.startsWith("Cron");
    const title = scheduled ? result.automation?.title : result.title;
    if (typeof result.id === "string" && typeof title === "string")
      return <ResultLink id={result.id} title={title} scheduled={scheduled} />;
  } catch {
    /* Truncated results still have the standard tool viewer. */
  }
  return null;
}
