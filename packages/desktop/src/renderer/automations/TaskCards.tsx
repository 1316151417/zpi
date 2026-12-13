// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import {
  CircleCheck,
  CirclePlay,
  CircleStop,
  Clock,
  Ellipsis,
  Pencil,
  Play,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import type { Automation } from "../../shared/automations.ts";
import { AutomationScheduleBadge } from "./AutomationScheduleBadge.tsx";
import {
  describeAutomationCardSchedule,
  formatAutomationCardNextRun,
  hasAutomationFailureState,
  resolveAutomationStatusKind,
  statusMeta,
} from "./automationFormat.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Spinner,
} from "./controls.tsx";
import { AutomationTrashIcon } from "./icons.tsx";
import { cn } from "./utils.ts";

interface AutomationActionsMenuProps {
  automation: Automation;
  busy: boolean;
  onRunNow?: (automation: Automation) => void;
  onEdit?: (automation: Automation) => void;
  onToggle: (automation: Automation, enabled: boolean) => void;
  onRestart?: (automation: Automation) => void;
  onDelete: (automation: Automation) => void;
}

export function AutomationActionsMenu({
  automation,
  busy,
  onRunNow,
  onEdit,
  onToggle,
  onRestart,
  onDelete,
}: AutomationActionsMenuProps) {
  const canToggle = automation.lifecycleStatus === "active" || automation.lifecycleStatus === "paused";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={
            onEdit
              ? "flex size-6 items-center justify-center rounded-md opacity-100 transition-colors hover:bg-hover md:opacity-0 md:group-hover:opacity-100 data-[state=open]:bg-hover data-[state=open]:opacity-100"
              : "inline-flex size-8 items-center justify-center rounded-lg bg-white/[0.06] text-foreground-subtle hover:bg-hover"
          }
          data-testid={onEdit ? "automation-card-menu" : undefined}
          aria-label="更多操作"
          disabled={busy}
        >
          <Ellipsis size={16} strokeWidth={2} className="size-4 text-foreground-subtle" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className={onEdit ? "w-[190px]" : "min-w-[180px]"}>
        {onRunNow && (
          <DropdownMenuItem className="gap-1" disabled={busy} onSelect={() => void onRunNow(automation)}>
            <span className="flex size-5 items-center justify-center">
              <Play size={16} strokeWidth={2} className="size-4" aria-hidden="true" />
            </span>
            立即运行
          </DropdownMenuItem>
        )}
        {onRestart && automation.lifecycleStatus === "failed" ? (
          <DropdownMenuItem className="gap-1" disabled={busy} onSelect={() => void onRestart(automation)}>
            <span className="flex size-5 items-center justify-center">
              <RotateCcw className="size-4" strokeWidth={1.33} aria-hidden="true" />
            </span>
            重新启动
          </DropdownMenuItem>
        ) : null}

        {canToggle ? (
          <DropdownMenuItem
            data-testid="automation-action-toggle"
            className="gap-1"
            disabled={busy}
            onSelect={() => void onToggle(automation, !automation.enabled)}
          >
            <span className="flex size-5 items-center justify-center">
              {automation.enabled ? (
                <CircleStop size={16} strokeWidth={2} />
              ) : (
                <CirclePlay size={16} strokeWidth={2} />
              )}
            </span>
            {automation.enabled ? "暂停" : "继续"}
          </DropdownMenuItem>
        ) : null}
        {onEdit && (
          <DropdownMenuItem className="gap-1" disabled={busy} onSelect={() => void onEdit(automation)}>
            <span className="flex size-5 items-center justify-center">
              <Pencil size={16} strokeWidth={2} className="size-4" aria-hidden="true" />
            </span>
            编辑定时任务
          </DropdownMenuItem>
        )}
        {(canToggle || onEdit) && <DropdownMenuSeparator />}
        <DropdownMenuItem
          data-testid="automation-action-delete"
          variant="destructive"
          className="gap-1 !text-destructive data-[highlighted]:!bg-menu-hover data-[highlighted]:!text-destructive focus:!text-destructive [&_svg]:!text-destructive"
          disabled={busy}
          onSelect={() => void onDelete(automation)}
        >
          <AutomationTrashIcon />
          删除
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TaskCards({
  visibleAutomations,
  operationId,
  ...actions
}: Required<Omit<AutomationActionsMenuProps, "automation" | "busy">> & {
  visibleAutomations: Automation[];
  operationId?: string;
}) {
  const now = Date.now();
  return (
    <div
      data-testid="automations-list"
      className={cn(
        "grid grid-cols-1 auto-rows-[132px] gap-x-4 gap-y-4 lg:grid-cols-2",
        visibleAutomations.length > 8 && "max-h-[1198px] overflow-y-auto overscroll-contain lg:max-h-[606px]",
      )}
    >
      {visibleAutomations.map((automation) => {
        const status = resolveAutomationStatusKind(automation);
        const hasFailure = hasAutomationFailureState(automation);
        const StatusIcon = status === "paused" ? CircleStop : CircleCheck;
        const scheduleText = describeAutomationCardSchedule(automation);
        const formattedNextRun = formatAutomationCardNextRun(automation.nextRunAt, now);
        const scheduleCardText =
          status === "active" && !hasFailure && formattedNextRun
            ? `${scheduleText} · 下次运行 ${formattedNextRun}`
            : scheduleText;
        const runCountText = `已运行 ${automation.runCount} 次`;
        const busy = operationId === automation.automationId;
        return (
          <div
            key={automation.automationId}
            data-testid="automation-card"
            className={cn(
              "group relative flex h-full min-h-0 cursor-pointer gap-3 overflow-hidden rounded-xl border border-card-border bg-background p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
              status === "completed" ? "opacity-60" : "hover:bg-hover",
            )}
          >
            <div className="flex h-full min-w-0 flex-1 flex-col gap-3">
              <button
                type="button"
                className="block truncate pr-12 text-left text-ui-base font-medium leading-5 text-foreground after:absolute after:inset-0 after:rounded-xl"
                onClick={() => actions.onEdit(automation)}
              >
                {automation.title}
              </button>
              <p className="text-wrap-phrase line-clamp-2 h-10 text-ui-base font-normal leading-5 text-foreground-subtle">
                {automation.prompt}
              </p>
              <div className="mt-auto flex h-6 min-w-0 items-center gap-2 text-ui-base leading-5">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {hasFailure ? (
                    <>
                      <span className="inline-flex shrink-0 items-center py-0.5 pl-1 pr-2 font-normal text-destructive">
                        <span className="flex size-5 shrink-0 items-center justify-center">
                          <TriangleAlert className="size-4" strokeWidth={1.33} aria-hidden="true" />
                        </span>
                        <span className="pl-1">已失败</span>
                      </span>

                      <span className="inline-flex min-w-0 items-center rounded-md bg-success/10 py-0.5 pl-1 pr-2 font-normal text-success opacity-40">
                        <span className="flex size-5 shrink-0 items-center justify-center">
                          <Clock size={16} strokeWidth={2} className="size-4" aria-hidden="true" />
                        </span>
                        <span className="truncate pl-1">{scheduleCardText}</span>
                      </span>
                    </>
                  ) : (
                    <>
                      {status !== "active" && (
                        <span className="inline-flex shrink-0 items-center gap-1 font-normal text-foreground-subtle">
                          <span className="flex size-5 shrink-0 items-center justify-center">
                            <StatusIcon className="size-4 shrink-0" strokeWidth={1.33} aria-hidden="true" />
                          </span>
                          {statusMeta[status][1]}
                        </span>
                      )}
                      <AutomationScheduleBadge
                        onEdit={() => actions.onEdit(automation)}
                        dimmed={status !== "active"}
                        text={scheduleCardText}
                      />
                    </>
                  )}
                </div>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-surface px-1.5 py-0.5 text-ui-base font-normal text-foreground-subtle",
                    (hasFailure || status === "paused") && "opacity-40",
                  )}
                >
                  {runCountText}
                </span>
              </div>
            </div>

            <div className="absolute right-3 top-3 flex items-center gap-1">
              {busy ? <Spinner className="size-3.5" /> : null}
              <AutomationActionsMenu automation={automation} busy={busy} {...actions} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
