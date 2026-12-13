import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentState, AgentTool, ThinkingLevel } from "@zpi-dev/agent";
import { Agent } from "@zpi-dev/agent";
import type {
  ImageContent,
  Message,
  Model,
  ModelRetryStatus,
  ModelWaitStatus,
  SimpleStreamOptions,
  TranscriptContext,
  UserGuide,
  UserMessage,
} from "@zpi-dev/ai";
import {
  assertSupportedOptions,
  assistantRetryPlan,
  CHATGPT_OVERLOAD_RECOVERY_LIMIT_MESSAGE,
  calculateContextTokens,
  clampThinkingLevel,
  createAssistantMessageEventStream,
  emptyAssistant,
  isContextOverflowMessage,
  isModelContextExceededError,
  isModelMediaTooLargeError,
  ModelRequestRetryError,
  retryAssistantCall,
} from "@zpi-dev/ai";
import { ResponsesSession } from "@zpi-dev/ai/api/responses-session";
import { expandPluginCommand } from "../plugins/assembly.ts";
import type { HookExecution, HookRegistration } from "../plugins/hooks.ts";
import { SessionHooks } from "../plugins/session-hooks.ts";
import type { PluginCommand } from "../plugins/types.ts";
import type { ParsedInput } from "./commands.ts";
import { listCommands, parseInput } from "./commands.ts";
import {
  type CompactTrigger,
  compactGroups,
  compactUsage,
  localCompactTokens,
  summarizeActive,
} from "./compact-active.ts";
import { compactThreshold } from "./compact-policy.ts";
import { contextUpdate } from "./dynamic-context.ts";
import { withHttpIdleTimeout } from "./http-idle-timeout.ts";
import { buildDefaultMicrocompactThreshold, maybeMicrocompact } from "./microcompact.ts";
import {
  type ModelPerformance,
  type ModelPerformanceTotals,
  SessionPerformance,
} from "./model-performance.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import type { LoadedSkill, SkillList } from "./resources.ts";
import type { SessionEntry, SessionManager } from "./session-manager.ts";
import { compactSummaryContent, systemSnapshot } from "./session-manager.ts";
import type { ContextUsage } from "./session-state.ts";
import { contextUsage } from "./session-state.ts";
import { SettingsManager } from "./settings-manager.ts";
import { StreamingToolJournal } from "./streaming-tool-journal.ts";
import type { SystemContext } from "./system-prompt.ts";
import type { FileReadState } from "./tools/pi/file-read-state.ts";
import type { ResourceDiagnostic, ResourceLoader } from "./types.ts";
export interface InputContext {
  /** Client identity for this input; persisted on the user message entry and echoed by message events. */
  inputId?: string;
  images?: ImageContent[];
  fileReferences?: string[];
}
function withReferences(text: string, references?: string[]): string {
  const instructions = references?.some((path) => path.endsWith("/"))
    ? "Referenced project files and folders (use bash to list folders and read to inspect files when needed)"
    : "Referenced project files (read with the read tool when needed)";
  return references?.length
    ? `${text}\n\n${instructions}:\n${references.map((p) => `- ${JSON.stringify(p)}`).join("\n")}`
    : text;
}
function validateInputContext(input: ParsedInput, context: InputContext): void {
  if ((context.images?.length || context.fileReferences?.length) && input.kind === "compact")
    throw new Error("invalid_input: 此控制命令不接收图片或文件引用");
  if (
    context.inputId !== undefined &&
    (typeof context.inputId !== "string" || !context.inputId || context.inputId.length > 256)
  )
    throw new Error("invalid_input: inputId 必须是非空且不超过 256 字符的字符串");
}
export type AgentSessionEvent =
  | { type: "hook_execution"; execution: HookExecution }
  | { type: "model_performance"; performance: ModelPerformance; totals: ModelPerformanceTotals }
  | Exclude<AgentEvent, { type: "agent_end" }>
  | { type: "agent_end"; messages: AgentState["messages"]; willRetry: boolean }
  | { type: "agent_settled" }
  | { type: "entry_appended"; entry: SessionEntry }
  | { type: "session_info_changed"; name: string }
  | { type: "thinking_level_changed"; thinkingLevel: ThinkingLevel }
  | { type: "model_retry"; status: ModelRetryStatus | null }
  | { type: "model_wait"; status: ModelWaitStatus | null }
  | {
      type: "compaction";
      id: string;
      status: "running" | "completed" | "aborted" | "error" | "noop";
      origin: "manual" | "auto";
      error?: string;
    }
  | { type: "command_result"; message: string };
type GuideSelection = (runtime: ModelRuntime) => { model: Model; thinkingLevel: ThinkingLevel } | undefined;

