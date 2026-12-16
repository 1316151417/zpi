import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ActionHint, type SessionControls, type SessionView, useComposerCommand } from "@zpi-dev/ui";
import { Check, ChevronDown, ChevronRight, ChevronUp, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CombinedSelection, ProviderRecord } from "../shared/bridge.ts";
import { availablePresets, defaultPreset, modelDisplayName, modelReasoningLabel } from "../shared/config.ts";
import { supportsFastMode } from "../shared/fast-mode.ts";
import { formatShortcut, type ShortcutCommand } from "../shared/shortcuts.ts";
import { accept, focusComposer, refresh, report, useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { useOverlayShortcut } from "./use-overlay-shortcut.ts";

interface ToolbarProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSettings: () => void;
}

export function SessionToolbar({
  view,
  contextOnly,
  ...props
}: ToolbarProps & { view: SessionView; contextOnly?: boolean }) {
  const controls = view.controls;
  const hasResponse = view.runs.some((run) => run.status !== "running" && run.orderedBlocks.length > 0);
  return (
    <ModelToolbar
      {...props}
      mode={contextOnly ? "context" : "composer"}
      selection={controls?.selection}
      selectionValid={!!controls?.selectionValid}
      usage={hasResponse ? controls?.usage : undefined}
      onSelection={async (selection) => {
        accept(unwrap(await window.zpi.setSessionSelection(view.sessionId, selection)));
        await refresh();
      }}
      restoreFocus={() => focusComposer(view.sessionId, { onlyIfFocusLost: true })}
    />
  );
}

