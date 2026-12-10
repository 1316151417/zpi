import { desktopPluginIds } from "@zpi-dev/builtin-plugins";
import type { PublicSettings } from "./bridge.ts";

export function webSearchAvailable(settings: Pick<PublicSettings, "plugins" | "webSearch">): boolean {
  return (
    settings.plugins.enabled[desktopPluginIds.web] === true &&
    settings.webSearch.enabled &&
    settings.webSearch.hasApiKey &&
    !settings.webSearch.credentialsLocked
  );
}
