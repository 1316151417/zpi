// Adapted from ZCode project-sidebar (Apache-2.0), 3c5b2276.
import type { SessionRecord } from "../shared/bridge.ts";

export function taskRowActivity(record: SessionRecord, sideChatUnread = false) {
  const waiting = Boolean(record.pendingQuestion) || record.sideChatActivity === "waiting";
  const status = waiting ? "waiting" : (record.sideChatActivity ?? record.status ?? "idle");
  const mainRunning = record.running ?? record.status === "running";
  const sideChatHint =
    record.sideChatActivity === "waiting"
      ? "辅助对话等待你回复"
      : record.sideChatActivity === "running"
        ? "辅助对话正在运行"
        : undefined;
  const archiveHint = sideChatHint ?? (mainRunning || waiting ? "请先停止运行" : undefined);
  let indicator: "none" | "running" | "error" | "unread" = "none";
  if (!waiting && (mainRunning || record.sideChatActivity)) indicator = "running";
  else if (sideChatUnread) indicator = "unread";
  else if (record.status === "error") indicator = "error";
  else if (record.unreadAt !== undefined) indicator = "unread";
  return {
    status,
    waiting,
    indicator,
    sideChatHint,
    archiveHint:
      archiveHint ??
      (record.worktree && !record.parentSessionId ? "归档会清理工作树，包括 Git 忽略的文件" : undefined),
    archiveDisabled: Boolean(archiveHint || record.diagnostic),
  };
}

interface TaskTime {
  id: string;
  createdAt: number;
  updatedAt: number;
  running?: boolean;
  status?: string;
}
export function compareTasks(left: TaskTime, right: TaskTime): number {
  if (Boolean(left.running) !== Boolean(right.running)) return left.running ? -1 : 1;
  if (left.running) return right.createdAt - left.createdAt || right.id.localeCompare(left.id);
  return (
    right.updatedAt - left.updatedAt || right.createdAt - left.createdAt || right.id.localeCompare(left.id)
  );
}
export function formatTaskRelativeTime(timestamp: number, now = Date.now(), locale = "zh-CN"): string {
  const minutes = Math.floor((now - timestamp) / 60000);
  if (minutes < 1) return locale === "en-US" ? "now" : "刚刚";
  if (minutes < 60) return `${minutes}${locale === "en-US" ? "m" : "分"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}${locale === "en-US" ? "h" : "小时"}`;
  return `${Math.floor(hours / 24)}${locale === "en-US" ? "d" : "天"}`;
}
export function taskPage<T>(
  items: T[],
  limit: number,
  state?: { hasMore: boolean; total: number; loading: boolean },
) {
  const visible = items.slice(0, limit);
  const knownMore = Boolean(state?.hasMore) || (state?.total ?? items.length) > visible.length;
  return { items: visible, hasMore: state?.loading ? knownMore : items.length >= limit && knownMore };
}
export function retainProjectLimits(limits: Record<string, number>, visible: ReadonlySet<string>) {
  const entries = Object.entries(limits).filter(([key]) => visible.has(key));
  return entries.length === Object.keys(limits).length ? limits : Object.fromEntries(entries);
}
