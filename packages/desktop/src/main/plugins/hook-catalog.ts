import type { HookEvent, PluginSnapshot } from "@zpi-dev/coding-agent";
import type { CommandHook } from "@zpi-dev/plugin-compat";
import type { PublicSettings } from "../../shared/bridge.ts";
import type { PluginHookGroup } from "../../shared/hooks.ts";

/** Data-only projection. Listing hooks never binds tools or runs plugin code. */
export function pluginHookGroups(
  settings: PublicSettings["plugins"],
  local: PluginSnapshot[],
): PluginHookGroup[] {
  return local.flatMap((plugin) => {
    const hooks = ((plugin.options?.hooks ?? []) as unknown as CommandHook[]).map((hook) => ({
      ...hook,
      event: hook.event as HookEvent,
    }));
    if (!hooks.length) return [];
    return [
      { id: plugin.id, name: plugin.name ?? plugin.id, enabled: settings.enabled[plugin.id] === true, hooks },
    ];
  });
}
