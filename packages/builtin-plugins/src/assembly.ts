import {
  builtinPluginHooks,
  desktopPluginIds,
  desktopPluginManifests,
  validateBuiltinPluginOptions,
} from "@zpi-dev/builtin-plugins";
import type {
  HookInput,
  HookRegistration,
  PluginSnapshot,
  SessionContributions,
  SessionPlugin,
  ToolDefinition,
} from "@zpi-dev/coding-agent";
import { agentConcurrencyNote, subagentCommonNotes } from "./collaboration/prompts.ts";
import type { SubagentProfile } from "./collaboration/types.ts";
import { type TaskBackend, TaskControls } from "./tasks/controls.ts";

export interface PluginContext {
  sessionId: string;
  cwd: string;
  preview?: boolean;
  profile?: SubagentProfile;
}
export interface BuiltinPluginBindings {
  external?: { validate(snapshot: PluginSnapshot): void; bind(snapshot: PluginSnapshot): SessionPlugin };
  memory: {
    instructions(sessionId: string): string[];
  };
  titles: { fallback(sessionId: string, prompt: string): void; start(sessionId: string): void };
  notifications: {
    send(sessionId: string, input: Extract<HookInput, { event: "Notification" }>): void;
  };
  questionTool(sessionId: string): ToolDefinition;
  webTools(): ToolDefinition[];
  visualizationDirectory?(sessionId: string): string;
  background: {
    tool(sessionId: string, cwd: string, child: boolean): ToolDefinition;
    taskBackend(): TaskBackend;
  };
  collaboration: {
    tools(sessionId: string): ToolDefinition[];
    childTools(sessionId: string): ToolDefinition[];
    listing(sessionId: string): string;
    previewListing(cwd: string): string;
    taskBackend(): TaskBackend;
  };
}

const coordinatorManifest: PluginSnapshot = {
  id: desktopPluginIds.coordinator,
  runtime: "desktop.coordinator",
  version: "1",
  instructions: [subagentCommonNotes],
};
interface RuntimeContribution {
  plugin: SessionPlugin;
  backend?: TaskBackend;
}

export function validateBuiltinPluginSnapshots(
  snapshots: readonly PluginSnapshot[],
  external?: (snapshot: PluginSnapshot) => void,
): void {
  for (const snapshot of snapshots) {
    const manifests = [...desktopPluginManifests, coordinatorManifest];
    const manifest = manifests.find((plugin) => plugin.id === snapshot.id);
    if (!snapshot.runtime && !manifest) continue;
    if (!manifest && snapshot.runtime && external) {
      external(snapshot);
      continue;
    }
    if (!manifest || manifest.runtime !== snapshot.runtime || manifest.version !== snapshot.version)
      throw new Error(`configuration: 插件运行时不可用或版本不匹配：${snapshot.id}`);
    validateBuiltinPluginOptions(snapshot.id, snapshot.options ?? {});
  }
}

function bindBuiltinHooks(
  snapshot: PluginSnapshot,
  handlers: Record<string, HookRegistration["handler"]>,
): HookRegistration[] {
  return builtinPluginHooks(snapshot).map(({ key, event, matcher, onError }) => {
    if (!handlers[key]) throw new Error(`Missing builtin hook handler: ${snapshot.id}:${key}`);
    return { event, matcher, onError, handler: handlers[key] };
  });
}

