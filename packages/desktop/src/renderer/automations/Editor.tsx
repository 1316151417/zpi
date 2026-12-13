// Adapted from ZCode AutomationEditView (Apache-2.0).

import { Play } from "lucide-react";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Automation, AutomationInput, AutomationMode } from "../../shared/automations.ts";
import type { CombinedSelection } from "../../shared/bridge.ts";
import { selectableModels } from "../../shared/selectable-models.ts";
import { useStore } from "../store.ts";
import {
  buildCronExpr,
  canVisualizeCronInAutomationEditor,
  initialBuilder,
  resolveAutomationStatusKind,
  statusMeta,
} from "./automationFormat.ts";
import { Button, Input } from "./controls.tsx";
import { AUTOMATION_FORM_FIELD_CLASSNAME, AutomationSettingsHistoryTabs } from "./primitives.tsx";
import { type Plan, ScheduleField } from "./ScheduleField.tsx";
import { AutomationActionsMenu } from "./TaskCards.tsx";
import { choose, selectedModel, Toolbar } from "./Toolbar.tsx";
import { cn } from "./utils.ts";

function schedule(
  plan: Plan,
  editing?: Automation,
): Pick<AutomationInput, "cronExpr" | "scheduleRule" | "endAt"> {
  const { builder, endAt } = plan;
  return {
    cronExpr: buildCronExpr(builder),
    endAt,
    scheduleRule:
      builder.frequency === "custom"
        ? {
            unit: builder.customUnit,
            interval: builder.customInterval,
            hour: builder.hour,
            minute: builder.minute,
            anchorAt: editing?.scheduleRule?.anchorAt ?? 0,
            weekdays: builder.customWeekdays,
            monthDays: builder.customMonthDays,
            months: builder.customUnit === "yearly" ? [builder.customMonth] : undefined,
            monthlyMode: builder.customMonthlyMode,
          }
        : undefined,
  };
}

