import { isJsonObject } from "@zpi-dev/ai";
import {
  type defaultPluginSettings,
  desktopPluginIds,
  validateBuiltinPluginOptions,
} from "@zpi-dev/builtin-plugins";
import { builtinAgentDescriptions } from "@zpi-dev/builtin-plugins/collaboration/built-in";
import type { SubagentSummary } from "@zpi-dev/builtin-plugins/collaboration/types";
import type { PluginConfiguration } from "@zpi-dev/builtin-plugins/ports";
import { type PluginSnapshot, validatePluginSnapshot } from "@zpi-dev/coding-agent";
import type { SessionResources } from "../session-resources.ts";
import type { StateStore } from "../state-store.ts";

function hasLegacyCollaborationPreset(options: unknown): boolean {
  return (
    isJsonObject(options) &&
    Object.keys(options).length === 1 &&
    (options.promptPreset === "default" || options.promptPreset === "codex")
  );
}

function upgradeCollaborationSnapshot(plugin: PluginSnapshot, agents?: SubagentSummary[]): void {
  if (
    plugin.id !== desktopPluginIds.collaboration ||
    plugin.runtime !== "desktop.collaboration" ||
    plugin.version !== "1"
  )
    return;
  if (plugin.options && Object.keys(plugin.options).length && !hasLegacyCollaborationPreset(plugin.options))
    return;
  plugin.version = "2";
  delete plugin.options;
  if (!Array.isArray(agents)) return;
  for (const agent of agents) {
    if (
      agent.scope === "built-in" &&
      (agent.id === "built-in:general-purpose" || agent.id === "built-in:Explore")
    )
      agent.description = builtinAgentDescriptions[agent.id];
  }
}

function legacyMemoryMode(options: unknown) {
  if (!isJsonObject(options) || Object.keys(options).length !== 1) return;
  const mode = options.mode;
  if (mode === "short" || mode === "long" || mode === "off") return mode;
}

export function upgradePluginSettings(settings?: typeof defaultPluginSettings): void {
  if (!settings) return;
  const { memory, collaboration } = desktopPluginIds;
  const mode = legacyMemoryMode(settings.options?.[memory]);
  if (mode) {
    if (mode !== "short") settings.enabled[memory] = false;
    delete settings.options[memory];
  }
  if (hasLegacyCollaborationPreset(settings.options?.[collaboration])) delete settings.options[collaboration];
}

/** Early preview builds required the viewer even to continue a text conversation. */
export function migrateVisualizationSnapshots(state: StateStore): void {
  const receipt = "migration.visualization-optional-v1";
  if (state.getSetting(receipt) === true) return;
  state.transaction("plugins.migrate", receipt, () => {
    const matches = state.db
      .prepare(`SELECT t.id, p.fullkey FROM tasks t, json_each(t.data, '$.frozenConfiguration.plugins') p
        WHERE t.deleted_at IS NULL AND json_type(t.data,'$.frozenConfiguration.plugins')='array'
          AND p.type='object' AND p.value->>'id'=? AND p.value->>'version'='1'
          AND p.value->>'runtime'='desktop.visualization'`)
      .all(desktopPluginIds.visualization);
    const strip = state.db.prepare(
      "UPDATE tasks SET data=json_remove(data,?,?), revision=revision+1 WHERE id=?",
    );
    for (const { id, fullkey } of matches) strip.run(`${fullkey}.runtime`, `${fullkey}.skills`, id);
    state.setSetting(receipt, true);
  });
}

export function upgradeSessionPlugins(config: PluginConfiguration & { resources?: SessionResources }): void {
  const identities = new Set<string>();
  for (const plugin of config.plugins) {
    validatePluginSnapshot(plugin);
    if (identities.has(plugin.id)) throw new Error("Duplicate session plugin");
    identities.add(plugin.id);
    upgradeCollaborationSnapshot(plugin, config.resources?.builtin?.agents);
    if (
      plugin.id !== desktopPluginIds.memory ||
      plugin.runtime !== "desktop.memory" ||
      plugin.version !== "1"
    )
      continue;
    const mode = legacyMemoryMode(plugin.options);
    if (mode === "short") {
      plugin.version = "2";
      delete plugin.options;
    } else if (mode || !Object.keys(plugin.options ?? {}).length) {
      // Version 1 could freeze generated memory in a task or its children.
      config.plugins = config.plugins.filter((entry) => entry !== plugin);
      delete config.memoryInstructions;
      if (isJsonObject(config.resources?.builtin))
        config.resources.builtin.memory = { instructions: [], diagnostics: [] };
    }
  }
}

export function validatePluginSettings(value: unknown): asserts value is typeof defaultPluginSettings {
  if (
    !isJsonObject(value) ||
    value.version !== 2 ||
    Object.keys(value).some((key) => !["version", "enabled", "options"].includes(key)) ||
    !isJsonObject(value.enabled) ||
    Object.entries(value.enabled).some(
      ([id, enabled]) => !/^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]*$/.test(id) || typeof enabled !== "boolean",
    ) ||
    !isJsonObject(value.options)
  )
    throw new Error("storage: Invalid plugin settings");
  for (const [id, options] of Object.entries(value.options)) {
    if (!isJsonObject(options)) throw new Error("storage: Invalid plugin options");
    validateBuiltinPluginOptions(id, options);
  }
}
