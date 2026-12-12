// Adapted from Pi cd34e17ff039502f3664d8363b3c0a23f93a2ca3.
// Copyright (c) 2025 Mario Zechner. MIT: licenses/third-party-notices.txt.
import { setImmediate } from "node:timers/promises";
import type Anthropic from "@anthropic-ai/sdk";
import { isRetryableAssistantError } from "@zpi-dev/ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { transformMessages } from "../src/api/transform-messages.ts";
import type { Model, ToolCall } from "../src/types.ts";
import { getModel, normalizeContext } from "./helpers/anthropic.ts";

function createSseResponse(events: Array<{ event: string; data: string }>): Response {
  const body = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n`).join("\n");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const minimalAnthropicEvents = [
  {
    event: "message_start",
    data: JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_test",
        usage: {
          input_tokens: 12,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    }),
  },
  {
    event: "content_block_start",
    data: JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
  },
  {
    event: "content_block_delta",
    data: JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hello" },
    }),
  },
  {
    event: "content_block_stop",
    data: JSON.stringify({ type: "content_block_stop", index: 0 }),
  },
  {
    event: "message_delta",
    data: JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: {
        input_tokens: 12,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    }),
  },
  {
    event: "message_stop",
    data: JSON.stringify({ type: "message_stop" }),
  },
];

function createFakeAnthropicClient(response: Response): Anthropic {
  return {
    beta: {
      messages: {
        create: () => ({
          asResponse: async () => response,
        }),
      },
    },
  } as unknown as Anthropic;
}

type ResponseContentBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "text"; text: string };

function createResponseModelSseResponse(model: string, contentBlock: ResponseContentBlock): Response {
  return createSseResponse([
    {
      event: "message_start",
      data: JSON.stringify({
        type: "message_start",
        message: { id: "msg_response_model", model, usage: { input_tokens: 100, output_tokens: 0 } },
      }),
    },
    {
      event: "content_block_start",
      data: JSON.stringify({ type: "content_block_start", index: 0, content_block: contentBlock }),
    },
    { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
    {
      event: "message_delta",
      data: JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
    },
    { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
  ]);
}

describe("Anthropic raw SSE parsing", () => {
  it("preserves received text and the raw reason when an unknown stop reason fails closed", async () => {
    const events = minimalAnthropicEvents.map((event) =>
      event.event !== "message_delta"
        ? event
        : {
            ...event,
            data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "future_reason" } }),
          },
    );
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(createSseResponse(events)),
    }).result();
    expect(result.stopReason).toBe("error");
    expect(result.rawStopReason).toBe("future_reason");
    expect(result.errorMessage).toContain("Unhandled stop reason: future_reason");
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
  });

  it("maps a provider context-window stop to length", async () => {
    const events = minimalAnthropicEvents.map((event) =>
      event.event !== "message_delta"
        ? event
        : {
            ...event,
            data: JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "model_context_window_exceeded" },
            }),
          },
    );
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(createSseResponse(events)),
    }).result();
    expect(result.stopReason).toBe("length");
    expect(result.rawStopReason).toBe("model_context_window_exceeded");
  });
  it.each(["\n", "\r\n", "\r"])("parses %j line endings split at every byte", async (ending) => {
    const wire = minimalAnthropicEvents
      .map(({ event, data }) => `event: ${event}${ending}data: ${data}${ending}${ending}`)
      .join("");
    const bytes = new TextEncoder().encode(`event: message_start${ending}${ending}${wire}`);
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }),
    );
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    }).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
  });

  it.each([
    { error: { code: 1302, type: "api_error", message: "系统繁忙" }, code: "1302", retryable: true },
    { error: { code: "1113", type: "api_error", message: "Rate limit" }, code: "1113", retryable: false },
    { error: { type: "overloaded_error", message: "Busy" }, code: "overloaded_error", retryable: true },
    { error: { type: "api_error", message: "internal network error" }, code: "api_error", retryable: true },
  ])("classifies a streamed Anthropic error by code or type ($code)", async ({ error, code, retryable }) => {
    const response = createSseResponse([
      ...minimalAnthropicEvents.slice(0, 4),
      { event: "error", data: JSON.stringify({ type: "error", error, debug: "internal details" }) },
    ]);
    response.headers.set("retry-after", "23");
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    }).result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorDetails: { code, retryAfterMs: 23000, retryable },
      content: [{ type: "text", text: "Hello" }],
    });
    expect(result.errorMessage).toContain(error.message);
    expect(result.errorMessage).not.toContain("internal details");
    expect(isRetryableAssistantError(result)).toBe(retryable);
  });

  it("retains a plain-text proxy error and honors an HTTP retry prohibition", async () => {
    const response = createSseResponse([{ event: "error", data: "503 busy" }]);
    response.headers.set("x-should-retry", "false");
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    }).result();
    expect(result.errorMessage).toContain("503 busy");
    expect(isRetryableAssistantError(result)).toBe(false);
  });

  it("cancels a response body when an SSE error interrupts consumption", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: error\ndata: {"error":"broken"}\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    const result = await streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    }).result();
    expect(result.stopReason).toBe("error");
    expect(cancelled).toBe(true);
    expect(response.body?.locked).toBe(false);
  });

  it("keeps signed thinking replayable when a proxy relabels the model", async () => {
    // Regression test for earendil-works/pi#9188.
    const model = getModel("anthropic", "claude-opus-5");
    const responseModel = "kimi-for-coding";
    const initialContext = normalizeContext({
      messages: [{ role: "user", content: "Hello", timestamp: 1 }],
    });
    const first = await streamAnthropic(model, initialContext, {
      client: createFakeAnthropicClient(
        createResponseModelSseResponse(responseModel, {
          type: "thinking",
          thinking: "reasoning",
          signature: "signature",
        }),
      ),
    }).result();

    expect(first.model).toBe(model.id);
    expect(first.responseModel).toBe(responseModel);

    const transformed = transformMessages([...initialContext.messages, first], model);
    const replayedAssistant = transformed.find((message) => message.role === "assistant");
    expect(replayedAssistant?.content).toEqual([
      { type: "thinking", thinking: "reasoning", thinkingSignature: "signature" },
    ]);
  });

  it("uses a returned fallback model for cost attribution", async () => {
    const fallbackModel = "fallback-model";
    const model: Model<"anthropic-messages"> = {
      ...getModel("anthropic", "claude-opus-5"),
      compat: {
        allowedFallbackModels: [
          {
            provider: "anthropic",
            model: fallbackModel,
            cost: { input: 3, output: 5, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    };
    const result = await streamAnthropic(
      model,
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      {
        client: createFakeAnthropicClient(
          createResponseModelSseResponse(fallbackModel, { type: "text", text: "done" }),
        ),
      },
    ).result();

    expect(result.model).toBe(model.id);
    expect(result.responseModel).toBe(fallbackModel);
    expect(result.usage.cost.input).toBeCloseTo(0.0003, 10);
    expect(result.usage.cost.output).toBeCloseTo(0.0001, 10);
  });

  it("fails safely when Anthropic falls back after output begins", async () => {
    const model = getModel("anthropic", "claude-opus-5");
    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_fallback",
            model: "claude-opus-5",
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        }),
      },
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "partial" },
        }),
      },
      { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "fallback",
            from: { model: "claude-opus-5" },
            to: { model: "claude-opus-4-8" },
          },
        }),
      },
    ]);

    const result = await streamAnthropic(
      model,
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      { client: createFakeAnthropicClient(response) },
    ).result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("unsupported mid-output model fallback");
  });

  it("forces streaming after an onPayload replacement", async () => {
    let streaming: boolean | undefined;
    const client = {
      beta: {
        messages: {
          create: (params: { stream?: boolean }) => {
            streaming = params.stream;
            return { asResponse: async () => createSseResponse(minimalAnthropicEvents) };
          },
        },
      },
    } as unknown as Anthropic;

    await streamAnthropic(
      getModel("anthropic", "claude-fable-5-1"),
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      {
        client,
        onPayload: (payload) => ({ ...(payload as Record<string, unknown>), stream: false }),
      },
    ).result();

    expect(streaming).toBe(true);
  });

  it("omits the interleaved-thinking beta when thinking is disabled", async () => {
    let betaFeatures: string[] | undefined;
    const client = {
      beta: {
        messages: {
          create: (params: { betas?: string[] }) => {
            betaFeatures = params.betas;
            return { asResponse: async () => createSseResponse(minimalAnthropicEvents) };
          },
        },
      },
    } as unknown as Anthropic;

    await streamAnthropic(
      getModel("openrouter", "anthropic/claude-3-haiku"),
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      { client, thinkingEnabled: false },
    ).result();

    expect(betaFeatures ?? []).not.toContain("interleaved-thinking-2025-05-14");
  });

  it("passes managed beta features to injected clients", async () => {
    let betaFeatures: string[] | undefined;
    const client = {
      beta: {
        messages: {
          create: (params: { betas?: string[] }) => {
            betaFeatures = params.betas;
            return { asResponse: async () => createSseResponse(minimalAnthropicEvents) };
          },
        },
      },
    } as unknown as Anthropic;

    const result = await streamAnthropic(
      getModel("anthropic", "claude-fable-5-1"),
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      { client },
    ).result();

    expect(result.stopReason).toBe("stop");
    expect(betaFeatures).toContain("mid-conversation-output-config-2026-07-01");
    expect(betaFeatures).toContain("thinking-binding-controls-2026-08-01");
  });

  it("uses the serving model input transformations from the final stream event", async () => {
    const events = minimalAnthropicEvents.map((event) => ({ ...event }));
    events[0].data = JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_transformations",
        model: "claude-fable-5-1",
        usage: { input_tokens: 12, output_tokens: 0 },
        input_transformations: [
          { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
        ],
      },
    });
    const delta = JSON.parse(events[4].data) as Record<string, unknown>;
    delta.input_transformations = [
      { type: "thinking_dropped", path: "messages.3.content.0", reason: "model_binding_mismatch" },
    ];
    events[4].data = JSON.stringify(delta);

    const result = await streamAnthropic(
      getModel("anthropic", "claude-fable-5-1"),
      normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
      { client: createFakeAnthropicClient(createSseResponse(events)) },
    ).result();

    expect(result.diagnostics).toEqual([
      {
        type: "anthropic_input_transformations",
        timestamp: expect.any(Number),
        details: {
          transformations: [
            {
              type: "thinking_dropped",
              path: "messages.3.content.0",
              reason: "model_binding_mismatch",
            },
          ],
        },
      },
    ]);
  });
  it("repairs malformed SSE JSON and malformed streamed tool JSON", async () => {
    const model = getModel("anthropic", "claude-haiku-4-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "Use the edit tool.", timestamp: Date.now() }],
      tools: [
        {
          name: "edit",
          description: "Edit a file.",
          parameters: Type.Object({
            path: Type.String(),
            text: Type.String(),
          }),
        },
      ],
    });

    const malformedToolJsonDelta = String.raw`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"A\H\",\"text\":\"col1	col2\"}"}}`;

    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_test",
            usage: {
              input_tokens: 12,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        }),
      },
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_test",
            name: "edit",
            input: {},
          },
        }),
      },
      { event: "content_block_delta", data: malformedToolJsonDelta },
      {
        event: "content_block_stop",
        data: JSON.stringify({ type: "content_block_stop", index: 0 }),
      },
      {
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: {
            input_tokens: 12,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
      {
        event: "message_stop",
        data: JSON.stringify({ type: "message_stop" }),
      },
    ]);

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("toolUse");
    expect(result.errorMessage).toBeUndefined();

    const toolCall = result.content.find((block): block is ToolCall => block.type === "toolCall");
    expect(toolCall).toBeDefined();
    expect(toolCall?.arguments).toEqual({
      path: "A\\H",
      text: "col1\tcol2",
    });
  });

  it("preserves content from content_block_start events", async () => {
    const model = getModel("anthropic", "claude-haiku-4-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
    });
    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_initial_content",
            usage: {
              input_tokens: 12,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        }),
      },
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "Initial text" },
        }),
      },
      {
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: " plus delta" },
        }),
      },
      { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "thinking",
            thinking: "Initial thinking",
            signature: "initial signature",
          },
        }),
      },
      {
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 1,
          delta: { type: "thinking_delta", thinking: " plus delta" },
        }),
      },
      {
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 1,
          delta: { type: "signature_delta", signature: " plus delta" },
        }),
      },
      { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 1 }) },
      {
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: {
            input_tokens: 12,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
      { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
    ]);

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.content).toEqual([
      { type: "text", text: "Initial text plus delta" },
      {
        type: "thinking",
        thinking: "Initial thinking plus delta",
        thinkingSignature: "initial signature plus delta",
      },
    ]);
  });

  it("preserves refusal stop details from message_delta", async () => {
    const model = getModel("anthropic", "claude-fable-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "blocked request", timestamp: Date.now() }],
    });
    const explanation =
      "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. To learn more, provide feedback, or request an exemption based on how you use Claude, visit our help center: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude.";
    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_01XFUDYJgAACzvnptvVoYEL",
            usage: {
              input_tokens: 412,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        }),
      },
      {
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          delta: {
            stop_reason: "refusal",
            stop_details: {
              type: "refusal",
              category: "cyber",
              explanation,
            },
          },
          usage: {
            input_tokens: 412,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
      {
        event: "message_stop",
        data: JSON.stringify({ type: "message_stop" }),
      },
    ]);

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.rawStopReason).toBe("refusal");
    expect(result.errorMessage).toBe(explanation);
  });

  it("preserves sensitive stop reasons with a descriptive error message", async () => {
    const model = getModel("anthropic", "claude-haiku-4-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "blocked request", timestamp: Date.now() }],
    });
    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_sensitive",
            usage: {
              input_tokens: 12,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        }),
      },
      {
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "sensitive" },
          usage: {
            input_tokens: 12,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
      {
        event: "message_stop",
        data: JSON.stringify({ type: "message_stop" }),
      },
    ]);

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.rawStopReason).toBe("sensitive");
    expect(result.errorMessage).toBe("Provider stopped with: sensitive");
  });

  it("treats message_delta without usage as a no-op for usage accumulation", async () => {
    const model = getModel("anthropic", "claude-haiku-4-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
    });
    const response = createSseResponse(
      minimalAnthropicEvents.map((event) =>
        event.event === "message_delta"
          ? {
              event: "message_delta",
              data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
            }
          : event,
      ),
    );

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(result.usage.input).toBe(12);
    expect(result.usage.totalTokens).toBe(12);
  });

  function readUsage(start: unknown, ...deltas: unknown[]) {
    const response = createSseResponse([
      {
        event: "message_start",
        data: JSON.stringify({ type: "message_start", message: { id: "msg", usage: start } }),
      },
      ...minimalAnthropicEvents.slice(1, 4),
      ...deltas.map((usage, i) => ({
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: i === deltas.length - 1 ? "end_turn" : null },
          usage,
        }),
      })),
      minimalAnthropicEvents[5],
    ]);
    return streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    }).result();
  }

  it.each([
    { start: undefined, delta: undefined, available: false, input: 0, output: 0 },
    { start: undefined, delta: { output_tokens: 3 }, available: true, input: 0, output: 3 },
    { start: { input_tokens: "12" }, delta: { output_tokens: 5 }, available: true, input: 0, output: 5 },
    { start: { input_tokens: 12 }, delta: { output_tokens: "5" }, available: true, input: 12, output: 0 },
    { start: { input_tokens: -1 }, delta: { output_tokens: 0.5 }, available: false, input: 0, output: 0 },
  ])(
    "preserves text with missing or invalid usage in $start and $delta",
    async ({ start, delta, available, input, output }) => {
      const result = await readUsage(start, delta);
      expect(result).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "Hello" }],
        usageAvailable: available,
        usage: { input, output, totalTokens: input + output },
      });
      expect(result.cacheUsageAvailable).not.toBe(true);
    },
  );

  it("keeps prior cumulative counts when a delta contains invalid counters or breakdowns", async () => {
    const start = {
      input_tokens: 10,
      output_tokens: 1,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 6,
      cache_creation: { ephemeral_1h_input_tokens: 2 },
    };
    const deltas = [
      {
        input_tokens: Number.MAX_SAFE_INTEGER + 1,
        output_tokens: 5,
        cache_read_input_tokens: "4",
        cache_creation_input_tokens: -1,
        cache_creation: { ephemeral_1h_input_tokens: 99 },
        output_tokens_details: { thinking_tokens: 3 },
      },
      { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens_details: { thinking_tokens: 99 } },
      { output_tokens: 2.5, output_tokens_details: { thinking_tokens: 99 } },
    ];
    const result = await readUsage(start, ...deltas);
    expect(result).toMatchObject({
      stopReason: "stop",
      usageAvailable: true,
      cacheUsageAvailable: true,
      usage: {
        input: 10,
        output: 5,
        reasoning: 3,
        cacheRead: 4,
        cacheWrite: 6,
        cacheWrite1h: 2,
        totalTokens: 25,
      },
    });
    expect(result.usage.cost.total).toBeCloseTo((10 * 5 + 5 * 25 + 4 * 0.5 + 4 * 6.25 + 2 * 10) / 1e6, 10);
  });

  it("ignores late tool calls and errors in the same chunk after message_stop", async () => {
    const response = createSseResponse([
      ...minimalAnthropicEvents,
      {
        event: "content_block_start",
        data: JSON.stringify({
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "late", name: "write", input: { value: "late" } },
        }),
      },
      { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 1 }) },
      { event: "error", data: "late provider error" },
    ]);
    const stream = streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    });
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    expect(types).not.toContain("toolcall_start");
    expect(types).not.toContain("toolcall_end");
    expect(await stream.result()).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "Hello" }],
    });
  });

  it("releases the reader at message_stop without requiring another read or EOF", async () => {
    const chunk = await createSseResponse(minimalAnthropicEvents).text();
    let reads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (++reads === 1) controller.enqueue(new TextEncoder().encode(`${chunk}\n`));
          else controller.error(new Error("Unexpected read after message_stop"));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const stream = streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(new Response(body)),
    });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(reads).toBe(1);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it.each([
    ["message_stop", "stop"],
    ["provider error", "error"],
    ["abort before read", "aborted"],
    ["abort during read", "aborted"],
  ])("settles %s and releases the reader before a stalled cancel rejects", async (mode, reason) => {
    const abort = new AbortController();
    const cancelling = deferred();
    const release = deferred();
    const chunk =
      mode === "provider error"
        ? 'event: error\ndata: {"error":{"message":"provider failed"}}\n\n'
        : `${await createSseResponse(minimalAnthropicEvents).text()}\n`;
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (mode === "abort during read") abort.abort();
          else controller.enqueue(new TextEncoder().encode(chunk));
        },
        async cancel() {
          cancellations++;
          cancelling.resolve();
          await release.promise;
          throw new Error("late cancellation failure");
        },
      },
      { highWaterMark: 0 },
    );
    const result = streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(new Response(body)),
      signal: abort.signal,
      onResponse: () => {
        if (mode === "abort before read") abort.abort();
      },
    }).result();
    await cancelling.promise;
    try {
      const early = await Promise.race([result, setImmediate()]);
      expect(early?.stopReason).toBe(reason);
      if (reason === "error") expect(early?.errorMessage).toContain("provider failed");
      expect(body.locked).toBe(false);
      expect(cancellations).toBe(1);
    } finally {
      release.resolve();
      await result;
      await setImmediate();
    }
  });

  it.each([
    ["message_stop", "before message_stop"],
    ["message_delta", "without a stop reason"],
  ])("rejects a stream missing %s", async (omitted, reason) => {
    const response = createSseResponse(minimalAnthropicEvents.filter(({ event }) => event !== omitted));
    const stream = streamAnthropic(getModel(), normalizeContext({ messages: [] }), {
      client: createFakeAnthropicClient(response),
    });
    expect(await stream.result()).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining(reason),
    });
  });

  it("ignores unknown SSE events after message_stop", async () => {
    const model = getModel("anthropic", "claude-haiku-4-5");
    const context = normalizeContext({
      messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
    });
    const response = createSseResponse([
      ...minimalAnthropicEvents,
      { event: "done", data: "[DONE]" },
      { event: "proxy.stats", data: "not json" },
    ]);

    const stream = streamAnthropic(model, context, {
      client: createFakeAnthropicClient(response),
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
  });
});
