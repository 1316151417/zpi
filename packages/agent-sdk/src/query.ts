import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  type AssistantMessage,
  abortable,
  assertSupportedOptions,
  clampThinkingLevel,
  contentText,
  type ImageContent,
} from "@zpi-dev/ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  buildSystemContext,
  type CreateAgentSessionOptions,
  createAgentSession,
  type ModelRuntime,
  type ResourceLoader,
  type SessionManager,
  type SessionPlugin,
  SettingsManager,
  type ToolContext,
  type ToolDefinition,
} from "@zpi-dev/coding-agent";
import { bindExternalPlugin, importLocalPlugin } from "@zpi-dev/plugin-compat";
import { type TObject, Type } from "typebox";
import { Check } from "typebox/value";
import { version as sdkVersion } from "../package.json";
import { Accounting } from "./accounting.ts";
import { defineTool } from "./define-tool.ts";
import { coreHooks, lifecycleHook } from "./hooks.ts";
import { assistantMessage, emptyUsage, messageText, stableUuid, userMessage } from "./messages.ts";
import { matchesRule, permissionHooks, permissionRules } from "./permissions.ts";
import { pluginAgents, resourcesFor } from "./resources.ts";
import { runtimeFor, selectModel, thinkingLevel } from "./runtime.ts";
import { TranscriptMirror, validateId } from "./session-store.ts";
import {
  agentDirectory,
  type ChildSession,
  type OpenedSession,
  openSession,
  rewindFiles,
} from "./sessions.ts";
import { type TaskEvent, Tasks } from "./tasks.ts";
import { canonicalTools } from "./tools.ts";
import type {
  Options,
  Query,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKPermissionDenial,
  SDKResultMessage,
  SDKUserMessage,
} from "./types.ts";
import { validateOptions } from "./validation.ts";

export interface QueryParams {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}
const allowedOptions = [
  "cwd",
  "model",
  "abortController",
  "env",
  "tools",
  "allowedTools",
  "disallowedTools",
  "canUseTool",
  "systemPrompt",
  "thinking",
  "effort",
  "maxThinkingTokens",
  "maxTurns",
  "maxBudgetUsd",
  "includePartialMessages",
  "forwardSubagentText",
  "includeHookEvents",
  "hooks",
  "persistSession",
  "sessionStore",
  "sessionStoreFlush",
  "loadTimeoutMs",
  "resume",
  "continue",
  "forkSession",
  "resumeSessionAt",
  "sessionId",
  "title",
  "outputFormat",
  "agents",
  "agent",
  "plugins",
  "skills",
  "settingSources",
  "enableFileCheckpointing",
  "zpi",
];
export function query(params: QueryParams): Query {
  return new AgentQuery(params);
}

function agentSkills(requested: string[], allowed: Options["skills"]) {
  return Array.isArray(allowed) ? requested.filter((name) => allowed.includes(name)) : requested;
}

function thinkingBudget(options: Options) {
  return (
    options.maxThinkingTokens ??
    (options.thinking?.type === "enabled" ? options.thinking.budgetTokens : undefined)
  );
}

function checkThinkingBudget(
  model: AgentSession["model"],
  level: AgentSession["thinkingLevel"],
  budget: number,
) {
  // Adaptive and explicitly mapped reasoning settings own their request parameters.
  if (
    model.api !== "anthropic-messages" ||
    level === "off" ||
    model.compat?.forceAdaptiveThinking ||
    model.reasoningConfig ||
    typeof model.thinkingLevelMap?.[level] === "object"
  )
    throw new Error(`maxThinkingTokens is not supported by ${model.provider}/${model.id} (${model.api})`);
  // The Messages adapter rounds smaller positive values up, past the caller's cap.
  if (budget < 1024) throw new Error("maxThinkingTokens must be 0 or at least 1024");
}

