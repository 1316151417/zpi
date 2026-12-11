import type { ImageContent, Model } from "@zpi-dev/ai";
import type {
  AgentSession,
  ModelRuntime,
  PluginSkill,
  PluginSnapshot,
  TranscriptStore,
} from "@zpi-dev/coding-agent";
import type { SubagentProfile } from "./collaboration/types.ts";
import type { MemoryInheritance } from "./memory/types.ts";
import type {
  BackgroundTask,
  CombinedSelection,
  PluginNotification,
  SubagentNotification,
  SubagentTask,
  UserQuestionRequest,
} from "./types.ts";
import type { VisualizationArtifact, VisualizationContent } from "./visualization.ts";

export interface PluginStorage {
  getSetting<T>(key: string): T | undefined;
  setSetting(key: string, value: unknown): void;
}
export interface PluginSessionRecord {
  id: string;
  projectId: string | null;
  parentSessionId?: string;
  draft?: boolean;
  archivedAt?: number | null;
  title: string;
}
export interface PluginConfiguration extends MemoryInheritance {
  plugins: PluginSnapshot[];
  subagentProfile?: SubagentProfile;
  subagentInstructions?: string[];
}
export interface PluginModelInput {
  text: string;
  images: ImageContent[];
  model: Model;
  runtime(): Promise<ModelRuntime>;
}
export interface PluginRun {
  runId: string;
  done: Promise<void>;
  aborted?: boolean;
  session?: Pick<AgentSession, "steer">;
  modelInput?: PluginModelInput;
}
export interface PluginInput {
  sessionId: string;
  text: string;
  subagentNotification?: SubagentNotification;
  backgroundNotification?: boolean;
  deliveryId?: string;
  agentMessageKind?: "reply" | "notification";
  receivedDuringRun?: string;
}
export type PluginEvent =
  | { type: "question_changed"; question: UserQuestionRequest | null }
  | { type: "background_task_changed"; task: BackgroundTask }
  | { type: "subagent_changed"; task: SubagentTask };
export interface PluginRuntimeState {
  kind: string;
  status: string;
  data: unknown;
}

/** Host adapters expose platform services; plugin scheduling and policy live in this package. */
export interface BuiltinPluginPorts {
  directory: string;
  visualization?: {
    skill: PluginSkill;
    publish(id: string, content: VisualizationContent, signal?: AbortSignal): Promise<VisualizationArtifact>;
  };
  homeDirectory: string;
  storage: PluginStorage & {
    deliveredInputIds?(id: string, ids: string[]): string[];
    taskRuntime?(id: string): (PluginRuntimeState & { taskId: string })[];
    setRuntime(id: string, kind: string, instanceId: string, data: unknown, status?: string): void;
  };
  sessions: {
    get(id: string): PluginSessionRecord | undefined;
    cwd(id: string): string;
    configuration(id: string): PluginConfiguration;
    configure(id: string, patch: Partial<PluginConfiguration>): void;
    state(id: string): { titleState?: string } | undefined;
    update(id: string, patch: { title?: string; titleState?: string; draft?: boolean }): void;
    createChild(parentId: string): Promise<string>;
    delete(id: string): Promise<void>;
    select(id: string, selection: CombinedSelection): void;
    run(input: PluginInput, internal: boolean): Promise<void>;
    deliverAfterInput(id: string, deliver: () => Promise<void>): Promise<void>;
    active(id: string): PluginRun | undefined;
    stop(id: string): Promise<void>;
    closed(id: string): boolean;
    deleting(id: string): boolean;
    history(id: string): Pick<TranscriptStore, "snapshot" | "readRange">;
    blocked(id: string): boolean;
  };
  models: {
    valid(selection: CombinedSelection): boolean;
    selection(id: string | null): CombinedSelection | null;
  };
  files: {
    preview(id: string | null, path: string): Promise<{ kind: string; text?: string }>;
  };
  credentials(name: "webSearch"): string;
  fetch?: typeof fetch;
  closing(): boolean;
  publish(id: string, channel: string, event: PluginEvent): void;
  titleChanged(id: string, title: string, generated: boolean): void;
  notify(request: PluginNotification): boolean;
  error(scope: string, error: unknown, context?: Record<string, string | number | boolean | undefined>): void;
}
