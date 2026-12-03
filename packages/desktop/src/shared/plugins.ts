import { desktopPluginIds, desktopPluginManifests } from "@zpi-dev/builtin-plugins";
import type { PublicSettings } from "./bridge.ts";

export function collaborationPreset(plugins: PublicSettings["plugins"] | undefined): "codex" | "default" {
  const id = desktopPluginIds.collaboration;
  const preset =
    plugins?.options[id]?.promptPreset ??
    desktopPluginManifests.find((plugin) => plugin.id === id)?.options?.promptPreset;
  return preset === "codex" ? "codex" : "default";
}

export function memoryMode(plugins: PublicSettings["plugins"]): "off" | "short" | "long" {
  if (plugins.enabled[desktopPluginIds.memory] === false) return "off";
  const mode = plugins.options[desktopPluginIds.memory]?.mode ?? "short";
  return mode === "short" || mode === "long" ? mode : "off";
}

export function webSearchAvailable(settings: Pick<PublicSettings, "plugins" | "webSearch">): boolean {
  return (
    settings.plugins.enabled[desktopPluginIds.web] === true &&
    settings.webSearch.enabled &&
    settings.webSearch.hasApiKey &&
    !settings.webSearch.credentialsLocked
  );
}
