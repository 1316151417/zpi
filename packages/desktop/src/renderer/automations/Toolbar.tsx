import { Brain, Check, ChevronDown, FolderOpen, NotepadText, ShieldAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { AutomationMode } from "../../shared/automations.ts";
import type { CombinedSelection, ProjectRecord } from "../../shared/bridge.ts";
import { defaultPreset, modelDisplayName, modelReasoningLabel } from "../../shared/config.ts";
import type { selectableModels } from "../../shared/selectable-models.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./controls.tsx";
import { cn } from "./utils.ts";

export type Models = ReturnType<typeof selectableModels>;
export function choose({ provider, model }: Models[number]): CombinedSelection {
  return { provider: provider.id, modelId: model.id, reasoning: defaultPreset(model) };
}
export function selectedModel(models: Models, selection?: CombinedSelection) {
  return models.find(
    (entry) => entry.provider.id === selection?.provider && entry.model.id === selection.modelId,
  );
}
const modes = [
  { id: "yolo", title: "完全访问", description: "与普通会话使用相同的工具权限。", icon: ShieldAlert },
  { id: "plan", title: "计划模式", description: "仅检查和汇报，不改文件。", icon: NotepadText },
] as const;
function Picker({
  label,
  value,
  disabled,
  children,
  align = "start",
}: {
  label: string;
  value: ReactNode;
  disabled?: boolean;
  children?: ReactNode;
  align?: "start" | "end";
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-testid={label === "项目" ? "automation-project-select" : undefined}
          title={label}
          disabled={disabled}
          className={cn(
            "h-7 rounded-full text-ui-base font-normal leading-5 text-foreground-subtle hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground",
            "inline-flex min-w-0 items-center gap-1 px-2",
          )}
        >
          {value}
          {!disabled && <ChevronDown size={12} />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} side="top" sideOffset={6} className="max-w-[min(24rem,90vw)]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
export function Toolbar({
  projects,
  projectId,
  lockedPath,
  models,
  selection,
  mode,
  onProject,
  onMode,
  onSelection,
  onSettings,
}: {
  projects: ProjectRecord[];
  projectId: string | null;
  lockedPath?: string;
  models: Models;
  selection?: CombinedSelection;
  mode: AutomationMode;
  onProject: (id: string) => void;
  onMode: (mode: AutomationMode) => void;
  onSelection: (selection: CombinedSelection) => void;
  onSettings: () => void;
}) {
  const project = projects.find((p) => p.id === projectId);
  const active = selectedModel(models, selection);
  const current = modes.find((m) => m.id === mode) ?? modes[0];
  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-0 p-1.5 sm:h-10 sm:flex-nowrap">
      <div className="flex min-w-0 flex-wrap items-center text-foreground-subtle">
        <Picker
          label="项目"
          disabled={!!lockedPath || !projects.length}
          value={
            <>
              <FolderOpen size={16} />
              <span className="max-w-40 truncate">
                {project?.name ??
                  (lockedPath && !projectId ? "在项目外工作" : lockedPath?.split("/").pop()) ??
                  "请先打开一个本地项目"}
              </span>
            </>
          }
        >
          {projects.map((p) => (
            <DropdownMenuItem key={p.id} title={p.path} onSelect={() => onProject(p.id)}>
              <FolderOpen size={16} />
              <span className="truncate">{p.name}</span>
              {p.id === projectId && <Check className="ml-auto" size={14} />}
            </DropdownMenuItem>
          ))}
        </Picker>
        <Picker
          label="切换模式"
          value={
            <span
              className={cn(
                "inline-flex items-center gap-1 whitespace-nowrap",
                mode === "yolo" && "text-warning",
              )}
            >
              <current.icon size={16} />
              {current.title}
            </span>
          }
        >
          {modes.map((m) => (
            <DropdownMenuItem key={m.id} className="w-52" onSelect={() => onMode(m.id)}>
              <m.icon size={16} />
              <div>
                {m.title}
                <div className="text-ui-sm text-foreground-subtle">{m.description}</div>
              </div>
              {m.id === mode && <Check className="ml-auto" size={14} />}
            </DropdownMenuItem>
          ))}
        </Picker>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end text-foreground-subtle">
        <Picker
          label="选择模型"
          align="end"
          value={
            <span className="max-w-64 truncate">
              {active
                ? modelDisplayName(active.model, active.provider.preset)
                : (selection?.modelId ?? "选择模型")}
            </span>
          }
        >
          {models.map((entry, i) => (
            <div key={JSON.stringify([entry.provider.id, entry.model.id])}>
              {models[i - 1]?.provider.id !== entry.provider.id && (
                <div className="px-2 py-1 text-ui-sm text-foreground-subtlest">{entry.provider.name}</div>
              )}
              <DropdownMenuItem
                onSelect={() => {
                  if (active !== entry) onSelection(choose(entry));
                }}
              >
                <span className="truncate">{modelDisplayName(entry.model, entry.provider.preset)}</span>
                {active === entry && <Check size={14} className="ml-auto" />}
              </DropdownMenuItem>
            </div>
          ))}
          {!!models.length && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={onSettings}>管理模型</DropdownMenuItem>
        </Picker>
        {active && selection && active.presets.length > 1 && (
          <Picker
            label="思考程度"
            align="end"
            value={
              <>
                <Brain size={16} />
                <span className="hidden @xl/composer:inline-flex">
                  {modelReasoningLabel(active.model, selection.reasoning)}
                </span>
              </>
            }
          >
            {active.presets.map((reasoning) => (
              <DropdownMenuItem key={reasoning} onSelect={() => onSelection({ ...selection, reasoning })}>
                {modelReasoningLabel(active.model, reasoning)}
                {selection.reasoning === reasoning && <Check className="ml-auto" size={14} />}
              </DropdownMenuItem>
            ))}
          </Picker>
        )}
      </div>
    </div>
  );
}