export class AgentSession {
  private modelRequestOptions?: () => SimpleStreamOptions;
  private onCompaction?: (
    phase: "before" | "after",
    context: { manual: boolean; instructions: string },
    signal?: AbortSignal,
  ) => Promise<void>;
  private agent: Agent;
  private pluginCommands: readonly PluginCommand[];
  private hooks: SessionHooks;
  private manager: SessionManager;
  private steering: UserMessage[] = [];
  private steeringController = new AbortController();
  private activeInputIds = new Set<string>();
  private guidedRequest?: { model: Model; thinkingLevel: ThinkingLevel };
  private guideSelections = new WeakMap<UserMessage, GuideSelection>();
  private inboxInputs = new WeakSet<import("@zpi-dev/ai").UserMessage>();
  private queuedFollowUps = new WeakSet<import("@zpi-dev/ai").UserMessage>();
  private pendingMessages: import("@zpi-dev/ai").UserMessage[] = [];
  private allTools: Map<string, AgentTool>;
  private listeners = new Set<(event: AgentSessionEvent) => void>();
  private running?: Promise<void>;
  private active?: "prompt" | "compact";
  private disposed = false;
  private abortRequested = false;
  private fault?: Error;
  private runtime: ModelRuntime;
  private responsesSession?: ResponsesSession;
  private responsesWarmupTimer?: ReturnType<typeof setTimeout>;
  private responsesWarmupController?: AbortController;
  private resources?: {
    loader: ResourceLoader;
    buildContext?: () => SystemContext;
    settingsManager?: SettingsManager;
  };
  private compactController?: AbortController;
  readonly settingsManager: SettingsManager;
  private fileReadState?: FileReadState;
  private compactReminders?: (toolNames: readonly string[]) => string[];
  private compactFailures = 0;
  private rapidRefills = 0;
  private stepsSinceCompact = Infinity;
  private stepsInTurn = 0;
  private compactedDuringStep = false;
  private overflowRecoveryAttempted = false;
  private retryAttempt = 0;
  private recovery?: { startedAt: number; deadlineMs?: number };
  private retryCurrentRequest?: () => boolean;
  private lastAssistantCompletedAtMs?: number;
  private microcompactProjection = new WeakMap<Message, Message>();
  private recoveredCalls = new WeakSet<object>();
  private performance: SessionPerformance;
  get modelPerformance(): ModelPerformance {
    return this.performance.value;
  }
  constructor(
    model: Model,
    runtime: ModelRuntime,
    manager: SessionManager,
    allTools: AgentTool[],
    activeTools: AgentTool[],
    systemPrompt: string,
    thinkingLevel: ThinkingLevel,
    resources?: {
      loader: ResourceLoader;
      buildContext?: () => SystemContext;
      settingsManager?: SettingsManager;
    },
    performanceTotals?: ModelPerformanceTotals,
    extensions: {
      compactReminders?: (toolNames: readonly string[]) => string[];
      fileReadState?: FileReadState;
      modelRequestOptions?: () => SimpleStreamOptions;
      onCompaction?: (
        phase: "before" | "after",
        context: { manual: boolean; instructions: string },
        signal?: AbortSignal,
      ) => Promise<void>;
      beforeModelRequest?: (model: Model, context: import("@zpi-dev/ai").Context) => void;
      commands?: readonly PluginCommand[];
      hooks?: readonly (HookRegistration & { pluginId?: string })[];
    } = {},
  ) {
    this.modelRequestOptions = extensions.modelRequestOptions;
    this.compactReminders = extensions.compactReminders;
    this.fileReadState = extensions.fileReadState;
    this.onCompaction = extensions.onCompaction;
    this.pluginCommands = structuredClone(extensions.commands ?? []);
    this.hooks = new SessionHooks(
      {
        sessionId: manager.getSessionId(),
        cwd: manager.getCwd(),
        source: manager.buildSessionContext().messages.some((m) => m.role === "user") ? "resume" : "startup",
      },
      extensions.hooks ?? [],
      (execution) => this.notify({ type: "hook_execution", execution }),
    );
    this.performance = new SessionPerformance(
      (performance, totals) => this.notify({ type: "model_performance", performance, totals }),
      performanceTotals,
    );
    this.manager = manager;
    this.runtime = runtime;
    this.resources = resources;
    this.settingsManager = resources?.settingsManager ?? SettingsManager.inMemory();
    this.allTools = new Map(allTools.map((t) => [t.name, t]));
    for (const message of initialSystemMessages(
      manager,
      activeTools,
      systemPrompt,
      resources?.buildContext?.(),
    ))
      manager.appendMessage(message);
    this.lastAssistantCompletedAtMs = manager
      .buildSessionContext()
      .messages.findLast(
        (message) =>
          message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted",
      )?.timestamp;
    this.agent = new Agent({
      initialState: {
        model,
        thinkingLevel,
        messages: manager.buildSessionContext().messages,
        tools: activeTools,
      },
      streamFn: async (m, c, o) => {
        c = await this.manager.prepareRequest(m, c);
        o?.signal?.throwIfAborted();
        extensions.beforeModelRequest?.(m, c);
        o?.signal?.throwIfAborted();
        await this.manager.beginAssistantStep(emptyAssistant(m));
        o?.signal?.throwIfAborted();
        return this.streamWithRecovery(m, c, o);
      },
      transformContext: async (messages, signal) => {
        const config = this.settingsManager.getMicrocompactSettings();
        const settings = this.settingsManager.getCompactionSettings(this.model);
        const projected = messages.map((message) => this.microcompactProjection.get(message) ?? message);
        const result = maybeMicrocompact({
          messages: projected,
          config: {
            ...config,
            thresholdTokens:
              config.thresholdTokens ??
              buildDefaultMicrocompactThreshold(compactThreshold(this.model.contextWindow, settings)),
          },
          lastAssistantCompletedAtMs: this.lastAssistantCompletedAtMs,
        });
        if (result.boundary) {
          for (const [index, message] of messages.entries())
            if (result.messages[index] !== message)
              this.microcompactProjection.set(message, result.messages[index]);
          await this.manager.appendEntryAsync({ type: "microcompact", data: result.boundary });
          this.notifyLastEntry();
        }
        const threshold = compactThreshold(this.model.contextWindow, settings);
        if (
          settings.enabled &&
          this.model.contextWindow > 0 &&
          this.contextSize(result.messages).tokens >= threshold &&
          (await this.tryAutoCompact(signal))
        ) {
          const replay = this.manager.buildSessionContext().messages;
          this.state.messages.splice(0, this.state.messages.length, ...replay);
          this.compactedDuringStep = true;
          return replay;
        }
        return result.messages;
      },
      prepareNextTurnWithContext: async (turn) => {
        if (turn.toolResults.length) {
          this.stepsSinceCompact++;
          this.stepsInTurn++;
        }
        const updated = await this.syncContext();
        const replace = this.compactedDuringStep || updated;
        this.compactedDuringStep = false;
        return replace
          ? { context: { ...turn.context, messages: this.manager.buildSessionContext().messages } }
          : undefined;
      },
      beforeToolCall: this.hooks.runner.hasToolHooks ? this.hooks.beforeToolCall : undefined,
      afterToolCall: this.hooks.runner.hasToolHooks ? this.hooks.afterToolCall : undefined,
      beforeStop: this.hooks.beforeStop,
      streamingToolExecution: this.hooks.runner.hasToolHooks ? "off" : "readOnly",
      toolExecution: "parallel",
      getSteeringMessages: () => this.takeSteering(),
      getSteeringSignal: () => this.steeringSignal,
      getRequestSelection: () => this.guidedRequest,
      getPendingMessages: () => [...this.hooks.drainMessages(), ...this.pendingMessages.splice(0)],
    });
    const streamingTools = new StreamingToolJournal(manager, () => this.notifyLastEntry());
    this.agent.subscribe(async (event) => {
      const owner = this.agent.signal;
      try {
        if (event.type === "tool_execution_start") this.performance.toolStart(event.toolCallId);
        if (event.type === "tool_execution_end") this.performance.toolEnd(event.toolCallId);
        await streamingTools.observe(event);
        // A streamed tool's storage acknowledgement may finish after the
        // cancellation drain. It no longer belongs to the current Agent run.
        if (this.agent.signal !== owner) return;
        if (
          event.type === "message_end" &&
          event.message.role === "assistant" &&
          !this.recoveredCalls.has(event.message)
        ) {
          if (!["error", "length"].includes(event.message.stopReason)) this.overflowRecoveryAttempted = false;
          if (event.message.stopReason !== "error") {
            this.notify({ type: "model_retry", status: null });
            this.retryAttempt = 0;
            this.recovery = undefined;
          }
        }
        if (event.type === "message_end") {
          if (event.message.role === "assistant" && !["error", "aborted"].includes(event.message.stopReason))
            this.lastAssistantCompletedAtMs = Date.now();
          await this.manager.appendEntryAsync({ type: "message", message: event.message });
          this.notifyLastEntry();
        }
      } catch (e) {
        if (this.agent.signal !== owner) throw e;
        this.fault = e instanceof Error ? e : new Error(String(e));
        this.agent.abort();
        throw this.fault;
      }
      const last = event.type === "agent_end" ? event.messages.at(-1) : undefined;
      this.notify(
        event.type === "agent_end"
          ? {
              ...event,
              willRetry: last?.role === "assistant" && this.retryPlan(last).kind === "retry",
            }
          : event,
      );
      // The guide is durable and visible even if the selected provider can no longer be configured.
      if (event.type === "message_end" && event.message.role === "user") {
        const select = this.guideSelections.get(event.message);
        this.guideSelections.delete(event.message);
        const selected = select?.(this.runtime);
        if (selected) {
          this.applyModel(selected.model, selected.thinkingLevel);
          this.guidedRequest = selected;
        }
      }
    });
    this.prepareResponsesSession();
  }
  private prepareResponsesSession(): void {
    clearTimeout(this.responsesWarmupTimer);
    this.responsesWarmupTimer = undefined;
    this.responsesWarmupController?.abort();
    this.responsesWarmupController = undefined;
    this.responsesSession?.dispose();
    this.responsesSession = undefined;
    if (!this.runtime.canUseResponsesSession(this.model)) return;
    const connection = new ResponsesSession({
      resolveProxy: this.runtime.responsesProxy,
      onDiagnostic: this.runtime.responsesDiagnosticObserver(this.model, this.sessionId),
    });
    this.responsesSession = connection;
    // Let callers finish selecting model + reasoning before capturing warmup parameters.
    this.responsesWarmupTimer = setTimeout(() => {
      this.responsesWarmupTimer = undefined;
      if (this.disposed || connection !== this.responsesSession) return;
      const controller = new AbortController();
      this.responsesWarmupController = controller;
      // Best effort, concurrent with resource loading/user input; never journaled or measured.
      void Promise.resolve()
        .then(() => {
          if (controller.signal.aborted || connection !== this.responsesSession) return;
          return this.runtime
            .streamSimple(
              this.model,
              { messages: this.messages },
              {
                sessionId: this.sessionId,
                responsesSession: connection,
                responsesWarmup: true,
                reasoning: this.thinkingLevel,
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
                streamFirstResponseTimeoutMs: 15_000,
                maxRetries: 0,
              },
            )
            .result();
        })
        .catch(() => {})
        .finally(() => {
          if (this.responsesWarmupController === controller) this.responsesWarmupController = undefined;
        });
    }, 0);
    this.responsesWarmupTimer.unref();
  }
  static async create(...args: ConstructorParameters<typeof AgentSession>): Promise<AgentSession> {
    const [, , manager, , activeTools, systemPrompt, , resources] = args;
    for (const message of initialSystemMessages(
      manager,
      activeTools,
      systemPrompt,
      resources?.buildContext?.(),
    ))
      await manager.appendEntryAsync({ type: "message", message });
    return new AgentSession(...args);
  }
  get state(): AgentState {
    return this.agent.state;
  }
  get messages(): AgentState["messages"] {
    return this.state.messages;
  }
  get model(): Model {
    return this.state.model;
  }
  get thinkingLevel(): ThinkingLevel {
    return this.state.thinkingLevel;
  }
  get isStreaming(): boolean {
    return this.active !== undefined;
  }
  get isIdle(): boolean {
    return !this.active;
  }
  isRunning(input: Promise<void>): boolean {
    return this.running === input;
  }
  get systemPrompt(): string {
    return this.state.systemPrompt;
  }
  getContextUsage(): ContextUsage {
    const entries = this.manager.getContextEntries();
    const estimate = this.contextSize(this.messages);
    const settings = this.settingsManager.getCompactionSettings(this.model);
    return {
      ...contextUsage(entries, this.model),
      estimatedTokens: estimate.tokens,
      estimateSource: estimate.anchored ? "server usage + local" : "local",
      compaction: {
        enabled: settings.enabled,
        reserveTokens: settings.reserveTokens,
        threshold: compactThreshold(this.model.contextWindow, settings),
        compacted: entries.some((entry) => entry.type === "compaction"),
      },
    };
  }
  listSkills(): SkillList {
    return this.resources?.loader.listSkills?.() ?? { skills: [], diagnostics: [] };
  }
  getResourceDiagnostics(): ResourceDiagnostic[] {
    return [
      ...(this.resources?.loader.getDiagnostics?.() ?? []),
      ...this.settingsManager.getErrors().map(({ path, error }) => ({ path, message: error.message })),
    ];
  }
  async loadSkill(name: string): Promise<LoadedSkill> {
    if (!this.resources?.loader.loadSkill) throw new Error(`Skill not found: ${name}`);
    return this.resources.loader.loadSkill(name);
  }
  async prepareInput(text: string, context: InputContext = {}): Promise<ParsedInput> {
    this.idleCheck();
    const parsed = parseInput(text);
    validateInputContext(parsed, context);
    if (parsed.kind === "prompt") {
      const invocation = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
      const command = invocation && this.pluginCommands.find((command) => command.name === invocation[1]);
      if (command)
        return {
          kind: "prompt",
          text: expandPluginCommand(command, invocation?.[2]?.trim() ?? "", this.manager.getCwd()),
        };
    }
    return parsed;
  }
  listCommands(): { name: string; description: string }[] {
    return listCommands(this.pluginCommands);
  }
  async submit(text: string): Promise<void> {
    return this.executeInput(await this.prepareInput(text));
  }
  // Return the original run promise so a borrowed session can distinguish
  // its input from a new one started inside a notification listener.
  executeInput(input: ParsedInput, context: InputContext = {}): Promise<void> {
    try {
      validateInputContext(input, context);
      if (input.kind === "compact") return this.compact(input.args);
      if (input.kind !== "prompt") throw new Error("Input must be prepared before execution");
      return this.prompt(withReferences(input.text, context.fileReferences), {
        images: context.images,
        ...(context.inputId ? { inputId: context.inputId } : {}),
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }
  private async syncContext(): Promise<boolean> {
    const current = this.resources?.buildContext?.();
    if (!current) return false;
    const update = contextUpdate(this.manager.buildSessionContext().messages, {
      "zpi.base": current.base,
      ...current.sections,
    });
    if (!update) return false;
    await this.manager.appendEntryAsync({ type: "message", message: update });
    this.notifyLastEntry();
    return true;
  }
  private async refreshInstructions(): Promise<void> {
    await this.resources?.loader.reload?.();

    if (await this.syncContext()) this.agent.state.messages = this.manager.buildSessionContext().messages;
  }
  private contextSize(messages: Message[]) {
    return compactUsage(messages, (message) => this.manager.precedesCompaction(message));
  }
  private async tryAutoCompact(signal?: AbortSignal, overflow?: string): Promise<boolean> {
    const trigger = overflow === undefined ? "auto" : "reactive";
    if (trigger === "auto" && this.compactFailures >= 3) return false;
    if (!compactGroups(this.manager.buildSessionContext().messages, trigger)) return false;
    const rapid = this.stepsSinceCompact < 3 ? this.rapidRefills + 1 : 0;
    if (rapid >= 3) throw new Error("上下文压缩后连续快速填满");
    try {
      await this.summarize(trigger, "", signal, overflow);
      this.compactFailures = 0;
      this.stepsSinceCompact = 0;
      this.rapidRefills = rapid;
      return true;
    } catch (error) {
      if (signal?.aborted || trigger === "reactive") throw error;
      this.compactFailures++;
      return false;
    }
  }
  private async checkCompaction(signal?: AbortSignal): Promise<boolean> {
    const message = this.messages.findLast((m) => m.role === "assistant");
    if (
      !this.settingsManager.getCompactionSettings(this.model).enabled ||
      !message ||
      this.overflowRecoveryAttempted ||
      message.provider !== this.model.provider ||
      message.model !== this.model.id ||
      message.stopReason !== "error" ||
      !isContextOverflowMessage(message, this.model.contextWindow)
    )
      return false;
    this.overflowRecoveryAttempted = true;
    if (!(await this.tryAutoCompact(signal, message.errorMessage ?? ""))) return false;
    this.state.messages = this.manager.buildSessionContext().messages;
    this.dropFailedAssistant();
    return true;
  }
  private dropFailedAssistant(): void {
    const index = this.messages.findLastIndex((message) => message.role !== "system");
    const last = this.messages[index];
    if (last?.role === "assistant" && ["error", "length"].includes(last.stopReason))
      this.state.messages = this.messages.filter((_, i) => i !== index);
  }
  private async waitForRetry(
    message: Extract<AgentState["messages"][number], { role: "assistant" }>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.steeringSignal.aborted || signal?.aborted) return false;
    const settings = this.settingsManager.getRetrySettings(this.model);
    const manualRetry = message.errorDetails?.code === "MODEL_REQUEST_RETRY";
    const now = Date.now();
    const startedAt = manualRetry ? now : (this.recovery?.startedAt ?? now);
    const plan = this.retryPlan(message, settings, startedAt, now);
    if (plan.kind !== "retry") {
      if (plan.kind === "overload_deadline") message.errorMessage = CHATGPT_OVERLOAD_RECOVERY_LIMIT_MESSAGE;
      return false;
    }
    this.recovery = { startedAt, deadlineMs: plan.deadlineMs };
    if (manualRetry) this.retryAttempt = 0;
    this.dropFailedAssistant();
    this.retryAttempt++;
    this.notify({
      type: "model_retry",
      status: {
        origin: manualRetry ? "manual" : "auto",
        attempt: this.retryAttempt,
        maxRetries: settings.maxRetries,
        retryDelayMs: plan.delayMs,
        errorStatus: message.errorDetails?.status ?? null,
        ...(plan.serverRetryAt !== undefined ? { serverRetryAt: plan.serverRetryAt } : {}),
      },
    });
    if (await this.waitForRetryDelay(plan.delayMs, signal, plan.serverRetryAt, this.steeringSignal)) {
      const startedAt = Date.now();
      const limit = settings.maxElapsedMs;
      this.recovery = { startedAt, deadlineMs: limit && limit > 0 ? startedAt + limit : undefined };
      this.retryAttempt = 1;
    }
    return true;
  }
  private waitForRetryDelay(
    delay: number,
    signal?: AbortSignal,
    serverRetryAt?: number,
    steering?: AbortSignal,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        steering?.removeEventListener("abort", wake);
        if (this.retryCurrentRequest === retryNow) this.retryCurrentRequest = undefined;
      };
      const retryNow = () => {
        cleanup();
        resolve(true);
        return true;
      };
      const abort = () => {
        cleanup();
        reject(new DOMException("Request aborted", "AbortError"));
      };
      const wake = () => {
        cleanup();
        resolve(false);
      };
      const timer = setTimeout(
        wake,
        serverRetryAt === undefined ? delay : Math.max(0, serverRetryAt - Date.now()),
      );
      this.retryCurrentRequest = retryNow;
      if (signal?.aborted) abort();
      else if (steering?.aborted) wake();
      else {
        signal?.addEventListener("abort", abort, { once: true });
        steering?.addEventListener("abort", wake, { once: true });
      }
    });
  }
  private retryPlan(
    message: Extract<AgentState["messages"][number], { role: "assistant" }>,
    settings = this.settingsManager.getRetrySettings(this.model),
    startedAt = this.recovery?.startedAt ?? Date.now(),
    now = Date.now(),
  ) {
    if (
      this.abortRequested ||
      (message.errorDetails?.code !== "MODEL_REQUEST_RETRY" &&
        isContextOverflowMessage(message, this.model.contextWindow))
    )
      return { kind: "stop" } as const;
    return assistantRetryPlan(message, settings, this.retryAttempt, startedAt, now);
  }
  /** Only the active model request or retry backoff can be retried; tools keep their lifecycle. */
  retryModelRequest(): boolean {
    if (this.abortRequested || this.disposed || !this.active) return false;
    if (!this.retryCurrentRequest?.()) return false;
    this.notify({
      type: "model_retry",
      status: {
        origin: "manual",
        attempt: 1,
        maxRetries: this.settingsManager.getRetrySettings().maxRetries,
        retryDelayMs: 0,
        errorStatus: null,
      },
    });
    return true;
  }
  private requestOptions(options: SimpleStreamOptions = {}): SimpleStreamOptions {
    const request = { ...options, ...this.modelRequestOptions?.(), signal: options.signal };
    const provider = this.settingsManager.getProviderRetrySettings();
    const idle = this.settingsManager.getHttpIdleTimeoutMs();
    const requestFetch = request.fetch ?? this.runtime.fetch;
    return {
      ...provider,
      ...request,
      timeoutMs: request.timeoutMs ?? provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
      streamIdleTimeoutMs: request.streamIdleTimeoutMs ?? this.settingsManager.getStreamIdleTimeoutMs(),
      streamFirstResponseTimeoutMs:
        request.streamFirstResponseTimeoutMs ?? this.settingsManager.getStreamFirstResponseTimeoutMs(),
      maxRetries: request.maxRetries ?? provider.maxRetries,
      maxRetryDelayMs: request.maxRetryDelayMs ?? provider.maxRetryDelayMs,
      fetch: withHttpIdleTimeout(requestFetch, idle),
    };
  }
  private alreadyCompacted(): boolean {
    const state = this.manager.getStateAt();
    return state.lastCompactionSeq > 0 && state.lastMessageSeq < state.lastCompactionSeq;
  }
  private async summarize(
    trigger: CompactTrigger,
    instructions: string,
    signal?: AbortSignal,
    initialOverflow?: string,
  ): Promise<void> {
    const manual = trigger === "manual";
    const id = randomUUID();
    const origin = manual ? "manual" : "auto";
    await this.manager.beginCompaction(id, trigger, this.stepsInTurn > 0);
    this.notify({ type: "compaction", id, status: "running", origin });
    try {
      await this.onCompaction?.("before", { manual, instructions }, signal);
      await this.summarizeContext(trigger, instructions, signal, initialOverflow);
    } catch (error) {
      await this.manager.failCompaction(id, error instanceof Error ? error.message : String(error));
      this.notify({
        type: "compaction",
        id,
        status: signal?.aborted ? "aborted" : "error",
        origin,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.notify({ type: "compaction", id, status: "completed", origin });
    try {
      await this.onCompaction?.("after", { manual, instructions }, signal);
    } catch (error) {
      this.notify({
        type: "command_result",
        message: `压缩已完成，PostCompact 钩子执行失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  private async summarizeContext(
    trigger: CompactTrigger,
    instructions: string,
    signal?: AbortSignal,
    initialOverflow?: string,
  ) {
    const messages = this.manager.buildSessionContext().messages;
    const selection = compactGroups(messages, trigger);
    const lastEntryId = this.manager.getLastEntry()?.id;
    if (!selection || !lastEntryId) throw new Error("没有可压缩的完整对话内容");
    const settings = this.settingsManager.getCompactionSettings(this.model);
    const options = this.requestOptions({
      sessionId: this.sessionId,
      signal,
      reasoning: this.thinkingLevel === "off" ? undefined : this.thinkingLevel,
      skipCacheWrite: true,
      maxTokens: Math.max(1, Math.min(this.model.maxTokens || Infinity, settings.reserveTokens)),
      onMediaProjection: this.runtime.mediaProjectionObserver(this.model, this.sessionId),
    });
    let attempt = 0;
    for (;;) {
      signal?.throwIfAborted();
      let result: Awaited<ReturnType<typeof summarizeActive>>;
      try {
        result = await summarizeActive({
          model: this.model,
          options,
          instructions,
          trigger,
          initialOverflow,
          tokensBefore: localCompactTokens(messages),
          lastEntryId,
          selection,
          request: (ctx, opts) =>
            retryAssistantCall(
              (deadline) =>
                this.requestCompactSummary(ctx, {
                  ...opts,
                  streamDeadlineMs: deadline ?? opts.streamDeadlineMs,
                }),
              this.settingsManager.getRetrySettings(this.model),
              signal,
              {
                onRetryScheduled: (attempt, maxRetries, retryDelayMs, _message, origin, serverRetryAt) =>
                  this.notify({
                    type: "model_retry",
                    status: { attempt, maxRetries, retryDelayMs, origin, errorStatus: null, serverRetryAt },
                  }),
                onRetryFinished: () => this.notify({ type: "model_retry", status: null }),
                waitBeforeRetry: (delay, signal, serverRetryAt) =>
                  this.waitForRetryDelay(delay, signal, serverRetryAt),
              },
            ),
        });
      } catch (error) {
        if (
          trigger === "auto" &&
          !signal?.aborted &&
          ++attempt < 3 &&
          error instanceof Error &&
          !isModelContextExceededError(error) &&
          !isModelMediaTooLargeError(error) &&
          (!("retryable" in error) || error.retryable !== false)
        )
          continue;
        throw error;
      }
      signal?.throwIfAborted();
      const canRead = this.state.tools.some((t) => t.name === "read") && !this.hooks.runner.hasToolHooks;
      const files = canRead
        ? await this.fileReadState?.compactFiles(this.manager.getCwd(), result.tail, signal)
        : undefined;
      const reminders = [
        ...(files?.reminders ?? []),
        ...(this.compactReminders?.(this.state.tools.map((t) => t.name)) ?? []),
        ...(await this.hooks.compactStart(signal)),
      ];
      if (reminders.length) result.details.reminders = reminders;
      result.details.trigger = trigger;
      result.details.postCompactTokenCount = calculateContextTokens(result.usage);
      if (this.resources?.buildContext) {
        await this.resources.loader.reload?.();
        await this.syncContext();
      }
      const snapshot = systemSnapshot(this.manager.buildSessionContext().messages, Date.now());
      result.details.truePostCompactTokenCount = localCompactTokens([
        snapshot.systemMessage,
        ...(result.details.prefixUsers ?? []),
        { role: "user", content: compactSummaryContent(result), timestamp: Date.now() },
        ...result.tail.filter((m) => m.role !== "system"),
        ...(snapshot.contextMessage ? [snapshot.contextMessage] : []),
        ...reminders.map((content) => ({ role: "user" as const, content, timestamp: Date.now() })),
      ]);
      if (trigger === "auto") {
        result.details.threshold = compactThreshold(this.model.contextWindow, settings);
        result.details.willRetriggerNextTurn =
          result.details.truePostCompactTokenCount >= result.details.threshold;
      }
      signal?.throwIfAborted();
      await this.manager.appendCompactionAsync(
        result.summary,
        result.firstKeptEntryId,
        result.tokensBefore,
        result.details,
        result.usage,
      );
      if (files) files.commit();
      else this.fileReadState?.clear();
      break;
    }
    this.notifyLastEntry();
    this.notify({
      type: "command_result",
      message: trigger === "manual" ? "上下文已压缩，完整历史已保留。" : "上下文接近容量，已自动压缩。",
    });
  }
  private async requestCompactSummary(context: TranscriptContext, options: SimpleStreamOptions) {
    const stream = this.measuredStream(this.model, context, { ...options, compactTransport: "stream" });
    let started = false;
    let committed = false;
    const textBlocks = new Set<number>();
    for await (const event of stream) {
      if (event.type === "start") started = true;
      if (event.type === "text_end") textBlocks.add(event.contentIndex);
      if (event.type === "text_end" || event.type === "thinking_end" || event.type === "toolcall_end")
        committed = true;
    }
    const response = await stream.result();
    if (response.stopReason !== "error") {
      if (started && this.runtime.supportsCompactJson(this.model))
        return {
          ...response,
          content: response.content.filter((p, i) => p.type !== "text" || textBlocks.has(i)),
        };
      return response;
    }
    const failure = Object.assign(new Error(response.errorMessage), response.errorDetails);
    if (committed) throw Object.assign(failure, { retryable: false });
    if (
      options.signal?.aborted ||
      isModelContextExceededError(failure) ||
      isModelMediaTooLargeError(failure) ||
      response.errorDetails?.code === "MODEL_REQUEST_RETRY" ||
      !this.runtime.supportsCompactJson(this.model) ||
      (!started && response.errorDetails?.status !== 404)
    )
      return response;
    return this.measuredStream(this.model, context, { ...options, compactTransport: "json" }).result();
  }
  private streamWithRecovery(model: Model, context: TranscriptContext, options: SimpleStreamOptions = {}) {
    // If input is already ready, generate directly instead of queueing a late warmup behind it.
    clearTimeout(this.responsesWarmupTimer);
    this.responsesWarmupTimer = undefined;
    const output = createAssistantMessageEventStream();
    let partial = emptyAssistant(model);
    void (async () => {
      const response = this.measuredStream(
        model,
        context,
        this.requestOptions({
          ...options,
          sessionId: this.sessionId,
          ...(this.responsesSession ? { responsesSession: this.responsesSession } : {}),
          streamDeadlineMs: options.streamDeadlineMs ?? this.recovery?.deadlineMs,
        }),
      );
      let started = false;
      for await (const event of response) {
        partial =
          event.type === "error" ? event.error : event.type === "done" ? event.message : event.partial;
        if (event.type === "start") {
          started = true;
          // The response stream is connected again; keep the retry budget until
          // the message succeeds, but stop showing the reconnect indicator now.
          if (this.retryAttempt > 0) this.notify({ type: "model_retry", status: null });
          output.push(event);
          continue;
        }
        if (
          event.type === "error" &&
          event.error.content.some((block) => block.type === "toolCall") &&
          (await this.waitForRetry(event.error, options.signal))
        ) {
          // Preserve the existing streamed-read recovery: drain completed calls once,
          // discard partial prose and continue with their paired results.
          const recovered = emptyAssistant(model);
          recovered.content = event.error.content.filter((block) => block.type === "toolCall");
          recovered.stopReason = "toolUse";
          this.recoveredCalls.add(recovered);
          if (!started) output.push({ type: "start", partial: recovered });
          output.push({ type: "reset", partial: recovered });
          output.end(recovered);
          return;
        }
        output.push(event);
      }
    })().catch((error: unknown) => {
      const result = partial;
      result.stopReason = options.signal?.aborted ? "aborted" : "error";
      result.errorMessage = error instanceof Error ? error.message : String(error);
      output.end(result);
    });
    return output;
  }
  private measuredStream(model: Model, context: TranscriptContext, options: SimpleStreamOptions) {
    const output = createAssistantMessageEventStream();
    const request = this.performance.request();
    const retry = new AbortController();
    const retryNow = () => {
      if (retry.signal.aborted || options.signal?.aborted) return false;
      retry.abort(new ModelRequestRetryError());
      return true;
    };
    this.retryCurrentRequest = retryNow;
    void (async () => {
      try {
        const response = this.runtime.streamSimple(model, context, {
          ...options,
          onPerformance: request.update,
          retrySignal: retry.signal,
          onModelWait: (status) => this.notify({ type: "model_wait", status }),
        });
        for await (const event of response) {
          if (event.type === "done" || event.type === "error") {
            if (this.retryCurrentRequest === retryNow) this.retryCurrentRequest = undefined;
            request.finish(
              event.type === "done" && event.reason !== "length" && !options.signal?.aborted,
              event.type === "done" ? event.message : event.error,
            );
          }
          output.push(event);
        }
      } catch (error) {
        const failure = emptyAssistant(model);
        failure.stopReason = options.signal?.aborted ? "aborted" : "error";
        failure.errorMessage = error instanceof Error ? error.message : String(error);
        output.end(failure);
      } finally {
        if (this.retryCurrentRequest === retryNow) this.retryCurrentRequest = undefined;
        request.finish(false);
      }
    })();
    return output;
  }
  compact(instructions = ""): Promise<void> {
    try {
      this.idleCheck();
      if (this.alreadyCompacted() || !compactGroups(this.manager.buildSessionContext().messages, "manual")) {
        this.notify({ type: "compaction", id: randomUUID(), status: "noop", origin: "manual" });
        this.notify({ type: "command_result", message: "上下文已是最新，无需压缩" });
        return Promise.resolve();
      }
    } catch (error) {
      return Promise.reject(error);
    }
    this.active = "compact";
    this.performance.begin();
    this.abortRequested = false;
    this.retryAttempt = 0;
    this.recovery = undefined;
    const controller = new AbortController();
    this.compactController = controller;
    this.running = (async () => {
      await this.resources?.loader.reload?.();
      await this.summarize("manual", instructions, controller.signal);
      this.state.messages = this.manager.buildSessionContext().messages;
    })().finally(() => {
      this.performance.settle();
      this.compactController = undefined;
      this.retryCurrentRequest = undefined;
      this.notify({ type: "model_retry", status: null });
      this.notify({ type: "model_wait", status: null });
      this.active = undefined;
      this.running = undefined;
      this.notify({ type: "agent_settled" });
    });
    return this.running;
  }
  get sessionId(): string {
    return this.manager.getSessionId();
  }
  get sessionFile(): string | undefined {
    return this.manager.getSessionFile();
  }
  get sessionName(): string | undefined {
    return this.manager.getCurrentState().name;
  }
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(event: AgentSessionEvent): void {
    for (const l of this.listeners) {
      try {
        const result: unknown = l(event);
        if (result instanceof Promise) void result.catch(() => {});
      } catch {
        /* Notification listeners cannot control persistence or settlement. */
      }
    }
  }
  private notifyLastEntry(): void {
    const entry = this.manager.getLastEntry();
    if (entry) this.notify({ type: "entry_appended", entry });
  }
  private idleCheck(): void {
    if (this.disposed) throw new Error("Session disposed");
    if (this.fault) throw this.fault;
    if (this.active) throw new Error("Session busy");
  }
  prompt(text: string, options: { images?: ImageContent[]; inputId?: string } = {}): Promise<void> {
    try {
      this.idleCheck();
      assertSupportedOptions(options, ["images", "inputId"], "Session.prompt");
      this.validateImages(options.images);
    } catch (e) {
      return Promise.reject(e);
    }
    const input: import("@zpi-dev/ai").UserMessage = {
      role: "user",
      content: options.images?.length ? [{ type: "text", text }, ...options.images] : text,
      timestamp: Date.now(),
      ...(options.inputId ? { inputId: options.inputId } : {}),
    };
    this.active = "prompt";
    if (input.inputId) this.activeInputIds.add(input.inputId);
    this.hooks.beginRun();
    this.performance.begin();
    this.abortRequested = false;
    this.overflowRecoveryAttempted = false;
    this.retryAttempt = 0;
    this.recovery = undefined;
    this.compactController = new AbortController();
    this.running = Promise.resolve()
      .then(async () => {
        if (input.inputId) this.manager.admitInput(input, "startNow");
        if (this.abortRequested) return;
        const signal = this.compactController?.signal;
        const hookMessages = await this.hooks.preparePrompt(text, signal);
        if (signal?.aborted) return;
        await this.refreshInstructions();
        if (signal?.aborted) return;
        this.stepsInTurn = 0;
        this.rapidRefills = 0;
        this.stepsSinceCompact = Infinity;
        this.compactedDuringStep = false;
        if (signal?.aborted) return;
        await this.agent.prompt([...hookMessages, input]);
        while (!signal?.aborted) {
          const last = this.messages.findLast((message) => message.role === "assistant");
          const retry = last?.role === "assistant" && (await this.waitForRetry(last, signal));
          // Stop may arrive after backoff resolves but before we resume. A new
          // Agent run has its own controller, so check before consuming input.
          if (signal?.aborted) break;
          // 失败请求已结束，重试必须先接入待引导输入，不能一直用旧上下文重试。
          if (this.steering.length) {
            await this.agent.prompt(this.takeSteering());
            continue;
          }
          if (retry) {
            await this.agent.continue();
            continue;
          }
          const compacted = await this.checkCompaction(signal);
          if (signal?.aborted) break;
          if (this.steering.length) {
            await this.agent.prompt(this.takeSteering());
            continue;
          }
          if (this.pendingMessages.some((message) => this.queuedFollowUps.has(message))) {
            await this.agent.prompt(this.pendingMessages.splice(0));
            continue;
          }
          if (!compacted) break;
          await this.agent.continue();
        }
      })
      .catch((error) => {
        if (!this.abortRequested) throw error;
      })
      .finally(() => {
        this.performance.settle();
        this.compactController = undefined;
        this.notify({ type: "model_retry", status: null });
        this.notify({ type: "model_wait", status: null });
        this.retryCurrentRequest = undefined;
        this.active = undefined;
        this.running = undefined;
        this.activeInputIds.clear();
        const unconsumed = [input, ...this.steering, ...this.pendingMessages].flatMap((message) =>
          message.inputId && !this.inboxInputs.has(message) ? [message.inputId] : [],
        );
        this.steering = [];
        this.steeringController = new AbortController();
        this.guidedRequest = undefined;
        this.pendingMessages = [];
        this.manager.settleInputs(
          unconsumed,
          this.abortRequested ? "cancelled" : "discarded",
          this.abortRequested ? "turn_cancelled" : "turn_ended",
        );
        this.notify({ type: "agent_settled" });
      });
    return this.running;
  }
  get steeringSignal(): AbortSignal {
    return this.steeringController.signal;
  }
  private takeSteering(): UserMessage[] {
    const batch = this.steering.splice(0);
    if (this.steeringSignal.aborted) {
      this.steeringController = new AbortController();
      if (this.retryAttempt) {
        this.retryAttempt = 0;
        this.recovery = undefined;
        this.notify({ type: "model_retry", status: null });
      }
    }
    // All guides are delivered in order. Only the last user selection configures the next request.
    const lastIntent = batch.findLast((message) => this.guideSelections.has(message));
    const selection = lastIntent && this.guideSelections.get(lastIntent);
    const lastMessage = batch.at(-1);
    if (selection && lastMessage) {
      for (const message of batch) this.guideSelections.delete(message);
      this.guideSelections.set(lastMessage, selection);
    }
    return batch;
  }
  /** User guidance interrupts generation. Queue-only messages and inbox notifications wait for a boundary. */
  steer(
    text: string,
    options: {
      queueOnly?: boolean;
      /** The caller owns admission and retains undelivered input when this generation ends. */
      fromInbox?: boolean;
      inputId?: string;
      userGuide?: UserGuide;
      selectForNextRequest?: GuideSelection;
      images?: ImageContent[];
      fileReferences?: string[];
    } = {},
  ): boolean {
    this.validateImages(options.images);
    if (
      (!text.trim() && !options.images?.length && !options.fileReferences?.length) ||
      (!options.queueOnly && text.length > 100000)
    )
      throw new Error("Invalid steering input");
    if (this.active !== "prompt" || this.disposed || this.abortRequested) return false;
    // Desktop may have admitted this ID before dispatch. Only reject an ID
    // already accepted by this run, even after its message left the queue.
    const inputId = options.inputId ?? randomUUID();
    if (this.activeInputIds.has(inputId)) return false;
    const message: import("@zpi-dev/ai").UserMessage = {
      role: "user",
      content: options.images?.length
        ? [{ type: "text", text: withReferences(text, options.fileReferences) }, ...options.images]
        : withReferences(text, options.fileReferences),
      timestamp: Date.now(),
      inputId,
      ...(options.userGuide ? { userGuide: options.userGuide } : {}),
    };
    if (options.fromInbox) this.inboxInputs.add(message);
    else {
      this.manager.admitInput(message, options.queueOnly ? "queue" : "guide");
      // An identified queue command schedules a follow-up turn. Opportunistic mail
      // supplied to steer(queueOnly) is consumed only if the current turn continues.
      if (options.queueOnly && options.inputId) this.queuedFollowUps.add(message);
    }
    this.activeInputIds.add(inputId);
    if (!options.queueOnly && options.selectForNextRequest)
      this.guideSelections.set(message, options.selectForNextRequest);
    (options.queueOnly ? this.pendingMessages : this.steering).push(message);
    if (!options.queueOnly && (!options.fromInbox || options.userGuide))
      this.steeringController.abort(new DOMException("User guidance received", "AbortError"));
    return true;
  }
  async abort(reason?: unknown): Promise<void> {
    this.abortRequested = true;
    this.compactController?.abort(reason);
    this.agent.abort(reason);
    await this.running;
  }
  async waitForIdle(): Promise<void> {
    await this.running;
  }
  dispose(): void {
    clearTimeout(this.responsesWarmupTimer);
    this.responsesWarmupController?.abort();
    this.responsesSession?.dispose();
    this.performance.dispose();
    this.disposed = true;
    this.compactController?.abort();
    this.agent.abort();
    this.listeners.clear();
  }
  getToolDefinitions(): AgentTool[] {
    return [...this.allTools.values()];
  }
  validateImages(images?: ImageContent[]): void {
    if (this.model.input.includes("image")) return;
    if (
      images?.length ||
      this.messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c) => c.type === "image"),
      )
    )
      throw new Error(
        "configuration: 当前模型不支持图片；请选择图片模型或移除新附件（有效历史中的图片也需图片模型）",
      );
  }
  getActiveToolNames(): string[] {
    return this.state.tools.map((t) => t.name);
  }
  setActiveToolsByName(names: string[]): void {
    this.idleCheck();
    this.state.tools = names.map((n) => {
      const t = this.allTools.get(n);
      if (!t) throw new Error(`Unknown tool ${n}`);
      return t;
    });
  }
  async setModel(model: Model): Promise<void> {
    this.idleCheck();
    this.applyModel(model, clampThinkingLevel(model, this.thinkingLevel));
  }
  private applyModel(model: Model, thinkingLevel: ThinkingLevel): void {
    const changed =
      model.provider !== this.model.provider ||
      model.id !== this.model.id ||
      model.api !== this.model.api ||
      model.baseUrl !== this.model.baseUrl ||
      model.auth !== this.model.auth;
    if (model.provider !== this.model.provider || model.id !== this.model.id) {
      if (this.manager.appendModelChange(model.provider, model.id)) this.notifyLastEntry();
    }
    this.state.model = model;
    if (thinkingLevel !== this.thinkingLevel) this.applyThinkingLevel(thinkingLevel);
    if (changed) this.prepareResponsesSession();
  }
  setThinkingLevel(thinkingLevel: ThinkingLevel): void {
    this.idleCheck();
    this.applyThinkingLevel(thinkingLevel);
  }
  private applyThinkingLevel(thinkingLevel: ThinkingLevel): void {
    const changed = thinkingLevel !== this.thinkingLevel;
    const entryId = this.manager.appendThinkingLevelChange(thinkingLevel);
    this.state.thinkingLevel = thinkingLevel;
    if (entryId) this.notifyLastEntry();
    this.notify({ type: "thinking_level_changed", thinkingLevel });
    if (changed && (this.responsesWarmupTimer || this.responsesWarmupController))
      this.prepareResponsesSession();
  }
  setSessionName(name: string): void {
    this.idleCheck();
    if (this.manager.appendSessionInfo(name)) this.notifyLastEntry();
    this.notify({ type: "session_info_changed", name });
  }
}

function initialSystemMessages(
  manager: SessionManager,
  activeTools: AgentTool[],
  systemPrompt: string,
  context?: SystemContext,
): Extract<Message, { role: "system" }>[] {
  const messages: Extract<Message, { role: "system" }>[] = [];
  const restored = manager.buildSessionContext();
  // Restored plugin readers may not be prepared until the prompt hooks run.
  // Keep the last effective state until that boundary instead of withdrawing it at startup.
  if (restored.messages.some((m) => m.role === "system")) return messages;
  messages.push({
    role: "system",
    content: "",
    sections: { "zpi.base": systemPrompt },
    toolsAdded: activeTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
    timestamp: Date.now(),
  });
  if (context) {
    const update = contextUpdate([...restored.messages, ...messages], {
      "zpi.base": context.base,
      ...context.sections,
    });
    if (update) messages.push(update);
  }
  return messages;
}
