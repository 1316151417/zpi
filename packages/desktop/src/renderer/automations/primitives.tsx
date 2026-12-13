// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import { Info } from "lucide-react";
import type { ReactNode } from "react";
import { SettingsSwitch } from "../SettingsSwitch.tsx";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./controls.tsx";
import { AutomationChevronDownIcon } from "./icons.tsx";
import { cn } from "./utils.ts";

export const AUTOMATION_FORM_FIELD_CLASSNAME = "flex flex-col gap-1.5";

export function AutomationSettingsHistoryTabs({
  history,
  onShowHistory,
}: {
  history: boolean;
  onShowHistory: (show: boolean) => void;
}) {
  return (
    <div role="tablist" className="flex h-8 rounded-full bg-surface p-0.5">
      {[false, true].map((show) => (
        <button
          key={String(show)}
          type="button"
          role="tab"
          aria-selected={history === show}
          className={cn(
            "h-7 rounded-full border border-transparent px-2.5 text-ui-base font-medium",
            history === show
              ? "bg-background text-foreground"
              : "text-foreground-subtle hover:text-foreground",
          )}
          onClick={() => onShowHistory(show)}
        >
          {show ? "历史" : "设置"}
        </button>
      ))}
    </div>
  );
}

export function AutomationHistoryEmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-[226px] items-center justify-center rounded-xl border border-dashed border-card-border bg-background px-4 text-center text-ui-base text-foreground-subtle">
      {children}
    </div>
  );
}

export function AutomationKeepAwakeNotice({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div
      data-automations-keep-awake
      className="flex min-h-11 w-full items-center gap-3 overflow-hidden rounded-[10px] bg-surface px-3 py-3 text-foreground-subtle"
    >
      <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
        <Info size={16} strokeWidth={2} className="size-4" />
      </span>
      <p className="min-w-0 flex-1 text-ui-base leading-5">ZPI 运行会话时保持电脑唤醒。</p>
      <SettingsSwitch
        checked={checked}
        aria-label="ZPI 运行会话时保持电脑唤醒。"
        role="switch"
        data-testid="automation-switch-toggle"
        onCheckedChange={onChange}
      />
    </div>
  );
}

export function AutomationCreateDropdown({
  onViaChat,
  onManually,
}: {
  onViaChat: () => void;
  onManually: () => void;
}) {
  return (
    <DropdownMenu>
      <div className="inline-flex h-7 items-center overflow-hidden rounded-lg">
        <Button
          type="button"
          variant="default"
          size="default"
          className="rounded-none border-0"
          data-testid="automation-create-manually"
          onClick={onManually}
        >
          创建定时任务
        </Button>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="default"
            size="icon-md"
            data-testid="automation-create-menu"
            aria-label="新建"
            className="!w-6 rounded-none border-0"
          >
            <AutomationChevronDownIcon size={14} />
          </Button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="end" sideOffset={4} className="w-auto min-w-0">
        <DropdownMenuItem className="pr-6" onSelect={onViaChat}>
          去会话中创建
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
