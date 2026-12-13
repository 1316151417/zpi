// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import { ArrowLeft, ArrowRight, Ellipsis, ExternalLink } from "lucide-react";
import type { AutomationRun } from "../../shared/automations.ts";
import { formatDateTime, formatDuration } from "./automationFormat.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./controls.tsx";
import { AutomationTrashIcon } from "./icons.tsx";
import { AutomationHistoryEmptyState } from "./primitives.tsx";
import { cn } from "./utils.ts";

function buildRunsPageItems(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  const pages = new Set<number>([1, 2, 3, total - 2, total - 1, total, current - 1, current, current + 1]);
  const sorted = [...pages].filter((page) => page >= 1 && page <= total).sort((a, b) => a - b);
  const items: Array<number | "ellipsis"> = [];
  let previous = 0;
  for (const page of sorted) {
    if (previous && page - previous > 1) {
      items.push("ellipsis");
    }
    items.push(page);
    previous = page;
  }
  return items;
}

const runStatuses = {
  running: ["进行中", "bg-primary", "text-primary"],
  succeeded: ["成功", "bg-success", "text-success"],
  failed: ["失败", "bg-destructive", "text-destructive"],
  stopped: ["已停止", "bg-foreground-subtlest", "text-foreground-subtle"],
  skipped: ["已跳过", "bg-warning", "text-warning"],
};
function resolveRunStatus(run: AutomationRun) {
  if (run.dispatchStatus === "skipped") return "skipped";
  if (run.dispatchStatus === "failed_to_dispatch") return "failed";
  return run.outcome ?? "running";
}

export function RunHistory({
  runs,
  runsPage,
  runsTotalPages,
  setRunsPage,
  onOpenSession,
  onDeleteRun,
}: {
  runs: AutomationRun[];
  runsPage: number;
  runsTotalPages: number;
  setRunsPage: (page: number) => void;
  onOpenSession: (id: string) => void;
  onDeleteRun: (id: string) => void;
}) {
  const runsCurrentPage = Math.min(runsPage, runsTotalPages);
  const runsPageItems = buildRunsPageItems(runsCurrentPage, runsTotalPages);
  return (
    <div>
      {runs.length === 0 ? (
        <AutomationHistoryEmptyState>还没有运行记录。</AutomationHistoryEmptyState>
      ) : (
        <div className="overflow-x-auto rounded-[8px]">
          <table className="w-full text-left text-ui-base font-normal leading-normal tracking-[-0.08px]">
            <thead className="bg-surface text-foreground-subtle">
              <tr className="h-[30px] border-b border-border">
                <th className="px-4 font-normal">触发时间</th>
                <th className="px-4 font-normal">来源</th>
                <th className="px-4 font-normal">状态</th>
                <th className="px-4 font-normal">时长</th>
                <th className="px-4 font-normal" />
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const status = resolveRunStatus(run);
                const [statusLabel, dot, color] = runStatuses[status];
                const statusBadge = (
                  <span className="flex items-center text-ui-base leading-5 tracking-[-0.18px]">
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      <span className={cn("inline-block size-1.5 rounded-full", dot)} />
                    </span>
                    <span className={color}>{statusLabel}</span>
                  </span>
                );
                const canOpenSession = Boolean(run.sessionId);
                const deletable = status !== "running";
                const hasActions = canOpenSession || deletable;
                return (
                  <tr
                    key={run.runId}
                    className="h-[46px] border-b border-border transition-colors last:border-b-0 hover:bg-surface-hover"
                  >
                    <td className="whitespace-nowrap px-4 text-foreground-subtle">
                      {formatDateTime(run.scheduledAt ?? run.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 text-foreground-subtle">
                      {run.trigger === "manual" ? "手动" : "定时"}
                    </td>
                    <td className="px-4">
                      {status === "failed" ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>{statusBadge}</TooltipTrigger>
                            <TooltipContent
                              side="top"
                              align="start"
                              sideOffset={6}
                              className="max-w-96 whitespace-normal break-words"
                            >
                              {run.error?.trim() || "暂无错误详情"}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        statusBadge
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 text-foreground-subtle">
                      {formatDuration(run.createdAt, run.updatedAt)}
                    </td>
                    <td className="px-4">
                      <div className="flex items-center justify-end">
                        {hasActions ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label="更多操作"
                                className="flex size-6 items-center justify-center rounded-[6px] text-foreground-subtle transition-colors hover:bg-white/10 hover:text-foreground data-[state=open]:bg-white/10 data-[state=open]:text-foreground"
                              >
                                <Ellipsis size={16} strokeWidth={2} className="size-4" aria-hidden="true" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" sideOffset={4} className="min-w-[160px]">
                              {canOpenSession ? (
                                <DropdownMenuItem
                                  onSelect={() => run.sessionId && onOpenSession(run.sessionId)}
                                >
                                  <ExternalLink
                                    size={16}
                                    strokeWidth={2}
                                    className="size-3.5"
                                    aria-hidden="true"
                                  />
                                  跳到会话
                                </DropdownMenuItem>
                              ) : null}
                              {deletable ? (
                                <>
                                  {canOpenSession ? <DropdownMenuSeparator /> : null}
                                  <DropdownMenuItem
                                    variant="destructive"
                                    onSelect={() => onDeleteRun(run.runId)}
                                  >
                                    <AutomationTrashIcon />
                                    删除记录
                                  </DropdownMenuItem>
                                </>
                              ) : null}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {runs.length > 0 && runsTotalPages > 1 ? (
        <nav className="mt-4 flex items-center justify-between text-ui-base">
          <button
            type="button"
            disabled={runsCurrentPage <= 1}
            onClick={() => setRunsPage(Math.max(1, runsCurrentPage - 1))}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-foreground-subtle transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            上一页
          </button>
          <div className="flex items-center gap-1">
            {runsPageItems.map((item, index) =>
              item === "ellipsis" ? (
                <span
                  key={`ellipsis-${index}`}
                  className="flex size-7 items-center justify-center text-foreground-subtlest"
                  aria-hidden="true"
                >
                  …
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  aria-current={item === runsCurrentPage ? "page" : undefined}
                  onClick={() => setRunsPage(item)}
                  className={cn(
                    "inline-flex size-7 items-center justify-center rounded-[6px] transition-colors",
                    item === runsCurrentPage
                      ? "bg-surface text-foreground"
                      : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {item}
                </button>
              ),
            )}
          </div>
          <button
            type="button"
            disabled={runsCurrentPage >= runsTotalPages}
            onClick={() => setRunsPage(Math.min(runsTotalPages, runsCurrentPage + 1))}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-foreground-subtle transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            下一页
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </button>
        </nav>
      ) : null}
    </div>
  );
}
