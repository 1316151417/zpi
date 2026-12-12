import { desktopPluginIds } from "@zpi-dev/builtin-plugins";
import type { PublicSettings } from "./bridge.ts";

// An empty value clears the credential. Invalid replacements must leave the saved value intact.
export function normalizeWebSearchApiKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8192 || /[\r\n\0]/.test(value)) return undefined;
  const key = value.trim();
  return /\s/.test(key) ? undefined : key;
}

export function webSearchAvailable(settings: Pick<PublicSettings, "plugins" | "webSearch">): boolean {
  return (
    settings.plugins.enabled[desktopPluginIds.web] === true &&
    settings.webSearch.enabled &&
    settings.webSearch.hasApiKey &&
    !settings.webSearch.credentialsLocked
  );
}