export function ModelToolbar({
  mode = "composer",
  selection: chosen,
  selectionValid,
  usage,
  open,
  onOpenChange,
  onSettings,
  onSelection,
  restoreFocus,
}: ToolbarProps & {
  mode?: "settings" | "composer" | "context";
  selection: CombinedSelection | null | undefined;
  selectionValid: boolean;
  usage?: SessionControls["usage"];
  onSelection: (selection: CombinedSelection) => void | Promise<void>;
  restoreFocus: () => void;
}) {
  const settings = useStore((s) => s.settings);
  const provider = settings?.providers.find((p) => p.id === chosen?.provider);
  const configured = provider?.models.find((m) => m.id === chosen?.modelId);
  const mainMenu = useRef<HTMLDivElement>(null);
  const menuOpen = useRef(open);
  menuOpen.current = open;
  useOverlayShortcut("select-model", open, () => {
    setActive(undefined);
    onOpenChange(false);
  });
  const selectionLock = useRef(false);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const menuBoundary = toolbar?.closest("main");
  const [active, setActive] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const fastSupported = Boolean(
    chosen &&
      provider &&
      (provider.preset === "openai-chatgpt" || provider.preset === "openai-api") &&
      configured &&
      selectionValid &&
      supportsFastMode(provider, configured),
  );
  const shortcut = (command: ShortcutCommand) => {
    if (mode === "settings") return;
    const binding = settings?.shortcuts.enabled && settings.shortcuts.bindings[command];
    return binding ? formatShortcut(binding, window.zpi.platform) : undefined;
  };
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const menu = mainMenu.current;
      const selected = menu?.querySelector<HTMLElement>('[data-selected="true"]');
      (selected ?? menu?.querySelector<HTMLElement>('[role="menuitem"]'))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const select = async (
    provider: string,
    modelId: string,
    reasoning: string,
    fastMode = chosen?.provider === provider && chosen.modelId === modelId ? chosen.fastMode : undefined,
    keepMenuOpen = false,
  ) => {
    if (selectionLock.current) return;
    selectionLock.current = true;
    setUpdating(true);
    try {
      await onSelection({
        provider,
        modelId,
        reasoning,
        ...(fastMode !== undefined ? { fastMode } : {}),
      });
      if (keepMenuOpen) return;
      if (mainMenu.current) {
        setActive(undefined);
        onOpenChange(false);
      } else restoreFocus();
    } catch (error) {
      report(error);
    } finally {
      selectionLock.current = false;
      setUpdating(false);
    }
  };
  useComposerCommand(
    "toggle-fast-mode",
    mode === "composer" && fastSupported && !updating && chosen
      ? () => select(chosen.provider, chosen.modelId, chosen.reasoning, !chosen.fastMode)
      : undefined,
  );
  const percent = usage?.percent;
  const breakdown = usage?.breakdown ?? [];
  const totalChars = breakdown.reduce((sum, item) => sum + item.chars, 0);
  const labels = {
    messages: "消息",
    system_tools: "系统工具",
    system_prompt: "系统提示词",
    skills: "技能",
    other: "其他",
  };
  const compact = (number: number) =>
    new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 }).format(number);
  const context = settings?.interface.showContextUsage && usage?.inputTokens != null && (
    <Tooltip.Provider delayDuration={0}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button className="context-circle" aria-label="上下文占用">
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <circle className="context-track" cx="12" cy="12" r="9" />
              <circle
                className={`context-value ${percent == null ? "unknown" : ""}`}
                cx="12"
                cy="12"
                r="9"
                pathLength="100"
                strokeDasharray={`${percent == null ? 18 : Math.min(100, Math.max(0, percent))} 100`}
              />
            </svg>
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="context-tooltip"
            side="top"
            align="start"
            sideOffset={8}
            collisionBoundary={menuBoundary}
            collisionPadding={8}
          >
            <div className="context-summary">
              <strong>上下文容量</strong>
              <span>
                {usage?.inputTokens == null ? "未知" : compact(usage.inputTokens)}/
                {usage?.contextWindow ? compact(usage.contextWindow) : "未知"}
                {percent == null ? "" : `（${percent.toFixed(1)}%）`}
              </span>
            </div>
            <div
              className="context-progress"
              role="progressbar"
              aria-label="上下文容量"
              aria-valuenow={percent ?? undefined}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
            </div>
            <div
              className="context-breakdown"
              data-testid="context-breakdown"
              title="分类占比按实际请求文本与工具 Schema 的字符数计算；顶部 token 总量来自服务端。"
            >
              {(breakdown.length
                ? [...breakdown].sort((a, b) => b.chars - a.chars)
                : Object.keys(labels).map((source) => ({
                    source: source as keyof typeof labels,
                    chars: 0,
                  }))
              ).map((item, index) => (
                <div key={item.source}>
                  <i style={{ opacity: Math.max(0.25, 1 - index * 0.17) }} />
                  <span>{labels[item.source]}</span>
                  <strong>
                    {totalChars
                      ? `${((item.chars / totalChars) * 100).toFixed(1).replace(/\.0$/, "")}%`
                      : "—"}
                  </strong>
                </div>
              ))}
            </div>
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
  if (mode === "context")
    return context ? (
      <div ref={setToolbar} className="session-toolbar">
        {context}
      </div>
    ) : null;
  const inSettings = mode === "settings";
  return (
    <div ref={setToolbar} className="session-toolbar">
      {context}
      <Menu.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) setActive(undefined);
          onOpenChange(next);
        }}
      >
        <ActionHint
          appearance="control"
          label="切换模型"
          shortcut={shortcut("select-model")}
          open={open ? false : undefined}
        >
          <Menu.Trigger
            className={inSettings ? "model-trigger settings-select-trigger" : "model-trigger"}
            aria-label="模型选择"
            disabled={updating}
          >
            <span className="model-label">
              {chosen && configured && selectionValid
                ? modelDisplayName(configured, provider?.preset)
                : chosen
                  ? "重新选择模型"
                  : "模型选择"}
            </span>
            {fastSupported && chosen?.fastMode && (
              <Zap
                className="model-fast-indicator"
                size={12}
                fill="currentColor"
                role="img"
                aria-label="加速已开启"
              />
            )}
            {chosen && configured && selectionValid && chosen.reasoning !== "none" && (
              <span className="model-reasoning">{modelReasoningLabel(configured, chosen.reasoning)}</span>
            )}
            {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </Menu.Trigger>
        </ActionHint>
        <Menu.Portal>
          <Menu.Content
            ref={mainMenu}
            className="selection-menu model-menu"
            data-settings-picker={inSettings || undefined}
            data-shortcut-owner="select-model"
            side={inSettings ? "bottom" : "top"}
            align="end"
            collisionBoundary={menuBoundary}
            collisionPadding={8}
            loop
            onInteractOutside={(event) => {
              // The closing layer is still mounted during its 100ms exit. A trigger
              // click belongs to Root's toggle, rather than the old layer's dismiss.
              if (event.target instanceof Element && event.target.closest(".model-trigger")) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (menuOpen.current) {
                return;
              }
              restoreFocus();
            }}
          >
            {settings?.providers
              .filter((p) => p.enabled !== false && p.models.some((m) => m.enabled !== false))
              .map((p) => (
                <Menu.Group key={p.id}>
                  <div className="model-provider-heading">
                    <Menu.Label className="menu-label model-provider-label">{providerLabel(p)}</Menu.Label>
                    {fastSupported && chosen?.provider === p.id && (
                      <ActionHint
                        appearance="control"
                        openOnFocus
                        label={chosen.fastMode ? "关闭加速" : "开启加速"}
                        shortcut={shortcut("toggle-fast-mode")}
                      >
                        <Menu.CheckboxItem
                          className="menu-item model-fast-toggle"
                          aria-label="加速"
                          checked={chosen.fastMode === true}
                          disabled={updating}
                          onSelect={(event) => {
                            event.preventDefault();
                            setActive(undefined);
                          }}
                          onCheckedChange={(enabled) =>
                            select(chosen.provider, chosen.modelId, chosen.reasoning, enabled === true, true)
                          }
                        >
                          <Zap
                            size={14}
                            fill={chosen.fastMode ? "currentColor" : "none"}
                            aria-hidden="true"
                          />
                        </Menu.CheckboxItem>
                      </ActionHint>
                    )}
                  </div>
                  {p.models
                    .filter((m) => m.enabled !== false)
                    .map((m) => {
                      const id = `${p.id}:${m.id}`,
                        supported = availablePresets(m);
                      return (
                        <Menu.Sub
                          key={id}
                          open={open && active === id}
                          onOpenChange={(value) =>
                            setActive((current) =>
                              value && menuOpen.current ? id : current === id ? undefined : current,
                            )
                          }
                        >
                          <Menu.SubTrigger
                            className="menu-item"
                            disabled={updating}
                            data-selected={chosen?.provider === p.id && chosen.modelId === m.id}
                            onKeyDown={(event) => {
                              if (event.key !== "Enter") return;
                              event.preventDefault();
                              event.stopPropagation();
                              if (!event.repeat && !event.nativeEvent.isComposing && event.keyCode !== 229)
                                select(p.id, m.id, defaultPreset(m));
                            }}
                            onClick={() => select(p.id, m.id, defaultPreset(m))}
                          >
                            <span>{modelDisplayName(m, p.preset)}</span>
                            <ChevronRight size={12} />
                          </Menu.SubTrigger>
                          <Menu.Portal>
                            <Menu.SubContent
                              className="selection-menu reasoning-menu"
                              data-settings-picker={inSettings || undefined}
                              data-shortcut-owner="select-model"
                              collisionBoundary={menuBoundary}
                              collisionPadding={8}
                              loop
                              onFocusOutside={(event) => {
                                if (event.target === mainMenu.current) event.preventDefault();
                              }}
                            >
                              {supported.map((reasoning) => (
                                <Menu.Item
                                  key={reasoning}
                                  className="menu-item"
                                  disabled={updating}
                                  onKeyDown={(event) => {
                                    if (
                                      event.key === "Enter" &&
                                      (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)
                                    )
                                      event.preventDefault();
                                  }}
                                  onSelect={(event) => {
                                    event.preventDefault();
                                    select(p.id, m.id, reasoning);
                                  }}
                                >
                                  <span>{modelReasoningLabel(m, reasoning)}</span>
                                  {chosen?.provider === p.id &&
                                    chosen.modelId === m.id &&
                                    chosen.reasoning === reasoning && <Check size={12} />}
                                </Menu.Item>
                              ))}
                            </Menu.SubContent>
                          </Menu.Portal>
                        </Menu.Sub>
                      );
                    })}
                </Menu.Group>
              ))}
            {!settings?.providers.some(
              (p) => p.enabled !== false && p.models.some((m) => m.enabled !== false),
            ) && (
              <Menu.Item className="menu-item" onSelect={onSettings}>
                配置模型…
              </Menu.Item>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}

function providerLabel(provider: ProviderRecord): string {
  if (provider.preset !== "openai-chatgpt") return provider.name;
  const email = (provider.chatgptAccount?.label ?? provider.name).match(/([^\s@·]+)@([^\s@·]+)/);
  return email
    ? `OpenAI · ${email[1].slice(0, 6)}${email[1].length > 6 ? "***" : ""}@${email[2].split(".")[0]}`
    : "OpenAI";
}
