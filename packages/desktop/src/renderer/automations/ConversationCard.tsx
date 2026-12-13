// Adapted from ZCode's CronCreateAutomationCard (Apache-2.0).
import { Clock } from "lucide-react";
import { describeAutomationCardSchedule } from "./automationFormat.ts";
import { Button } from "./controls.tsx";

export function conversationCard(output: string, open: (id: string) => void) {
  // Older, partial or truncated results should still render through the normal tool viewer.
  try {
    const task = JSON.parse(output)?.automation;
    if (
      typeof task?.automationId !== "string" ||
      typeof task.title !== "string" ||
      typeof task.cronExpr !== "string"
    )
      return null;
    const schedule = describeAutomationCardSchedule(task);
    return (
      <div
        data-testid="cron-create-card"
        className="automation-ui my-1 w-full rounded-xl border border-border/70 bg-card/70 px-3 py-3 shadow-sm backdrop-blur-sm"
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
            <Clock className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-ui-base font-medium text-foreground">{task.title}</div>
            <div className="mt-0.5 truncate text-ui-base text-foreground-subtle">{schedule}</div>
          </div>
          <Button
            variant="outline"
            data-testid="cron-create-open"
            className="h-auto rounded-lg border-border/70 bg-transparent px-3 py-1.5 text-ui-base text-foreground hover:bg-hover hover:text-foreground"
            onClick={() => open(task.automationId)}
          >
            去到定时任务
          </Button>
        </div>
      </div>
    );
  } catch {
    return null;
  }
}
