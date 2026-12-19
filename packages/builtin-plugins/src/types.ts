export interface ModelSelection {
  provider: string;
  modelId: string;
}
export interface PluginNotification {
  sessionId: string;
  title: string;
  body: string;
}
export type ReasoningPreset = string;
export interface CombinedSelection extends ModelSelection {
  reasoning: ReasoningPreset;
  fastMode?: boolean;
}

export interface SubagentTask {
  prompt?: string;
  outputFile?: string;
  taskOutputFile?: string;
  metadataFile?: string;
  spawnToolCallId?: string;
  cwd?: string;
  tokensReported?: boolean;
  usage?: Record<string, number>;
  agentId: string;
  childSessionId: string;
  parentSessionId: string;
  parentToolCallId: string;
  agentType: string;
  description: string;
  color: string;
  background: boolean;
  /** Wake the parent with the result of this preempted foreground run. */
  backgroundedByInput?: boolean;
  status: "running" | "completed" | "aborted" | "error" | "interrupted";
  startedAt: number;
  endedAt?: number;
  modelLabel: string;
  totalToolUseCount: number;
  totalTokens: number;
  result?: string;
  error?: string;
  latestActivity?: string;
  waitingForInput?: boolean;
}
export interface BackgroundTask {
  taskId: string;
  sessionId: string;
  toolCallId: string;
  command: string;
  description: string;
  status: "running" | "completed" | "failed" | "cancelled" | "lost";
  startedAt: number;
  endedAt?: number;
  pid?: number;
  exitCode?: number | null;
  outputPath: string;
  error?: string;
  autoBackgrounded?: boolean;
}
export interface BackgroundTaskOutput {
  task: BackgroundTask;
  output: string;
  truncated: boolean;
}
export interface UserQuestion {
  question: string;
  header: string;
  options: { label: string; description: string; preview?: string }[];
  multiSelect: boolean;
}
export interface UserQuestionRequest {
  id: string;
  questions: UserQuestion[];
  autoResolution?:
    | { phase: "hiddenGrace" | "visibleCountdown"; startedAt: number; visibleAt: number; deadlineAt: number }
    | { phase: "snoozed"; startedAt: number; snoozedAt: number };
}
export interface UserQuestionResponse {
  answers: Record<string, string>;
  annotations?: Record<string, { preview?: string; notes?: string }>;
}

export interface SubagentNotification {
  agentId: string;
  agentType: string;
  description: string;
}
