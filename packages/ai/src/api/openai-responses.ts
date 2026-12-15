import { isDeepStrictEqual } from "node:util";
import OpenAI from "openai";
import type {
  ResponseCreateParamsStreaming,
  ResponseInput,
  ResponseOutputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { supportsResponseVerbosity } from "../providers/registry.ts";
import type { Model, SimpleStreamOptions, ThinkingContent, ToolCall, TranscriptContext } from "../types.ts";
import { abortable } from "../utils/abort.ts";
import { measureContextBreakdown } from "../utils/context-breakdown.ts";
import { calculateCost } from "../utils/cost.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { projectContextForModelMediaPolicy } from "../utils/media-policy.ts";
import { MeasuredAssistantStream } from "../utils/model-performance.ts";
import { modelFailure } from "../utils/model-retry.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { reasoningParameters } from "../utils/reasoning.ts";
import { redactProviderError } from "../utils/redact-error.ts";
import { renderSystemMessageUpdate } from "../utils/text.ts";
import {
  assertSupportedOptions,
  contentText,
  emptyAssistant,
  getCurrentTools,
  getInitialSystemMessage,
  isJsonObject,
} from "../utils/transcript.ts";
import { responsesCache } from "./responses-cache.ts";
import { responsesError, responsesEvents } from "./responses-events.ts";
import { transformMessages } from "./transform-messages.ts";

export function responsesInput(model: Model, context: TranscriptContext): ResponseInput {
  const input: ResponseInput = [];
  for (const [index, message] of transformMessages(context.messages, model).entries()) {
    if (message.role === "system") {
      if (index > 0) {
        const text = renderSystemMessageUpdate(message);
        if (text) input.push({ role: "developer", content: text });
      }
      continue;
    }
    if (message.role === "user") {
      input.push({
        role: "user",
        content:
          typeof message.content === "string"
            ? message.content
            : message.content.map((block) =>
                block.type === "text"
                  ? { type: "input_text", text: block.text }
                  : {
                      type: "input_image",
                      image_url: `data:${block.mimeType};base64,${block.data}`,
                      detail: "auto",
                    },
              ),
      });
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim()) {
          input.push({
            role: "assistant",
            content: block.text,
            ...(block.phase ? { phase: block.phase } : {}),
          } as ResponseInput[number]);
        } else if (block.type === "thinking" && block.thinkingSignature) {
          const item: unknown = JSON.parse(block.thinkingSignature);
          if (isJsonObject(item) && item.type === "reasoning")
            input.push(item as unknown as ResponseInput[number]);
        } else if (block.type === "toolCall") {
          const [callId, itemId] = block.id.split("|");
          input.push({
            type: "function_call",
            call_id: callId,
            ...(itemId ? { id: itemId } : {}),
            name: block.name,
            arguments: JSON.stringify(block.arguments),
            ...(model.auth === "chatgpt"
              ? { namespace: "ZPI" }
              : block.namespace
                ? { namespace: block.namespace }
                : {}),
          });
        }
      }
    } else {
      const text = contentText(message.content);
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId.split("|")[0],
        output: text || "Image result attached.",
      });
      const images = message.content.filter((c) => c.type === "image");
      if (images.length && model.input.includes("image"))
        input.push({
          role: "user",
          content: [
            { type: "input_text", text: `Images from tool ${message.toolName}:` },
            ...images.map((c) => ({
              type: "input_image" as const,
              image_url: `data:${c.mimeType};base64,${c.data}`,
              detail: "auto" as const,
            })),
          ],
        });
    }
  }
  return input;
}

