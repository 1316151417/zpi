import { ComposerCommandsContext } from "@zpi-dev/ui";
import { Check, ChevronDown, FolderOpen, MessageCircle } from "lucide-react";
import { useRef, useState } from "react";
import type { CombinedSelection, ProjectRecord } from "../../shared/bridge.ts";
import { composerShortcutCommand } from "../composer-shortcuts.ts";
import { ModelToolbar } from "../SessionToolbar.tsx";
import { hasRestorableFocus } from "../shortcut-context.ts";
import { useStore } from "../store.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./controls.tsx";

export function AutomationComposer({
  prompt,
  invalid,
  onPrompt,
  projects,
  projectId,
  lockedPath,
  selection,
  selectionValid,
  onProject,
  onSelection,
  onSettings,
}: {
  prompt: string;
  invalid: boolean;
  onPrompt: (prompt: string) => void;
  projects: ProjectRecord[];
  projectId: string | null;
  lockedPath?: string;
  selection?: CombinedSelection;
  selectionValid: boolean;
  onProject: (id: string | null) => void;
  onSelection: (selection: CombinedSelection) => void;
  onSettings: () => void;
}) {
  const project = projects.find((p) => p.id === projectId);
  const locked = !!lockedPath;
  const outsideProject = projectId === null;
  const outsideLabel = "不在项目中工作";
  const input = useRef<HTMLTextAreaElement>(null);
  const commands = useRef(new Map<string, () => void>());
  const [modelOpen, setModelOpen] = useState(false);
  return (
    <div
      className="flex min-h-39 flex-col overflow-hidden rounded-xl border-0 bg-surface"
      onKeyDownCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        const command = composerShortcutCommand(
          event.nativeEvent,
          window.zpi.platform,
          useStore.getState().settings?.shortcuts,
        );
        if (command !== "select-model" && command !== "toggle-fast-mode") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (command === "select-model") setModelOpen(true);
        else commands.current.get(command)?.();
      }}
    >
      <textarea
        ref={input}
        className="field-sizing-content min-h-29 max-h-39 shrink-0 resize-none overflow-y-auto rounded-xl border border-input-border bg-input p-3 text-foreground outline-none transition-colors placeholder:text-ui-base placeholder:text-foreground-subtlest hover:border-input-border-hover focus:border-input-border-focused focus:bg-input-focused focus:outline-none aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 text-ui-base leading-5"
        id="automation-prompt"
        data-testid="automation-form-prompt"
        value={prompt}
        aria-invalid={invalid}
        onChange={(event) => onPrompt(event.target.value)}
        placeholder="例如：Review 最近 24 小时的提交，总结可能引入的 bug 和修复建议"
      />

      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between p-1.5 sm:h-10 sm:flex-nowrap">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="项目"
              data-testid="automation-project-select"
              title="项目"
              disabled={locked}
              className="inline-flex h-7 min-w-0 items-center gap-1 rounded-full px-2 text-ui-base font-normal leading-5 text-foreground-subtle hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground"
            >
              {outsideProject ? <MessageCircle size={16} /> : <FolderOpen size={16} />}
              <span className="max-w-40 truncate">
                {outsideProject
                  ? outsideLabel
                  : (project?.name ?? lockedPath?.split("/").pop() ?? "请选择项目")}
              </span>
              {!locked && <ChevronDown size={12} />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" sideOffset={6} className="max-w-[min(24rem,90vw)]">
            {projects.map((p) => (
              <DropdownMenuItem key={p.id} title={p.path} onSelect={() => onProject(p.id)}>
                <FolderOpen size={16} />
                <span className="truncate">{p.name}</span>
                {p.id === projectId && <Check className="ml-auto" size={14} />}
              </DropdownMenuItem>
            ))}
            {projects.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => onProject(null)}>
              <MessageCircle size={16} />
              <span>{outsideLabel}</span>
              {outsideProject && <Check className="ml-auto" size={14} />}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ComposerCommandsContext.Provider value={commands.current}>
          <ModelToolbar
            selection={selection}
            selectionValid={selectionValid}
            open={modelOpen}
            onOpenChange={setModelOpen}
            onSelection={onSelection}
            onSettings={onSettings}
            restoreFocus={() => {
              if (!hasRestorableFocus()) input.current?.focus();
            }}
          />
        </ComposerCommandsContext.Provider>
      </div>
    </div>
  );
}