export function Editor({
  editing,
  defaultProject,
  history,
  onShowHistory,
  saving,
  onSave,
  onDirty,
  onToggle,
  onDelete,
  onSettings,
}: {
  editing?: Automation;
  defaultProject?: string | null;
  history?: ReactNode;
  onShowHistory: (show: boolean) => void;
  saving: boolean;
  onSave: (input: AutomationInput, replace: boolean, run: boolean) => Promise<boolean>;
  onDirty: (dirty: boolean) => void;
  onToggle: (task: Automation, enabled: boolean) => void;
  onDelete: (task: Automation) => void;
  onSettings: () => void;
}) {
  const settings = useStore((s) => s.settings);
  const allProjects = useStore((s) => s.projects);
  const projects = useMemo(() => allProjects.filter((p) => !p.hidden), [allProjects]);
  const providers = settings?.providers;
  const models = useMemo(() => selectableModels(providers ?? []), [providers]);
  const [initial] = useState(() => initialBuilder(editing));
  const [title, setTitle] = useState(editing?.title ?? "未命名定时任务");
  const [prompt, setPrompt] = useState(editing?.prompt ?? "");
  const [plan, setPlan] = useState<Plan>(() => ({
    builder: initial,
    removed: !editing,
    endAt: editing?.endAt,
    replaced: false,
  }));
  const [mode, setMode] = useState<AutomationMode>(editing && editing.mode !== "yolo" ? "plan" : "yolo");
  const [projectId, setProjectId] = useState(
    editing
      ? editing.projectId
      : (projects.find((p) => p.id === defaultProject)?.id ?? projects[0]?.id ?? null),
  );
  const [selection, setSelection] = useState<CombinedSelection | undefined>(
    () => editing?.modelSelection ?? settings?.lastSelection ?? (models[0] ? choose(models[0]) : undefined),
  );
  const [attempted, setAttempted] = useState(false);
  const originalSchedule = editing?.targetTaskId && !editing.scheduleEditedByUser ? editing : undefined;
  const sessionCron = originalSchedule?.cronExpr;
  const readOnly = useMemo(
    () => !!sessionCron && !canVisualizeCronInAutomationEditor(sessionCron),
    [sessionCron],
  );
  const missingTitle = !title.trim();
  const missingPrompt = !prompt.trim();
  const missingSchedule = plan.removed;
  const invalid = missingTitle || missingPrompt || missingSchedule;
  const validModel = selection && selectedModel(models, selection)?.presets.includes(selection.reasoning);
  const ready = validModel && (editing || projects.some((p) => p.id === projectId));
  const status = editing ? statusMeta[resolveAutomationStatusKind(editing)] : null;
  const config = useMemo(
    () => JSON.stringify([mode, projectId, selection, plan]),
    [mode, projectId, selection, plan],
  );
  const baseline = useRef({ title, prompt, config });
  useLayoutEffect(() => {
    const saved = baseline.current;
    onDirty(
      title.trim() !== saved.title.trim() || prompt.trim() !== saved.prompt.trim() || config !== saved.config,
    );
  }, [title, prompt, config, onDirty]);
  async function submit(run: boolean) {
    setAttempted(true);
    if (invalid || !selection || !ready || saving) return;
    // Preserve conversation schedules that cannot round-trip through the visual editor.
    const replace =
      !!originalSchedule &&
      (plan.replaced ||
        plan.endAt !== originalSchedule.endAt ||
        JSON.stringify(initial) !== JSON.stringify(plan.builder));
    const timing =
      originalSchedule && !replace
        ? {
            cronExpr: originalSchedule.cronExpr,
            scheduleRule: originalSchedule.scheduleRule,
            endAt: originalSchedule.endAt,
          }
        : schedule(plan, editing);
    if (
      await onSave({ title, prompt, projectId, mode, modelSelection: selection, ...timing }, replace, run)
    ) {
      baseline.current = { title, prompt, config };
      onDirty(false);
    }
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="space-y-1.5">
        <h1 data-testid="automation-edit-title" className="text-ui-xl font-semibold text-foreground">
          {editing ? "编辑定时任务" : "新建定时任务"}
        </h1>
        <p data-testid="automation-edit-subtitle" className="text-ui-base text-foreground-subtle">
          {editing ? "调整此任务的执行时间、指令和运行方式。" : "配置任务的执行时间、指令和运行方式。"}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <AutomationSettingsHistoryTabs history={!!history} onShowHistory={onShowHistory} />
        <div className="flex items-center gap-1.5">
          {!history && (
            <Button
              type="submit"
              size="lg"
              form="automation-edit-form"
              data-testid="automation-form-submit"
              className={editing ? "h-8 bg-white px-3 text-black hover:bg-white/90" : ""}
              disabled={!ready || saving || (!editing && invalid)}
            >
              {saving ? "保存中…" : editing ? "保存" : "创建定时任务"}
            </Button>
          )}
          {editing && (
            <>
              {!history && (
                <Button
                  variant="ghost"
                  className="h-8 bg-white/[0.06] px-3"
                  data-testid="automation-run-now"
                  disabled={!ready || saving}
                  onClick={() => void submit(true)}
                >
                  <Play size={16} strokeWidth={2} />
                  立即运行
                </Button>
              )}
              <AutomationActionsMenu
                automation={editing}
                busy={saving}
                onToggle={onToggle}
                onDelete={onDelete}
              />
            </>
          )}
        </div>
      </div>
      {history ?? (
        <form
          id="automation-edit-form"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          {status && (
            <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
              <div className="text-ui-base leading-5 text-foreground-subtle">状态</div>
              <div className="flex min-h-8 items-center">
                <span className="inline-flex h-8 items-center gap-1 rounded-lg bg-card pl-2 pr-4">
                  <span className="flex size-5 items-center justify-center">
                    <span className={cn("size-1.5 rounded-full", status[0])} />
                  </span>
                  {status[1]}
                </span>
              </div>
            </div>
          )}
          <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
            <label className="text-ui-base leading-5 text-foreground-subtle" htmlFor="automation-title">
              任务标题
            </label>
            <Input
              id="automation-title"
              maxLength={200}
              placeholder="未命名定时任务"
              data-testid="automation-form-title"
              aria-invalid={attempted && missingTitle}
              className={cn(
                "h-9 rounded-xl px-3 leading-5",
                !editing && title === "未命名定时任务" && "text-foreground-subtlest focus:text-foreground",
              )}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <ScheduleField
            plan={plan}
            invalid={attempted && missingSchedule}
            readOnly={readOnly && !plan.replaced}
            onChange={setPlan}
          />
          <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
            <label className="text-ui-base leading-5 text-foreground-subtle" htmlFor="automation-prompt">
              指令
            </label>
            <div className="flex min-h-39 flex-col overflow-hidden rounded-xl border-0 bg-surface @container/composer">
              <textarea
                className="field-sizing-content min-h-29 max-h-39 shrink-0 resize-none overflow-y-auto rounded-xl border border-input-border bg-input p-3 text-foreground outline-none transition-colors placeholder:text-ui-base placeholder:text-foreground-subtlest hover:border-input-border-hover focus:border-input-border-focused focus:bg-input-focused focus:outline-none aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 text-ui-base leading-5"
                id="automation-prompt"
                data-testid="automation-form-prompt"
                value={prompt}
                aria-invalid={attempted && missingPrompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="例如：Review 最近 24 小时的提交，总结可能引入的 bug 和修复建议"
              />
              <Toolbar
                projects={projects}
                projectId={projectId}
                lockedPath={editing?.workspacePath}
                models={models}
                selection={selection}
                mode={mode}
                onProject={setProjectId}
                onMode={setMode}
                onSelection={setSelection}
                onSettings={onSettings}
              />
            </div>
            {!validModel && (
              <p className="text-ui-sm text-foreground-subtle">
                {models.length ? "原来的模型选择已失效，请重新选择模型。" : "请先在设置中添加模型。"}
              </p>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