export function streamSimple(model: Model, context: TranscriptContext, options: SimpleStreamOptions = {}) {
  assertSupportedOptions(
    options,
    [
      "signal",
      "sessionId",
      "responsesSession",
      "responsesWarmup",
      "cacheRetention",
      "skipCacheWrite",
      "compactTransport",
      "apiKey",
      "fetch",
      "headers",
      "temperature",
      "maxTokens",
      "timeoutMs",
      "maxRetries",
      "maxRetryDelayMs",
      "onRetry",
      "onPayload",
      "onResponse",
      "onPerformance",
      "onMediaProjection",
      "samplingParams",
      "reasoning",
      "toolChoice",
    ],
    "streamSimple",
  );
  if (model.api !== "openai-responses") throw new Error(`Unsupported API: ${model.api}`);
  if (options.apiKey === undefined) throw new Error("API key must be configured");
  const events = new MeasuredAssistantStream(options);
  let output = emptyAssistant(model);
  const complete = new Set<ToolCall>();
  void consume(events).catch((error: unknown) => {
    output.content = output.content.filter((block) => block.type !== "toolCall" || complete.has(block));
    output.stopReason = options.signal?.aborted ? "aborted" : "error";
    const message = formatProviderError(
      normalizeProviderError(error),
      `${model.provider === "openai" ? "OpenAI" : model.provider} API error`,
    );
    output.errorDetails = modelFailure(error, options.signal, model);
    const displayMessage =
      model.auth === "chatgpt" &&
      output.errorDetails.code === "server_is_overloaded" &&
      !/overloaded/i.test(message)
        ? `Model service overloaded. ${message}`
        : message;
    output.errorMessage = redactProviderError(displayMessage, [
      options.apiKey,
      ...Object.values(model.headers ?? {}),
      ...Object.values(options.headers ?? {}),
    ]);
    events.push({ type: "error", reason: output.stopReason, error: output });
  });
  return events;
  async function consume(events: MeasuredAssistantStream): Promise<void> {
    output = emptyAssistant(model);
    complete.clear();
    context = projectContextForModelMediaPolicy(context, model, { onProjection: options.onMediaProjection });
    const client = new OpenAI({
      apiKey: options.apiKey || "ZPI-no-auth",
      adminAPIKey: null,
      organization: null,
      project: null,
      baseURL: model.baseUrl,
      maxRetries: 0,
      timeout: options.timeoutMs,
      fetch: options.fetch,
      defaultHeaders: {
        ...(options.sessionId
          ? { session_id: options.sessionId, "x-client-request-id": options.sessionId }
          : {}),
        ...model.headers,
        ...options.headers,
        ...(options.apiKey === "" ? { Authorization: null } : {}),
      },
    });
    const tools = getCurrentTools(context.messages).map((t) => ({
      type: "function" as const,
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      strict: false,
    }));
    const thinking = reasoningParameters(model, options.reasoning);
    const effort = thinking?.reasoning_effort;
    const reasoning = isJsonObject(thinking?.reasoning)
      ? { summary: "auto", ...thinking.reasoning }
      : typeof effort === "string"
        ? { effort, summary: "auto" }
        : undefined;
    const initialSystem = getInitialSystemMessage(context.messages);
    let payload: unknown = {
      model: model.id,
      ...responsesCache(model, options, responsesInput(model, context)),
      instructions: initialSystem ? renderSystemMessageUpdate(initialSystem) : "",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      ...(tools.length
        ? {
            tools:
              model.auth === "chatgpt"
                ? [{ type: "namespace", name: "ZPI", description: "Local coding tools", tools }]
                : tools,
          }
        : {}),
      ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(model.auth !== "chatgpt"
        ? {
            max_output_tokens: options.maxTokens ?? model.maxTokens,
            ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          }
        : {}),
      ...model.samplingParams,
      ...options.samplingParams,
    };
    if (
      supportsResponseVerbosity(model) &&
      isJsonObject(payload) &&
      (payload.text === undefined || isJsonObject(payload.text))
    ) {
      payload.text = { verbosity: "low", ...payload.text };
    }
    const replacement = await options.onPayload?.(payload, model);
    if (replacement !== undefined) payload = replacement;
    if (!isJsonObject(payload) || payload.stream !== true || !Array.isArray(payload.input))
      throw new Error("Payload must be a streaming Responses request object");
    if (isJsonObject(payload.reasoning) && payload.reasoning.summary === undefined)
      payload.reasoning.summary = "auto";
    // Keep callers' structured-output preferences portable across both transports.
    const format = payload.response_format;
    if (isJsonObject(format)) {
      const schema = format.json_schema;
      payload.text = {
        ...(isJsonObject(payload.text) ? payload.text : {}),
        format:
          format.type === "json_schema" && isJsonObject(schema) ? { type: "json_schema", ...schema } : format,
      };
      delete payload.response_format;
    }
    if (isJsonObject(payload.reasoning) && typeof payload.reasoning.effort === "string")
      output.providerThinkingLevel = payload.reasoning.effort;
    if (model.auth === "chatgpt") {
      for (const key of [
        "background",
        "conversation",
        "max_output_tokens",
        "max_tool_calls",
        "metadata",
        "moderation",
        "multi_agent",
        "prompt",
        "prompt_cache_retention",
        "prompt_cache_options",
        "safety_identifier",
        "temperature",
        "top_logprobs",
        "top_p",
        "truncation",
        "user",
        "previous_response_id",
      ])
        delete payload[key];
      payload.store = false;
    }
    output.contextBreakdown = measureContextBreakdown(payload);
    let responseHeaders: Headers | undefined;
    async function http(signal = options.signal) {
      const { data: chunks, response } = await retryProviderRequest<{
        data: readonly ResponseStreamEvent[] | AsyncIterable<ResponseStreamEvent>;
        response: Response;
      }>(
        () => {
          events.startRequest();
          if (options.compactTransport === "json") {
            const params = {
              ...(payload as unknown as ResponseCreateParamsStreaming),
              stream: false as const,
            };
            return client.responses
              .create(params, { signal })
              .asResponse()
              .then((response) => ({ data: [], response }));
          }
          return client.responses
            .create(payload as unknown as ResponseCreateParamsStreaming, { signal })
            .withResponse();
        },
        {
          ...options,
          signal,
          maxRetries: options.maxRetries ?? 2,
          // Subscription overload is handled by the session across both transports.
          shouldRetry: (failure) => model.auth !== "chatgpt" || failure.code !== "server_is_overloaded",
        },
      );
      if (!signal?.aborted)
        await options.onResponse?.(
          { status: response.status, headers: Object.fromEntries(response.headers) },
          model,
        );
      if (signal?.aborted) {
        // Release a late body without letting a custom ReadableStream stall cancellation.
        if (response.body && !response.body.locked)
          await abortable(response.body.cancel(signal.reason), signal);
        signal.throwIfAborted();
      }
      responseHeaders = response.headers;
      return responsesEvents(chunks, response);
    }
    const session = options.responsesSession;
    if (options.responsesWarmup && !session) throw new Error("Responses WebSocket warmup unavailable");
    const chunks = session
      ? session.events(
          client,
          model,
          payload as Record<string, unknown> & { input: unknown[] },
          options,
          http,
          () => events.startRequest(),
        )
      : await http();
    events.push({ type: "start", partial: output });
    const blocks = new Map<string, number>();
    const thinkingParts = new Map<string, string[]>();
    const ended = new Set<string>();
    const callIds = new Set<string>();
    const itemKinds = new Map<string, "call" | "content">();
    function noteItem(id: string | undefined, kind: "call" | "content") {
      if (!id) return;
      const previous = itemKinds.get(id);
      if (previous && previous !== kind) throw new Error("Conflicting tool call identity");
      if (!previous) itemKinds.set(id, kind);
    }
    const inputs = new Map<
      string,
      { text: string; final?: ToolCall["arguments"]; done?: boolean; error?: Error; outputIndex?: number }
    >();
    function toolInput(itemId: string) {
      noteItem(itemId, "call");
      let input = inputs.get(itemId);
      if (!input) {
        input = { text: "" };
        inputs.set(itemId, input);
      }
      return input;
    }
    // Only explicit stream indices bind slots. A null value reserves a slot for non-tool output.
    const outputSlots = new Map<number, string | null>();
    function noteSlot(index: number, toolItemId: string | null | undefined) {
      if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid tool call output index");
      if (toolItemId === undefined) throw new Error("Incomplete tool call identity");
      const previous = outputSlots.get(index);
      if (previous === toolItemId) return;
      if (previous !== undefined) throw new Error("Conflicting tool call output index");
      if (toolItemId !== null) {
        const input = toolInput(toolItemId);
        if (input.outputIndex !== undefined && input.outputIndex !== index)
          throw new Error("Conflicting tool call output index");
        input.outputIndex = index;
      }
      outputSlots.set(index, toolItemId);
    }
    function contentKey(itemId: string, index: number) {
      noteItem(itemId, "content");
      return `${itemId}:${index}`;
    }
    function append(key: string, type: "text" | "thinking", delta: string) {
      let index = blocks.get(key);
      if (index === undefined) {
        index = output.content.length;
        blocks.set(key, index);
        output.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
        events.push({
          type: type === "text" ? "text_start" : "thinking_start",
          contentIndex: index,
          partial: output,
        });
      }
      const block = output.content[index];
      if (block.type === "text") block.text += delta;
      if (block.type === "thinking") block.thinking += delta;
      if (delta)
        events.push({
          type: type === "text" ? "text_delta" : "thinking_delta",
          contentIndex: index,
          delta,
          partial: output,
        });
    }
    function close(key: string) {
      if (ended.has(key)) return;
      const index = blocks.get(key);
      if (index === undefined) return;
      const block = output.content[index];
      if (block.type === "text")
        events.push({ type: "text_end", contentIndex: index, content: block.text, partial: output });
      if (block.type === "thinking")
        events.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: output });
      ended.add(key);
    }
    function completeThinking(key: string, text: string) {
      const index = blocks.get(key);
      const block = index === undefined ? undefined : output.content[index];
      const current = block?.type === "thinking" ? block.thinking : "";
      if (text.startsWith(current)) append(key, "thinking", text.slice(current.length));
      else if (block?.type === "thinking") block.thinking = text;
    }
    function updateThinkingPart(itemId: string, index: number, text: string, delta = false) {
      noteItem(itemId, "content");
      const parts = thinkingParts.get(itemId) ?? [];
      parts[index] = delta ? (parts[index] ?? "") + text : text;
      thinkingParts.set(itemId, parts);
      completeThinking(itemId, parts.filter(Boolean).join("\n\n"));
    }
    function completeText(key: string, text: string) {
      const index = blocks.get(key);
      const block = index === undefined ? undefined : output.content[index];
      const current = block?.type === "text" ? block.text : "";
      if (current !== text) ended.delete(key);
      if (text.startsWith(current)) append(key, "text", text.slice(current.length));
      else if (block?.type === "text") {
        block.text = text;
        events.generated();
      }
    }
    function itemAdded(item: ResponseOutputItem) {
      noteItem(item.id, item.type === "function_call" ? "call" : "content");
      if (item.type === "reasoning") {
        if (!blocks.has(item.id)) append(item.id, "thinking", "");
        return;
      }
      if (item.type !== "function_call") return;
      if (
        typeof item.id !== "string" ||
        !item.id.trim() ||
        item.id.includes("|") ||
        typeof item.call_id !== "string" ||
        !item.call_id.trim() ||
        item.call_id.includes("|") ||
        typeof item.name !== "string" ||
        !item.name.trim() ||
        (item.namespace != null && typeof item.namespace !== "string")
      )
        throw new Error("Incomplete tool call identity");
      const id = `${item.call_id}|${item.id}`;
      const existing = blocks.get(item.id);
      if (existing !== undefined) {
        const block = output.content[existing];
        if (
          block.type !== "toolCall" ||
          block.id !== id ||
          block.name !== item.name ||
          (block.namespace && item.namespace && block.namespace !== item.namespace)
        )
          throw new Error("Conflicting tool call identity");
        if (item.namespace && !block.namespace) block.namespace = item.namespace;
        return;
      }
      // Results are addressed by call_id alone, even though local history also retains the item ID.
      if (callIds.has(item.call_id)) throw new Error("Duplicate tool call ID");
      callIds.add(item.call_id);
      const call: ToolCall = {
        type: "toolCall",
        id,
        name: item.name,
        arguments: {},
        ...(item.namespace ? { namespace: item.namespace } : {}),
      };
      blocks.set(item.id, output.content.length);
      if (typeof item.arguments === "string") toolInput(item.id).text ||= item.arguments;
      output.content.push(call);
      events.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
    }
    // arguments.done and output_item.done may arrive in either order. Only the latter
    // authorizes closing the item, and repeated final declarations must agree.
    function finishToolCall(itemId: string, text: string) {
      const input = toolInput(itemId);
      if (input.error) return;
      if (text !== undefined && typeof text !== "string") {
        input.error = new Error("Invalid tool call arguments");
        return;
      }
      if (text && (!input.final || text !== input.text)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          // A truncated item may precede response.incomplete with max_output_tokens.
          input.error = new Error("Invalid tool call arguments");
          return;
        }
        if (!isJsonObject(parsed) || (input.final && !isDeepStrictEqual(input.final, parsed))) {
          input.error = new Error("Invalid or conflicting tool call arguments");
          return;
        }
        if (!input.final && text !== input.text) events.generated();
        input.text = text;
        input.final = parsed;
      }
      if (!input.done || !input.final || ended.has(itemId)) return;
      const index = blocks.get(itemId);
      if (index === undefined) throw new Error("Incomplete tool call");
      const block = output.content[index];
      if (block.type !== "toolCall") throw new Error("Conflicting tool call identity");
      block.arguments = input.final;
      complete.add(block);
      ended.add(itemId);
      events.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: output });
    }
    function itemDone(item: ResponseOutputItem) {
      itemAdded(item);
      if (item.type === "function_call") {
        if (!item.id) throw new Error("Incomplete tool call item ID");
        const input = toolInput(item.id);
        if (item.status !== undefined && item.status !== "completed") {
          input.error = new Error("Incomplete tool call");
          return;
        }
        input.done = true;
        finishToolCall(item.id, item.arguments);
      } else if (item.type === "reasoning") {
        const parts = item.summary.length ? item.summary : (item.content ?? []);
        if (parts.length)
          completeThinking(
            item.id,
            parts
              .map((part) => part.text)
              .filter(Boolean)
              .join("\n\n"),
          );
        const first = blocks.get(item.id);
        if (first !== undefined)
          (output.content[first] as ThinkingContent).thinkingSignature = JSON.stringify(item);
        close(item.id);
      } else if (item.type === "message") {
        item.content.forEach((part, index) => {
          const key = contentKey(item.id, index);
          const text = part.type === "output_text" ? part.text : part.refusal;
          completeText(key, text);
          const blockIndex = blocks.get(key);
          if (blockIndex !== undefined && output.content[blockIndex].type === "text") {
            output.content[blockIndex].textSignature = item.id;
            if (item.phase) output.content[blockIndex].phase = item.phase;
          }
          close(key);
        });
      }
    }
    let terminal = false;
    for await (const event of chunks) {
      events.received();
      if (options.signal?.aborted) throw new Error("Request aborted");
      if ("output_index" in event && event.output_index != null) {
        if (event.type === "response.output_item.added" || event.type === "response.output_item.done")
          noteSlot(event.output_index, event.item.type === "function_call" ? event.item.id : null);
        else if (
          event.type === "response.function_call_arguments.delta" ||
          event.type === "response.function_call_arguments.done"
        )
          noteSlot(event.output_index, event.item_id);
        else noteSlot(event.output_index, null);
      }
      switch (event.type) {
        case "response.created":
          output.responseId = event.response.id;
          output.responseModel = event.response.model;
          break;
        case "response.output_item.added":
          itemAdded(event.item);
          break;
        case "response.content_part.added":
        case "response.content_part.done":
        case "response.reasoning_summary_part.added":
          noteItem(event.item_id, "content");
          break;
        case "response.output_text.delta":
        case "response.refusal.delta":
          append(contentKey(event.item_id, event.content_index), "text", event.delta);
          break;
        case "response.output_text.done":
          completeText(contentKey(event.item_id, event.content_index), event.text);
          break;
        case "response.refusal.done":
          completeText(contentKey(event.item_id, event.content_index), event.refusal);
          break;
        case "response.reasoning_summary_text.delta":
          updateThinkingPart(event.item_id, event.summary_index, event.delta, true);
          break;
        case "response.reasoning_summary_text.done":
          updateThinkingPart(event.item_id, event.summary_index, event.text);
          break;
        case "response.reasoning_summary_part.done":
          updateThinkingPart(event.item_id, event.summary_index, event.part.text);
          break;
        case "response.reasoning_text.delta":
          updateThinkingPart(event.item_id, event.content_index, event.delta, true);
          break;
        case "response.reasoning_text.done":
          updateThinkingPart(event.item_id, event.content_index, event.text);
          break;
        case "response.function_call_arguments.delta": {
          const input = toolInput(event.item_id);
          if (input.final) break;
          input.text += event.delta;
          const index = blocks.get(event.item_id);
          if (index !== undefined)
            events.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta, partial: output });
          break;
        }
        case "response.function_call_arguments.done":
          finishToolCall(event.item_id, event.arguments);
          break;
        case "response.output_item.done":
          itemDone(event.item);
          break;
        case "error":
          throw responsesError(event, responseHeaders);
        case "response.failed":
          throw responsesError(event.response.error, responseHeaders);
        case "response.incomplete":
        case "response.completed": {
          if (event.response.error != null) throw responsesError(event.response.error, responseHeaders);
          if (
            event.type === "response.completed" &&
            event.response.status !== undefined &&
            event.response.status !== "completed"
          )
            throw new Error("Conflicting OpenAI Responses completion status");
          if (
            event.type === "response.incomplete" &&
            event.response.incomplete_details?.reason !== "max_output_tokens"
          )
            throw new Error(
              `OpenAI Responses incomplete: ${event.response.incomplete_details?.reason ?? "unknown"}`,
            );
          for (const [index, item] of event.response.output.entries()) {
            // Compatible gateways can omit streamed items from the terminal echo.
            if (outputSlots.has(index)) noteSlot(index, item.type === "function_call" ? item.id : null);
            itemDone(item);
          }
          let invalidInput: Error | undefined;
          for (const [id, input] of inputs) {
            if (input.done && !input.final) finishToolCall(id, input.text || "{}");
            invalidInput ??= input.error;
          }
          const usage = event.response.usage;
          if (usage) {
            const cached = usage.input_tokens_details?.cached_tokens ?? 0;
            const written = usage.input_tokens_details?.cache_write_tokens ?? 0;
            if (
              [usage.input_tokens, usage.output_tokens, usage.total_tokens, cached, written].every(
                (n) => Number.isSafeInteger(n) && n >= 0,
              ) &&
              cached + written <= usage.input_tokens
            ) {
              output.usageAvailable = true;
              output.cacheUsageAvailable = usage.input_tokens_details?.cached_tokens !== undefined;
              output.usage.input = usage.input_tokens - cached - written;
              output.usage.cacheRead = cached;
              output.usage.cacheWrite = written;
              output.usage.output = usage.output_tokens;
              output.usage.totalTokens = usage.total_tokens;
              output.usage.reasoning = usage.output_tokens_details?.reasoning_tokens;
            }
            events.recordUsage(usage.output_tokens);
          }
          output.responseId = event.response.id;
          output.responseModel = event.response.model;
          output.rawStopReason = event.response.status;
          if (invalidInput && event.type !== "response.incomplete") throw invalidInput;
          output.stopReason =
            event.type === "response.incomplete" ? "length" : complete.size ? "toolUse" : "stop";
          terminal = true;
          break;
        }
      }
      if (!terminal) continue;
      for (const key of blocks.keys()) close(key);
      output.content = output.content.filter((block) => block.type !== "toolCall" || complete.has(block));
      if (
        !options.responsesWarmup &&
        output.stopReason === "stop" &&
        output.content.length === 0 &&
        output.usage.totalTokens === 0
      ) {
        throw Object.assign(
          new Error("Model returned an empty response without text, tool calls or usage."),
          {
            code: "EMPTY_MODEL_RESPONSE",
          },
        );
      }
      // A session ends immediately after a terminal event. Resume it only after
      // validation so it can commit the accepted response as the next parent.
      if (!session) break;
    }
    if (options.signal?.aborted) throw new Error("Request aborted");
    if (!terminal) throw new Error("Stream ended without response.completed");
    calculateCost(model, output.usage);
    events.push({
      type: "done",
      reason: output.stopReason as "stop" | "toolUse" | "length",
      message: output,
    });
  }
}
