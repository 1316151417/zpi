// Local desktop adaptation of ZCode automation-types (Apache-2.0).
import type { CombinedSelection } from "./bridge.ts";

export const automationLimit = 20;
export const limitMessage = `最多可保留 ${automationLimit} 个定时任务（包含已暂停、已完成和失败任务），请先删除一个任务后再创建。`;
export function isOneShotAutomation(task: Pick<Automation, "recurring" | "maxRuns">) {
  return task.recurring === false && (task.maxRuns ?? 1) <= 1;
}
export interface ScheduleRule {
  unit: "minute" | "hourly" | "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  hour: number;
  minute: number;
  anchorAt: number;
  weekdays?: number[];
  monthDays?: number[];
  months?: number[];
  monthlyMode?: "date" | "weekday";
}
export interface AutomationInput {
  title: string;
  prompt: string;
  cronExpr: string;
  scheduleRule?: ScheduleRule;
  endAt?: number;
  modelSelection: CombinedSelection;
  projectId: string | null;
}
export interface Automation extends AutomationInput {
  automationId: string;
  workspacePath: string;
  targetTaskId?: string;
  scheduleEditedByUser?: boolean;
  recurring: boolean;
  maxRuns?: number;
  runCount: number;
  scheduledRunCount: number;
  enabled: boolean;
  lifecycleStatus: "active" | "paused" | "failed" | "completed";
  nextRunAt?: number;
  lastRunAt?: number;
  dispatchStatus: "idle" | "claimed" | "dispatched" | "failed_to_dispatch";
  dispatchAttempts: number;
  retryAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}
export interface AutomationRun {
  runId: string;
  automationId: string;
  trigger: "manual" | "schedule";
  scheduledAt: number;
  dispatchStatus: "claimed" | "dispatched" | "failed_to_dispatch" | "skipped";
  outcome?: "running" | "succeeded" | "failed" | "stopped";
  sessionId?: string;
  error?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}
export type AutomationRequest = { history?: string; page?: number } & (
  | { action: "list" }
  | { action: "latestManual"; id: string }
  | { action: "save"; id?: string; input: AutomationInput; replaceSchedule?: boolean; run?: boolean }
  | { action: "pause" | "resume" | "restart" | "delete" | "run"; id: string }
  | { action: "deleteRun"; id: string; runId: string }
);
export interface AutomationSnapshot {
  tasks: Automation[];
  runs: AutomationRun[];
  pages: number;
}
export type AssistantAutomationRequest =
  | { action: "list"; history: string; page?: number }
  | { action: "pause" | "resume" | "restart" | "run"; id: string };
