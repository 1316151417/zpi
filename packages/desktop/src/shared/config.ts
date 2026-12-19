import type { ThinkingLevel } from "@zpi-dev/agent";
import {
  anthropicMessagesCompatKeys,
  modelDefaults,
  modelProtocolDefaults,
  type ProviderApi,
  thinkingChoices,
} from "@zpi-dev/ai";
import { toThinking } from "@zpi-dev/builtin-plugins/models";
import { defaultCodePreview } from "@zpi-dev/ui/code-preview";
import type { InterfacePreferences, ModelSettings, ReasoningPreset } from "./bridge.ts";

export { toThinking } from "@zpi-dev/builtin-plugins/models";
export { modelDefaults };
export const sidebarLimits = {
  default: 260,
  min: 200,
  max: 420,
  collapsed: 0,
  chatMin: 400,
  resizer: 4,
} as const;
export const uiFontSizeLimits = { min: 12, max: 20 } as const;
export const taskPinLimit = 5;
export function modelDisplayName(model: ModelSettings): string {
  return model.displayName?.trim() || model.id;
}
export function mergeDiscoveredModels<T extends ModelSettings>(
  current: readonly T[],
  discovered: readonly T[],
): T[] {
  const ids = new Set(current.map((model) => model.id));
  const merged = [...current];
  for (const model of discovered) {
    if (ids.has(model.id)) continue;
    ids.add(model.id);
    merged.push(model);
  }
  return merged;
}
export const reasoningPresets = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export const reasoningLabels: Record<string, string> = {
  none: "关闭",
  off: "关闭",
  disabled: "关闭",
  minimal: "低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
} as const;
export const defaultPreferences: InterfacePreferences = {
  codePreview: defaultCodePreview,
  interactionBehavior: "immediate",
  theme: "system",
  fontSize: 14,
  keepAwakeWhileRunning: false,
  showSendButton: false,
  showContextUsage: false,
  showModelPerformance: false,
  showTaskUpdateTime: false,
  showSearchButton: false,
  notificationEnabled: true,
  notificationSoundEnabled: true,
  sidebarCollapsed: false,
  sidebarWidth: sidebarLimits.default,
  collapsedProjectIds: [],
  projectsCollapsed: false,
  tasksCollapsed: false,
};
export function toPreset(level: ThinkingLevel, model?: ModelSettings): ReasoningPreset {
  if (model?.reasoningConfig && model.reasoning !== false && model.reasoningConfig.levels.includes(level))
    return level;
  if (level === "off") return "none";
  if (level === "minimal") return "low";
  return level;
}

export function availablePresets(model: ModelSettings): ReasoningPreset[] {
  const choices = thinkingChoices(reasoningModel(model));
  if (model.reasoningConfig) return choices.map((level) => toPreset(level, model));
  return reasoningPresets.filter((preset) => choices.includes(toThinking(preset)));
}
export function reasoningModel(model: ModelSettings, api?: ProviderApi, preset?: string) {
  const protocol =
    api ??
    (model as ModelSettings & { api?: ProviderApi }).api ??
    (anthropicMessagesCompatKeys.some((key) => model.compat?.[key] !== undefined)
      ? "anthropic-messages"
      : "openai-completions");
  const defaults =
    !model.reasoningConfig && !model.thinkingLevelMap && !model.compat
      ? modelProtocolDefaults(protocol, preset)
      : undefined;
  return {
    api: protocol,
    reasoning: model.reasoning ?? modelDefaults.reasoning,
    compat: { supportsReasoningEffort: true, ...defaults?.compat, ...model.compat },
    thinkingLevelMap: model.thinkingLevelMap,
    defaultThinkingLevel: model.defaultThinkingLevel,
    reasoningConfig: model.reasoningConfig ?? defaults?.reasoningConfig,
  };
}
export function defaultPreset(model: ModelSettings): ReasoningPreset {
  const choices = availablePresets(model);
  if (model.defaultThinkingLevel) {
    const selected = toPreset(model.defaultThinkingLevel, model);
    if (choices.includes(selected)) return selected;
  }
  const medium = choices.find((level) => level === "medium" || level === "中");
  return medium ?? choices[Math.floor((choices.length - 1) / 2)] ?? "none";
}

export function modelReasoningLabel(model: ModelSettings | undefined, preset: ReasoningPreset): string {
  if (
    !model?.reasoningConfig &&
    model?.reasoning &&
    preset === "high" &&
    model.compat?.supportsReasoningEffort === false
  )
    return "默认";
  return reasoningLabels[preset] ?? preset;
}