/** Bind frozen plugin declarations to their runtime services. */
export function resolveBuiltinPlugins(
  snapshots: readonly PluginSnapshot[],
  context: PluginContext,
  ports: BuiltinPluginBindings,
): SessionContributions {
  validateBuiltinPluginSnapshots(snapshots, ports.external?.validate);
  const runtimes: Record<string, (snapshot: PluginSnapshot) => RuntimeContribution> = {
    "desktop.questions": (snapshot) => ({
      plugin: { ...snapshot, tools: [ports.questionTool(context.sessionId)] },
    }),
    "desktop.web-search": (snapshot) => ({ plugin: { ...snapshot, tools: ports.webTools() } }),
    "desktop.background-tasks": (snapshot) => ({
      plugin: {
        ...snapshot,
        toolOverrides: [ports.background.tool(context.sessionId, context.cwd, !!context.profile)],
      },
      backend: ports.background.taskBackend(),
    }),
    "desktop.collaboration": (snapshot) => ({
      plugin: {
        ...snapshot,
        tools: ports.collaboration.tools(context.sessionId),
        contextInstructions: () => ({
          agents:
            "<system-reminder>\nAvailable agent types for the Agent tool:\n" +
            (context.preview
              ? ports.collaboration.previewListing(context.cwd)
              : ports.collaboration.listing(context.sessionId)) +
            "\n\n" +
            agentConcurrencyNote +
            "\n</system-reminder>",
        }),
      },
      backend: ports.collaboration.taskBackend(),
    }),
    "desktop.coordinator": (snapshot) => ({
      plugin: { ...snapshot, tools: ports.collaboration.childTools(context.sessionId) },
    }),
    "desktop.memory": (snapshot) => ({
      plugin: {
        ...snapshot,
        contextInstructions: (): Record<string, string> =>
          context.preview ? {} : { memory: ports.memory.instructions(context.sessionId).join("\n\n") },
      },
    }),
    "desktop.session-title": (snapshot) => ({
      plugin: {
        ...snapshot,
        hooks: bindBuiltinHooks(snapshot, {
          fallback: (input) => {
            if (input.event === "InputAccepted") ports.titles.fallback(context.sessionId, input.prompt);
          },
          start: (input) => {
            if (input.event === "RunStart" && input.userInitiated) ports.titles.start(context.sessionId);
          },
        }),
      },
    }),
    "desktop.notifications": (snapshot) => ({
      plugin: {
        ...snapshot,
        hooks: bindBuiltinHooks(snapshot, {
          send: (input) => {
            if (input.event === "Notification") ports.notifications.send(context.sessionId, input);
          },
        }),
      },
    }),
  };
  const resolved = snapshots.map((snapshot): RuntimeContribution => {
    if (snapshot.id === desktopPluginIds.visualization && ports.visualizationDirectory && !context.preview) {
      const directory = ports.visualizationDirectory(context.sessionId);
      const output = `For inline visuals, follow the visualize skill. Use write to save each HTML fragment in this session's visualization directory. In your final answer, put ::visualize{"path":"<absolute-path>"} on its own line where the visual belongs.
Visualization directory: ${JSON.stringify(directory)}`;
      return { plugin: { ...snapshot, contextInstructions: () => ({ output }) } };
    }
    if (!snapshot.runtime) return { plugin: snapshot };
    if (!runtimes[snapshot.runtime] && ports.external) return { plugin: ports.external.bind(snapshot) };
    return runtimes[snapshot.runtime](snapshot);
  });
  const plugins: SessionPlugin[] = resolved.map((entry) => entry.plugin);
  const backends = resolved.flatMap((entry) => (entry.backend ? [entry.backend] : []));
  if (backends.length)
    plugins.push({
      id: "zpi.task-controls",
      version: "1",
      tools: new TaskControls(backends).tools(context.sessionId),
    });
  return { plugins, ...(context.profile ? { tools: childToolNames(plugins, context.profile) } : {}) };
}

export function pluginsForSubagent(plugins: readonly PluginSnapshot[]): PluginSnapshot[] {
  return [
    ...plugins.filter(
      (plugin) =>
        ![
          desktopPluginIds.collaboration,
          desktopPluginIds.coordinator,
          desktopPluginIds.title,
          desktopPluginIds.notifications,
          desktopPluginIds.visualization,
        ].includes(plugin.id as typeof desktopPluginIds.collaboration),
    ),
    coordinatorManifest,
  ].map((plugin) => structuredClone(plugin));
}
export function collaborationEnabled(plugins: readonly PluginSnapshot[]): boolean {
  return plugins.some((plugin) => plugin.id === desktopPluginIds.collaboration);
}
function childToolNames(plugins: readonly SessionPlugin[], profile: SubagentProfile): string[] {
  const contributed = plugins.flatMap((plugin) => (plugin.tools ?? []).map((tool) => tool.name));
  const controls = ["TaskStop"];
  const available = [
    "read",
    "bash",
    "edit",
    "write",
    ...controls.filter((tool) => contributed.includes(tool)),
    ...contributed.filter((tool) => !controls.includes(tool)),
  ];
  const active = available.filter(
    (tool) =>
      (!profile.tools || profile.tools.includes("*") || profile.tools.includes(tool)) &&
      !profile.disallowedTools?.includes(tool),
  );
  return [
    ...new Set([
      ...active,
      ...(active.includes("bash")
        ? controls.filter((tool) => available.includes(tool) && !profile.disallowedTools?.includes(tool))
        : []),
      ...available.filter((tool) => tool === "RespondToCoordinator"),
    ]),
  ];
}