class AgentQuery implements Query {
  readonly [Symbol.toStringTag] = "AsyncGenerator";
  private options: Options;
  private prompt: QueryParams["prompt"];
  private controller: AbortController;
  private session?: AgentSession;
  private manager?: SessionManager;
  private runtime?: ModelRuntime;
  private apiKeySource: "user" | "env" = "env";
  private loader?: ResourceLoader;
  private initialized?: Promise<void>;
  private producing?: Promise<void>;
  private output: SDKMessage[] = [];
  private requests: Promise<unknown> = Promise.resolve();
  private wake?: () => void;
  private done = false;
  private closed = false;
  private error?: unknown;
  private interrupted = false;
  private owns = true;
  private hostRun?: Promise<void>;
  private assistant?: AssistantMessage;
  private tasks = new Tasks((event) => this.taskEvent(event));
  private opened?: OpenedSession;
  private mirror?: TranscriptMirror;
  private childRecord?: ChildSession;
  private unsubscribeTasks?: () => void;
  private hostTaskTerminal = new Set<string>();
  private accounting: Accounting;
  private permissionFailure?: Error;
  private denials: SDKPermissionDenial[] = [];
  private turns = 0;
  private limit?: Exclude<SDKResultMessage["subtype"], "success">;
  private assistantId?: string;
  private unsubscribe?: () => void;
  private abortListener: () => void;
  constructor(params: QueryParams, childRecord?: ChildSession, budget?: { cost: number }) {
    this.childRecord = childRecord;
    this.accounting = new Accounting(budget);
    assertSupportedOptions(params, ["prompt", "options"], "query");
    this.options = { ...params.options };
    assertSupportedOptions(
      this.options,
      allowedOptions,
      "Agent SDK Options (permissionMode, MCP, LSP and UI are not supported)",
    );
    validateOptions(this.options);
    if (typeof params.prompt !== "string" && typeof params.prompt?.[Symbol.asyncIterator] !== "function")
      throw new Error("prompt must be a string or AsyncIterable<SDKUserMessage>");
    for (const key of ["maxTurns", "maxBudgetUsd"] as const)
      if (
        this.options[key] !== undefined &&
        (!Number.isFinite(this.options[key]) ||
          Number(this.options[key]) <= 0 ||
          (key === "maxTurns" && !Number.isSafeInteger(this.options[key])))
      )
        throw new Error(`Invalid ${key}`);
    if (this.options.skills !== undefined) {
      if (
        this.options.skills !== "all" &&
        (!Array.isArray(this.options.skills) ||
          this.options.skills.some(
            (name) => typeof name !== "string" || !/^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?$/.test(name),
          ))
      )
        throw new Error("skills must contain exact skill names");
      this.options.allowedTools = [...(this.options.allowedTools ?? []), "Skill"];
    }
    permissionRules(this.options.allowedTools);
    permissionRules(this.options.disallowedTools);
    this.prompt = params.prompt;
    this.controller = this.options.abortController ?? new AbortController();
    this.abortListener = () => {
      void this.cleanupStep(() => this.abortCurrentInput());
      this.wake?.();
    };
    this.controller.signal.addEventListener("abort", this.abortListener);
  }
  private push(message: SDKMessage): void {
    if (this.closed) return;
    if (this.output.length >= 4096) {
      this.error = new Error("SDK consumer did not drain the message stream (4096 pending messages)");
      this.controller.abort();
      return;
    }
    this.output.push(message);
    this.wake?.();
    this.wake = undefined;
  }
  private initialize(): Promise<void> {
    this.initialized ??= this.initializeSession();
    return this.initialized;
  }
  private async initializeSession(): Promise<void> {
    const options = this.options,
      cwd = resolve(options.cwd ?? process.cwd());
    this.controller.signal.throwIfAborted();
    if (options.zpi?.session) {
      if (!options.zpi.sessionManager || !options.zpi.modelRuntime)
        throw new Error("A host-owned session requires sessionManager and modelRuntime");
      if (options.zpi.session.sessionId !== options.zpi.sessionManager.getSessionId())
        throw new Error("Host session and sessionManager identities do not match");
      if (thinkingBudget(options) !== undefined)
        throw new Error("Configure maxThinkingTokens when creating a host-owned SDK session");
      if (
        options.hooks ||
        options.allowedTools ||
        options.disallowedTools ||
        options.canUseTool ||
        options.tools ||
        options.maxTurns ||
        options.maxBudgetUsd
      )
        throw new Error("Configure tool/loop policy when creating a host-owned SDK session");
      this.owns = false;
      this.session = options.zpi.session;
      this.manager = options.zpi.sessionManager;
      this.runtime = options.zpi.modelRuntime;
    } else {
      this.runtime = await runtimeFor(options);
      const model = await selectModel(this.runtime, options.model);
      this.opened = await openSession(options, cwd, this.childRecord, this.controller.signal);
      this.manager = this.opened.manager;
      this.accounting.restore(this.manager.getEntries(), this.runtime);
      if (options.sessionStore && this.opened.key) {
        this.mirror = new TranscriptMirror(
          options.sessionStore,
          this.opened.key,
          options.sessionStoreFlush ?? "batched",
          (message) => this.push(message),
        );
        this.mirror.attach(this.manager);
      }
      if (options.title && !this.manager.getEntries().some((entry) => entry.type === "session_info"))
        this.manager.appendSessionInfo(options.title);
      const directory = agentDirectory(options.zpi),
        cache = join(directory, "plugins");
      const imported: SessionPlugin[] = [];
      const agents = { ...options.agents };
      for (const plugin of options.plugins ?? []) {
        if (plugin.type !== "local") throw new Error("Only local plugins are supported");
        const snapshot = await importLocalPlugin(resolve(cwd, plugin.path), cache);
        Object.assign(agents, pluginAgents(snapshot));
        imported.push(
          bindExternalPlugin(snapshot, {
            storage: cache,
            transcriptPath: this.manager.getSessionFile(),
            env: options.env,
          }),
        );
      }
      options.agents = { ...agents, ...options.agents };
      if (options.agent && !Object.hasOwn(options.agents, options.agent))
        throw new Error(`Unknown agent: ${options.agent}`);
      const primary = options.agent ? options.agents[options.agent] : undefined;
      const callerSkills = options.skills;
      // Explicit agent tools replace the default selection. Both sets of deny rules still apply.
      const selection = primary?.tools ?? (Array.isArray(options.tools) ? options.tools : undefined);
      if (primary) {
        options.disallowedTools = [...(options.disallowedTools ?? []), ...(primary.disallowedTools ?? [])];
        if (primary.maxTurns !== undefined)
          options.maxTurns = Math.min(options.maxTurns ?? primary.maxTurns, primary.maxTurns);
        if (primary.skills) options.skills = agentSkills(primary.skills, callerSkills);
        options.effort ??= primary.effort;
      }
      const selectedSkills = Array.isArray(options.skills) ? new Set(options.skills) : undefined;
      const plugins = [...(options.zpi?.plugins ?? []), ...imported].map((plugin) =>
        selectedSkills && plugin.skills
          ? { ...plugin, skills: plugin.skills.filter((skill) => selectedSkills.has(skill.name)) }
          : plugin,
      );
      const context = (): ToolContext => {
        if (!this.session || !this.manager) throw new Error("Session is not initialized");
        return {
          cwd,
          model: this.session.model,
          thinkingLevel: this.session.thinkingLevel,
          sessionManager: this.manager,
          isIdle: () => this.session?.isIdle ?? true,
          getSystemPrompt: () => this.session?.systemPrompt ?? "",
          getToolNames: () => this.session?.state.tools.map((tool) => tool.name) ?? [],
        };
      };
      const outputDir = this.manager.getToolOutputDirectory(directory);
      const prepareTools = (loader: ResourceLoader) => {
        this.loader = loader;
        const tools: ToolDefinition[] = [
          ...(selection?.length === 0 ? [] : canonicalTools(cwd, outputDir, context, options, this.tasks)),
          ...(options.zpi?.customTools ?? []),
        ];
        if (this.loader.listSkills?.().skills.length)
          tools.push(
            defineTool({
              name: "Skill",
              description: "Load a skill by name and follow its instructions.",
              parameters: Type.Object({ skill: Type.String(), args: Type.Optional(Type.String()) }),
              execute: async (input) => {
                const skill = await this.loader?.loadSkill?.(input.skill);
                if (!skill) throw new Error("Unknown skill");
                return `${skill.body}\n\nSkill directory: ${skill.baseDir}\nArguments: ${input.args ?? ""}`;
              },
            }),
          );
        if (Object.keys(options.agents ?? {}).length) tools.push(this.agentTool(callerSkills));
        const declared = [
          ...tools.map((tool) => tool.name),
          ...plugins.flatMap((plugin) => (plugin.tools ?? []).map((tool) => tool.name)),
        ];
        const disabled = new Set(
          permissionRules(options.disallowedTools)
            .filter((rule) => rule.argument === undefined)
            .flatMap((rule) => declared.filter((name) => matchesRule(rule, name, {}, cwd))),
        );
        const names = (selection ?? declared).filter((name) => !disabled.has(name));
        return { customTools: tools, tools: names };
      };
      const systemPrompt: Exclude<CreateAgentSessionOptions["systemPrompt"], string | undefined> = () => {
        const value = options.systemPrompt;
        return (
          primary?.prompt ??
          (typeof value === "string"
            ? value
            : Array.isArray(value)
              ? value.join("\n\n")
              : value?.type === "custom"
                ? [value.prompt].flat().join("\n\n")
                : value?.type === "preset"
                  ? buildSystemContext({ cwd, tools: [] }).base
                  : "You are a helpful assistant.")
        );
      };
      const customInstructions = () => {
        const value = options.systemPrompt;
        return [
          typeof value === "object" && !Array.isArray(value) && value.type === "preset"
            ? value.append
            : undefined,
          ...(Object.keys(options.agents ?? {}).length
            ? [
                `Available agents:\n${Object.entries(options.agents ?? {})
                  .map(([name, agent]) => `${name}: ${agent.description}`)
                  .join("\n")}`,
              ]
            : []),
          ...(options.outputFormat
            ? [`Return only JSON satisfying this schema: ${JSON.stringify(options.outputFormat.schema)}`]
            : []),
        ].filter((part): part is string => typeof part === "string" && !!part);
      };
      const hooks = [
        ...coreHooks(options, this.manager.getSessionFile() ?? ""),
        ...permissionHooks(
          options,
          this.denials,
          () => {
            this.interrupted = true;
            void this.session?.abort();
          },
          (error) => {
            this.permissionFailure = error;
            this.controller.abort(error);
          },
        ),
      ];
      const created = await createAgentSession({
        cwd,
        agentDir: directory,
        modelRuntime: this.runtime,
        model:
          primary?.model && primary.model !== "inherit"
            ? await selectModel(this.runtime, primary.model)
            : model,
        thinkingLevel: thinkingLevel(options),
        modelRequestOptions: () => {
          const request =
            typeof this.options.zpi?.requestOptions === "function"
              ? this.options.zpi.requestOptions()
              : this.options.zpi?.requestOptions;
          const budget = thinkingBudget(this.options);
          if (budget && this.session?.model.api === "anthropic-messages")
            checkThinkingBudget(this.session.model, this.session.thinkingLevel, budget);
          return budget && budget > 0
            ? {
                ...request,
                thinkingBudgets: {
                  minimal: budget,
                  low: budget,
                  medium: budget,
                  high: budget,
                  xhigh: budget,
                  max: budget,
                },
              }
            : (request ?? {});
        },
        onCompaction: (phase, data, signal) =>
          this.lifecycle(
            phase === "before" ? "PreCompact" : "PostCompact",
            {
              session_id: this.manager?.getSessionId() ?? "",
              transcript_path: this.manager?.getDatabasePath() ?? this.manager?.getSessionFile() ?? "",
              session_locator: this.manager?.getSessionFile(),
              cwd,
              trigger: data.manual ? "manual" : "auto",
              custom_instructions: data.instructions ?? "",
            },
            signal ?? this.controller.signal,
          ),
        sessionManager: this.manager,
        settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
        resourceLoader: resourcesFor(options, cwd, selectedSkills),
        systemPrompt,
        customInstructions,
        plugins,
        prepareTools,
        noTools: "builtin",
        hooks,
        beforeModelRequest: () => {
          if (
            (options.maxTurns !== undefined && this.turns >= options.maxTurns) ||
            (options.maxBudgetUsd !== undefined && this.accounting.queryCost >= options.maxBudgetUsd)
          ) {
            this.limit =
              options.maxTurns !== undefined && this.turns >= options.maxTurns
                ? "error_max_turns"
                : "error_max_budget_usd";
            this.controller.abort(new Error(this.limit));
            throw new Error(this.limit);
          }
          this.turns++;
        },
      });
      this.session = created.session;
    }
    if (this.owns) this.unsubscribe = this.session.subscribe((event) => this.observe(event));
    const { modelRuntime, providers } = options.zpi ?? {};
    this.apiKeySource =
      modelRuntime || (providers && Object.hasOwn(providers, this.session.model.provider)) ? "user" : "env";
    this.push({
      type: "system",
      subtype: "init",
      uuid: randomUUID(),
      session_id: this.session.sessionId,
      cwd: this.manager.getCwd(),
      model: this.session.model.id,
      tools: this.session.state.tools.map((tool) => tool.name),
      apiKeySource: this.apiKeySource,
      claude_code_version: `zpi/${sdkVersion}`,
      mcp_servers: [],
      slash_commands: this.session.listCommands().map((command) => command.name),
      output_style: "default",
      skills: this.loader?.listSkills?.().skills.map((skill) => skill.name) ?? [],
      plugins: (options.plugins ?? []).map((plugin) => ({ name: plugin.path, path: plugin.path })),
      agents: Object.keys(options.agents ?? {}),
      capabilities: ["zpi_sdk_v1"],
    });
    if (!this.owns && options.zpi?.taskControl?.subscribe)
      this.unsubscribeTasks = options.zpi.taskControl.subscribe(this.session.sessionId, (message) => {
        const key = `${message.task_id}:${message.run_id ?? ""}`;
        if (message.session_id !== this.session?.sessionId || this.hostTaskTerminal.has(key)) return;
        if (message.subtype === "task_notification") this.hostTaskTerminal.add(key);
        this.push(message);
      });
  }
  private observe(event: AgentSessionEvent): void {
    if (!this.session || !this.manager) return;
    const sessionId = this.session.sessionId;
    const stream = (value: SDKPartialAssistantMessage["event"]) => {
      if (this.options.includePartialMessages)
        this.push({
          type: "stream_event",
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          event: value,
        });
    };
    if (event.type === "message_start" && event.message.role === "assistant") {
      if (!this.owns) this.turns++;
      if (!this.options.includePartialMessages) return;
      // The provider may already have appended deltas to the shared native message.
      this.assistantId = `msg_${randomUUID()}`;
      stream({
        type: "message_start",
        message: {
          id: this.assistantId,
          type: "message",
          role: "assistant",
          model: event.message.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: emptyUsage(),
        },
      });
    } else if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
      if (delta.type === "text_start" || delta.type === "thinking_start" || delta.type === "toolcall_start") {
        const part = delta.partial.content[delta.contentIndex];
        stream({
          type: "content_block_start",
          index: delta.contentIndex,
          content_block:
            part?.type === "toolCall"
              ? { type: "tool_use", id: part.id, name: part.name, input: {} }
              : part?.type === "thinking"
                ? { type: "thinking", thinking: "", signature: "" }
                : { type: "text", text: "" },
        });
      } else if (
        delta.type === "text_delta" ||
        delta.type === "thinking_delta" ||
        delta.type === "toolcall_delta"
      )
        stream({
          type: "content_block_delta",
          index: delta.contentIndex,
          delta:
            delta.type === "text_delta"
              ? { type: "text_delta", text: delta.delta }
              : delta.type === "thinking_delta"
                ? { type: "thinking_delta", thinking: delta.delta }
                : { type: "input_json_delta", partial_json: delta.delta },
        });
      else if (delta.type === "text_end" || delta.type === "thinking_end" || delta.type === "toolcall_end")
        stream({ type: "content_block_stop", index: delta.contentIndex });
    } else if (event.type === "message_end") {
      const entry = this.manager.getLastEntry(),
        uuid =
          entry?.type === "message"
            ? event.message.role === "user" && event.message.inputId
              ? event.message.inputId
              : stableUuid(entry.id)
            : randomUUID();
      if (event.message.role === "assistant") {
        this.assistant = event.message;
        const message = assistantMessage(event.message, sessionId, uuid);
        if (this.assistantId) {
          message.message.id = this.assistantId;
          this.assistantId = undefined;
        }
        this.addUsage(event.message);
        stream({
          type: "message_delta",
          delta: { stop_reason: message.message.stop_reason, stop_sequence: null },
          usage: message.message.usage,
        });
        stream({ type: "message_stop" });
        this.push(message);
      } else if (event.message.role === "user" || event.message.role === "toolResult") {
        this.push(userMessage(event.message, sessionId, uuid));
      }
    } else if (
      event.type === "hook_execution" &&
      (this.options.includeHookEvents ||
        event.execution.event === "SessionStart" ||
        event.execution.error !== undefined)
    )
      this.push({
        type: "system",
        subtype: "hook_response",
        uuid: randomUUID(),
        session_id: sessionId,
        hook_id: `${event.execution.invocationId}:${event.execution.index}`,
        hook_name: event.execution.pluginId ?? "sdk",
        hook_event: event.execution.event,
        output: "",
        stdout: "",
        stderr: event.execution.error ?? "",
        exit_code: event.execution.status === "completed" ? 0 : 1,
        outcome:
          event.execution.status === "completed"
            ? "success"
            : event.execution.status === "cancelled"
              ? "cancelled"
              : "error",
      });
    else if (event.type === "compaction" && event.status === "completed")
      this.push({
        type: "system",
        subtype: "compact_boundary",
        uuid: randomUUID(),
        session_id: sessionId,
        compact_metadata: { trigger: event.origin, pre_tokens: 0 },
      });
  }
  private lifecycle(
    event: Parameters<typeof lifecycleHook>[1],
    input: Parameters<typeof lifecycleHook>[2],
    signal: AbortSignal,
  ): Promise<void> {
    return lifecycleHook(this.options, event, input, signal, (error) =>
      this.push({
        type: "system",
        subtype: "hook_response",
        uuid: randomUUID(),
        session_id: input.session_id,
        hook_id: randomUUID(),
        hook_name: "sdk",
        hook_event: event,
        output: "",
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exit_code: 1,
        outcome: signal.aborted ? "cancelled" : "error",
      }),
    );
  }
  private addUsage(message: AssistantMessage): void {
    this.accounting.assistant(message, this.runtime);
  }
  private taskEvent(event: TaskEvent): void {
    if (!this.session) return;
    const base = {
      type: "system" as const,
      uuid: randomUUID(),
      session_id: this.session.sessionId,
      task_id: event.id,
      tool_use_id: event.toolUseId,
    };
    const stats = {
      total_tokens: event.totalTokens,
      tool_uses: event.toolUses,
      duration_ms: Date.now() - event.startedAt,
    };
    if (event.phase === "started")
      this.push({
        ...base,
        subtype: "task_started",
        description: event.description ?? "Background task",
        task_type: event.taskType,
        subagent_type: event.subagentType,
        is_backgrounded: true,
      });
    else if (event.phase === "progress")
      this.push({
        ...base,
        subtype: "task_progress",
        description: event.description ?? "Background task",
        summary: event.output.slice(-1000),
        usage: stats,
      });
    else
      this.push({
        ...base,
        subtype: "task_notification",
        status: event.status === "running" ? "failed" : event.status,
        output_file: "",
        summary: event.output.slice(-1000),
        usage: stats,
      });
  }
  private agentTool(callerSkills: Options["skills"]): ToolDefinition<TObject> {
    return {
      name: "Agent",
      label: "Agent",
      description:
        "Delegate a task to one of the configured agents. Run in the foreground if you need the result. Background runs return task_id for TaskStop.",
      parameters: Type.Object({
        description: Type.String(),
        prompt: Type.String(),
        subagent_type: Type.String(),
        run_in_background: Type.Optional(Type.Boolean()),
      }),
      execute: async (toolId, input, signal) => {
        const name = String(input.subagent_type);
        if (!this.options.agents || !Object.hasOwn(this.options.agents, name))
          throw new Error("Unknown subagent_type");
        const definition = this.options.agents[name];
        const activeModel = this.session?.model;
        if (!activeModel) throw new Error("Session unavailable");
        const model =
          definition.model && definition.model !== "inherit"
            ? definition.model
            : `${activeModel.provider}/${activeModel.id}`;
        const run = async (
          childSignal: AbortSignal,
          progress?: (output: string, totalTokens?: number, toolUses?: number) => void,
        ): Promise<string> => {
          const controller = new AbortController(),
            abort = () => controller.abort(childSignal.reason);
          childSignal.throwIfAborted();
          childSignal.addEventListener("abort", abort, { once: true });
          let started = false,
            result = "";
          try {
            const childOptions: Options = {
              ...this.options,
              agents: undefined,
              agent: undefined,
              includePartialMessages:
                !!this.options.forwardSubagentText && !!this.options.includePartialMessages,
              resume: undefined,
              continue: undefined,
              forkSession: undefined,
              resumeSessionAt: undefined,
              sessionId: undefined,
              title: undefined,
              tools:
                definition.tools ??
                this.session?.state.tools.map((tool) => tool.name).filter((name) => name !== "Agent"),
              disallowedTools: [
                ...(this.options.disallowedTools ?? []),
                ...(definition.disallowedTools ?? []),
              ],
              systemPrompt: definition.prompt,
              model,
              effort: definition.effort ?? this.options.effort,
              skills: definition.skills ? agentSkills(definition.skills, callerSkills) : this.options.skills,
              maxTurns: definition.maxTurns ?? this.options.maxTurns,
              persistSession: this.options.persistSession,
              abortController: controller,
              zpi: {
                ...this.options.zpi,
                modelRuntime: this.runtime,
                session: undefined,
                sessionManager: undefined,
                input: undefined,
                taskControl: undefined,
              },
            };
            await this.lifecycle(
              "SubagentStart",
              {
                session_id: this.session?.sessionId ?? "",
                transcript_path: this.manager?.getDatabasePath() ?? this.manager?.getSessionFile() ?? "",
                session_locator: this.manager?.getSessionFile(),
                cwd: this.manager?.getCwd() ?? "",
                agent_id: toolId,
                agent_type: String(input.subagent_type),
              },
              controller.signal,
            );
            started = true;
            let totalTokens = 0,
              toolUses = 0;
            const child = new AgentQuery(
              { prompt: String(input.prompt), options: childOptions },
              this.options.persistSession === false
                ? undefined
                : {
                    parentSessionId: this.manager?.getSessionId() ?? "",
                    databasePath: this.manager?.getDatabasePath(),
                    agentId: stableUuid(toolId),
                    parentToolUseId: toolId,
                  },
              this.accounting.budget,
            );
            for await (const message of child) {
              if (message.type === "assistant") {
                totalTokens +=
                  message.message.usage.input_tokens +
                  message.message.usage.output_tokens +
                  message.message.usage.cache_read_input_tokens +
                  message.message.usage.cache_creation_input_tokens;
                toolUses += message.message.content.filter((block) => block.type === "tool_use").length;
                progress?.(contentText(message.message.content, ""), totalTokens, toolUses);
              }
              if (message.type === "system" && message.subtype === "mirror_error") this.push(message);
              if (message.type === "result") {
                if (
                  this.accounting.child(toolId, message.total_cost_usd, message.modelUsage) &&
                  this.manager
                ) {
                  await this.manager.appendCustomEntryAsync("sdk.child_usage", {
                    agentId: toolId,
                    cost: message.total_cost_usd,
                    models: message.modelUsage,
                  } as unknown as import("@zpi-dev/ai").JsonValue);
                }
                if (message.subtype !== "success") throw new Error(message.errors.join("\n"));
                result = message.result;
              } else if (
                this.options.forwardSubagentText &&
                (message.type === "assistant" || message.type === "user" || message.type === "stream_event")
              )
                this.push({ ...message, parent_tool_use_id: toolId });
            }
            return result;
          } finally {
            childSignal.removeEventListener("abort", abort);
            if (started) {
              await this.lifecycle(
                "SubagentStop",
                {
                  stop_hook_active: false,
                  last_assistant_message: result,
                  session_id: this.session?.sessionId ?? "",
                  transcript_path: this.manager?.getDatabasePath() ?? this.manager?.getSessionFile() ?? "",
                  session_locator: this.manager?.getSessionFile(),
                  cwd: this.manager?.getCwd() ?? "",
                  agent_id: toolId,
                  agent_type: String(input.subagent_type),
                },
                new AbortController().signal,
              );
            }
          }
        };
        return {
          content: [
            {
              type: "text",
              text: input.run_in_background
                ? JSON.stringify({
                    task_id: this.tasks.start(run, {
                      toolUseId: toolId,
                      description: String(input.description),
                      taskType: "local_agent",
                      subagentType: String(input.subagent_type),
                    }),
                  })
                : await run(signal ?? new AbortController().signal),
            },
          ],
          details: undefined,
        };
      },
    };
  }
  private async cleanupStep(step: () => void | Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.error ??= error ?? new Error("SDK cleanup failed");
    }
  }
  private async produce(): Promise<void> {
    try {
      await this.initialize();
      const iterator = typeof this.prompt === "string" ? undefined : this.prompt[Symbol.asyncIterator]();
      try {
        do {
          this.controller.signal.throwIfAborted();
          const next = iterator
            ? await abortable(iterator.next(), this.controller.signal)
            : {
                done: false as const,
                value: {
                  type: "user" as const,
                  uuid: randomUUID(),
                  parent_tool_use_id: null,
                  message: { role: "user" as const, content: this.prompt as string },
                },
              };
          if (next.done) break;
          await this.turn(next.value);
          if (!iterator) break;
        } while (!this.controller.signal.aborted);
      } finally {
        void iterator?.return?.().catch(() => {});
      }
    } catch (error) {
      if (!this.closed && !this.limit) this.error = error;
    } finally {
      const { session, manager } = this;
      try {
        if (this.owns && session && manager)
          await this.cleanupStep(() =>
            this.lifecycle(
              "SessionEnd",
              {
                session_id: session.sessionId,
                transcript_path: manager.getDatabasePath() ?? manager.getSessionFile() ?? "",
                session_locator: manager.getSessionFile(),
                cwd: manager.getCwd(),
                reason: this.closed ? "other" : "prompt_input_exit",
              },
              new AbortController().signal,
            ),
          );
        await this.cleanupStep(() => this.unsubscribe?.());
        await this.cleanupStep(() => this.unsubscribeTasks?.());
        await this.cleanupStep(() => this.controller.signal.removeEventListener("abort", this.abortListener));
        await this.cleanupStep(() => this.tasks.close());
        await this.cleanupStep(() => manager?.flushAsync());
        await this.cleanupStep(() => this.mirror?.close());
        if (this.owns) await this.cleanupStep(() => session?.dispose());
        await this.cleanupStep(() => this.opened?.cleanup());
      } finally {
        this.done = true;
        this.wake?.();
        this.wake = undefined;
      }
    }
  }
  private abortCurrentInput() {
    if (this.owns || (this.hostRun && this.session?.isRunning(this.hostRun))) return this.session?.abort();
  }
  private async runInput(run: (session: AgentSession) => Promise<void>): Promise<void> {
    const session = this.session;
    if (!session) throw new Error("Session unavailable");
    if (this.interrupted || this.controller.signal.aborted) throw new Error("Query interrupted");
    this.assistant = undefined;
    if (this.owns) return run(session);
    // A host can reuse the same session while this query waits for another input or flushes.
    if (!session.isIdle) throw new Error("Session busy");
    const unsubscribe = session.subscribe((event) => {
      if (this.hostRun && session.isRunning(this.hostRun)) this.observe(event);
    });
    try {
      this.hostRun = run(session);
      await this.hostRun;
    } finally {
      this.hostRun = undefined;
      await this.cleanupStep(unsubscribe);
    }
  }
  private async turn(input: SDKUserMessage): Promise<void> {
    if (!this.session || !this.manager) throw new Error("Session unavailable");
    if (input.type !== "user" || input.message?.role !== "user")
      throw new Error("Streaming input must contain SDKUserMessage values");
    if (input.session_id && input.session_id !== this.session.sessionId)
      throw new Error("Input session_id does not match the active session");
    const content = input.message.content;
    const text = contentText(content);
    if (typeof content !== "string" && content.some((block) => block.type === "tool_result"))
      throw new Error("External tool_result prompt injection is unsupported");
    const images: ImageContent[] =
      typeof content === "string"
        ? []
        : content
            .filter((block) => block.type === "image")
            .map((block) => ({ type: "image", data: block.source.data, mimeType: block.source.media_type }));
    this.turns = 0;
    this.accounting.beginTurn();
    this.denials.splice(0);
    this.interrupted = false;
    this.limit = undefined;
    const start = Date.now(),
      apiStart = this.session.modelPerformance.llmMs ?? 0;
    let failure: unknown;
    let structured: unknown;
    try {
      const inputId = input.uuid ?? randomUUID();
      const hostInput = this.options.zpi?.input;
      if (hostInput)
        await this.runInput((session) =>
          session.executeInput(hostInput.parsed, { ...hostInput.context, inputId }),
        );
      else {
        const prepared = await this.session.prepareInput(text, { images });
        await this.runInput((session) => session.executeInput(prepared, { images, inputId }));
      }
      if (this.options.outputFormat) {
        const stopped = () =>
          this.interrupted || this.controller.signal.aborted || this.limit || this.permissionFailure;
        for (let retry = 0; retry < 3; retry++) {
          if (stopped()) break;
          const last = this.assistant;
          if (!this.turns || !last) throw new Error("Structured output requires a new assistant response");
          if (last.stopReason === "error" || last.stopReason === "aborted") break;
          if (last.stopReason !== "stop") throw new Error(`Incomplete structured output: ${last.stopReason}`);
          try {
            structured = JSON.parse(messageText(last).replace(/^```(?:json)?\s*|\s*```$/g, ""));
            if (!Check(Type.Unsafe(this.options.outputFormat.schema), structured))
              throw new Error("Output does not match schema");
            break;
          } catch {
            if (stopped()) break;
            if (retry === 2) {
              this.limit ??= "error_max_structured_output_retries";
              break;
            }
            await this.runInput((session) =>
              session.prompt("Return the final answer as JSON only, matching the provided schema."),
            );
          }
        }
      }
    } catch (error) {
      failure = error;
    }
    const apiDuration = Math.max(0, (this.session.modelPerformance.llmMs ?? 0) - apiStart);
    if (typeof this.prompt === "string" && this.owns) await this.tasks.close();
    await this.manager.flushAsync();
    await this.mirror?.drain();
    const last = this.turns === 0 ? undefined : this.assistant;
    const reason = last?.stopReason ?? null;
    const error =
      failure ??
      this.permissionFailure ??
      this.limit ??
      (this.interrupted || this.controller.signal.aborted
        ? new Error("Query interrupted")
        : last?.role === "assistant" && ["error", "aborted"].includes(last.stopReason)
          ? new Error(last.errorMessage ?? last.stopReason)
          : undefined);
    const base = {
      type: "result" as const,
      uuid: randomUUID(),
      session_id: this.session.sessionId,
      duration_ms: Date.now() - start,
      duration_api_ms: apiDuration,
      num_turns: this.turns,
      total_cost_usd: this.accounting.cost,
      usage: structuredClone(this.accounting.turnUsage),
      modelUsage: structuredClone(this.accounting.models),
      permission_denials: [...this.denials],
      stop_reason:
        reason === "stop"
          ? "end_turn"
          : reason === "toolUse"
            ? "tool_use"
            : reason === "length"
              ? "max_tokens"
              : reason,
    };
    this.push(
      error
        ? {
            ...base,
            subtype: this.limit ?? "error_during_execution",
            is_error: true,
            errors: [error instanceof Error ? error.message : String(error)],
          }
        : {
            ...base,
            subtype: "success",
            is_error: false,
            result: last ? messageText(last) : "",
            ...(this.options.outputFormat ? { structured_output: structured } : {}),
          },
    );
  }
  next(): Promise<IteratorResult<SDKMessage, void>> {
    const next = this.requests.then(() => this.takeNext());
    this.requests = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  private async takeNext(): Promise<IteratorResult<SDKMessage, void>> {
    if (this.closed) return { value: undefined, done: true };
    this.producing ??= this.produce();
    while (!this.output.length && !this.done)
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    if (this.output.length) return { value: this.output.shift() as SDKMessage, done: false };
    this.throwPendingError();
    return { value: undefined, done: true };
  }
  private throwPendingError(): void {
    if (this.error !== undefined) {
      const error = this.error;
      this.error = undefined;
      throw error;
    }
  }
  async return(): Promise<IteratorResult<SDKMessage, void>> {
    this.close();
    await this.producing;
    this.throwPendingError();
    return { value: undefined, done: true };
  }
  async throw(error?: unknown): Promise<IteratorResult<SDKMessage, void>> {
    await this.return();
    throw error;
  }
  [Symbol.asyncIterator](): Query {
    return this;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.return();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.output.splice(0);
    if (this.done) return;
    this.controller.abort();
    if (this.initialized && !this.producing) this.producing = this.produce();
    else if (!this.producing) {
      this.done = true;
      this.controller.signal.removeEventListener("abort", this.abortListener);
    }
    this.wake?.();
  }
  async interrupt(): Promise<undefined> {
    this.interrupted = true;
    await this.abortCurrentInput();
    return undefined;
  }
  private assertOpen() {
    if (this.closed || this.done) throw new Error("Query is closed");
    this.controller.signal.throwIfAborted();
  }
  async getContextUsage() {
    this.assertOpen();
    await this.initialize();
    this.assertOpen();
    if (!this.session) throw new Error("Session unavailable");
    return this.session.getContextUsage();
  }
  async stopTask(taskId: string): Promise<void> {
    validateId(taskId, "task ID");
    this.assertOpen();
    await this.initialize();
    this.assertOpen();
    if (this.owns) return this.tasks.stop(taskId, this.controller.signal);
    const port = this.options.zpi?.taskControl;
    if (!port) throw new Error("Host task control is not supported");
    if (!this.session) throw new Error("Session unavailable");
    await port.stopTask(this.session.sessionId, taskId, this.controller.signal);
  }
  async setModel(model?: string): Promise<void> {
    this.assertOpen();
    await this.initialize();
    if (!this.runtime || !this.session) throw new Error("Session unavailable");
    const next = await selectModel(this.runtime, model);
    this.assertOpen();
    const budget = thinkingBudget(this.options);
    if (budget) checkThinkingBudget(next, clampThinkingLevel(next, this.session.thinkingLevel), budget);
    await this.session.setModel(next);
  }
  async setMaxThinkingTokens(tokens: number | null): Promise<void> {
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0))
      throw new Error("Invalid maxThinkingTokens");
    this.assertOpen();
    await this.initialize();
    this.assertOpen();
    const session = this.session;
    if (!session) throw new Error("Session unavailable");
    if (!session.isIdle) throw new Error("Session busy");
    if (tokens && !this.owns)
      throw new Error("Configure maxThinkingTokens when creating a host-owned SDK session");
    const maxThinkingTokens = tokens ?? undefined;
    const thinking: Options["thinking"] =
      tokens === 0 ? { type: "disabled" } : { type: "enabled", budgetTokens: maxThinkingTokens };
    const requested = thinkingLevel({ ...this.options, maxThinkingTokens, thinking });
    const level = requested === "off" ? requested : clampThinkingLevel(session.model, requested);
    if (tokens) checkThinkingBudget(session.model, level, tokens);
    session.setThinkingLevel(level);
    this.options.maxThinkingTokens = maxThinkingTokens;
    this.options.thinking = thinking;
  }
  async supportedCommands() {
    await this.initialize();
    return (this.session?.listCommands() ?? []).map((command) => ({
      name: command.name,
      description: command.description,
      argumentHint: "",
    }));
  }
  async supportedModels() {
    await this.initialize();
    return ((await this.runtime?.getAvailable()) ?? []).map((model) => ({
      value: `${model.provider}/${model.id}`,
      displayName: model.name ?? model.id,
      description: model.provider,
      supportsEffort: model.reasoning,
    }));
  }
  async supportedAgents() {
    await this.initialize();
    return Object.entries(this.options.agents ?? {}).map(([name, agent]) => ({
      name,
      description: agent.description,
      model: agent.model,
    }));
  }
  async initializationResult(): Promise<SDKControlInitializeResponse> {
    await this.initialize();
    return {
      commands: await this.supportedCommands(),
      models: await this.supportedModels(),
      agents: await this.supportedAgents(),
      account: { apiKeySource: this.apiKeySource },
    };
  }
  async rewindFiles(id: string, options: { dryRun?: boolean } = {}) {
    await this.initialize();
    if (!this.options.enableFileCheckpointing || !this.manager)
      return { canRewind: false, error: "enableFileCheckpointing is required" };
    if (!this.session?.isIdle)
      return { canRewind: false, error: "Interrupt the query before rewinding files" };
    return rewindFiles(this.manager, id, options.dryRun);
  }
}
