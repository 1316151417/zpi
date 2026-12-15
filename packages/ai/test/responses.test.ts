import { emptyAssistant, normalizeContext, presetModels, streamSimple } from "@zpi-dev/ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { responsesInput } from "../src/api/openai-responses.ts";
import type { Message, Model } from "../src/types.ts";

export const responsesModel = (): Model => ({
  ...fakeModel("https://api.openai.com/v1"),
  api: "openai-responses",
  auth: "chatgpt",
  compat: { supportsReasoningEffort: true },
});
const textItem = {
  type: "message",
  id: "msg_test",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "你好", annotations: [] }],
};
const reasonItem = {
  type: "reasoning",
  id: "rs_test",
  summary: [{ type: "summary_text", text: "计划" }],
  encrypted_content: "encrypted-reasoning",
};
const callItem = {
  type: "function_call",
  id: "fc_test",
  call_id: "call_test",
  name: "read",
  namespace: "ZPI",
  arguments: '{"path":"README.md"}',
  status: "completed",
};
function terminal(output: unknown[], type = "response.completed", reason?: string) {
  return {
    type,
    response: {
      id: "resp_test",
      model: "fake",
      status: type === "response.completed" ? "completed" : "incomplete",
      output,
      usage: {
        input_tokens: 10,
        output_tokens: 7,
        total_tokens: 17,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
      ...(reason ? { incomplete_details: { reason } } : {}),
    },
  };
}
function sse(events: unknown[]) {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

it.each([false, true])("round-trips each assistant phase with streamed deltas=%s", async (streamed) => {
  const items = [
    {
      ...textItem,
      id: "msg_progress",
      phase: "commentary",
      content: [{ type: "output_text", text: "Checking" }],
    },
    {
      ...textItem,
      id: "msg_answer",
      phase: "final_answer",
      content: [{ type: "output_text", text: "Result" }],
    },
  ];
  const model = responsesModel();
  const result = await streamSimple(model, normalizeContext({ messages: [] }), {
    apiKey: "fake",
    fetch: (async () =>
      sse([
        ...items.flatMap((item) => [
          ...(streamed
            ? [
                {
                  type: "response.output_text.delta",
                  item_id: item.id,
                  content_index: 0,
                  delta: item.content[0].text,
                },
              ]
            : []),
          { type: "response.output_item.done", item },
        ]),
        terminal(items),
      ])) as typeof fetch,
  }).result();
  expect(result.content).toEqual([
    { type: "text", text: "Checking", textSignature: "msg_progress", phase: "commentary" },
    { type: "text", text: "Result", textSignature: "msg_answer", phase: "final_answer" },
  ]);
  const context = normalizeContext({ messages: [JSON.parse(JSON.stringify(result))] });
  expect(responsesInput(model, context)).toEqual([
    { role: "assistant", content: "Checking", phase: "commentary" },
    { role: "assistant", content: "Result", phase: "final_answer" },
  ]);
  expect(responsesInput({ ...model, id: "other" }, context)).toEqual([
    { role: "assistant", content: "Checking" },
    { role: "assistant", content: "Result" },
  ]);
});

it("finishes a completed response without waiting for transport EOF", async () => {
  let transport: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      transport = controller;
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(terminal([textItem]))}\n\n`));
    },
    cancel() {
      cancelled = true;
    },
  });
  try {
    const result = await streamSimple(
      responsesModel(),
      normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
      {
        apiKey: "fake",
        streamIdleTimeoutMs: 100,
        fetch: (async () =>
          new Response(body, { headers: { "content-type": "text/event-stream" } })) as typeof fetch,
      },
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toMatchObject([{ type: "text", text: "你好" }]);
    expect(result.usage.totalTokens).toBe(17);
    expect(cancelled).toBe(true);
  } finally {
    try {
      transport?.close();
    } catch {
      /* The adapter already cancelled the completed transport. */
    }
  }
});

describe("Responses protocol and portable transcripts", () => {
  it("counts text accompanying image input in the request context breakdown", async () => {
    const result = await streamSimple(
      responsesModel(),
      normalizeContext({
        systemPrompt: "instructions",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this screenshot" },
              { type: "image", data: "aA==", mimeType: "image/png" },
            ],
            timestamp: 0,
          },
        ],
      }),
      { apiKey: "fake", fetch: (async () => sse([terminal([textItem])])) as typeof fetch },
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(result.contextBreakdown?.find((item) => item.source === "messages")?.chars).toBe(
      "Describe this screenshot".length,
    );
    expect(result.contextBreakdown?.find((item) => item.source === "system_prompt")?.chars).toBe(
      "instructions".length,
    );
  });
  it("keeps Responses cache affinity stable across retries and repeated requests", async () => {
    const sessionId = "b8aef346-bf4b-43b0-9b0d-d437054d9418";
    const requests: { body: Record<string, unknown>; headers: Headers }[] = [];
    const fetcher = (async (_url, init) => {
      requests.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      return requests.length === 1
        ? new Response('{"error":{"message":"retry"}}', {
            status: 503,
            headers: { "content-type": "application/json", "retry-after-ms": "1" },
          })
        : sse([terminal([textItem])]);
    }) as typeof fetch;
    for (let turn = 0; turn < 2; turn++) {
      const result = await streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
        apiKey: "fake",
        sessionId,
        fetch: fetcher,
      }).result();
      expect(result.stopReason).toBe("stop");
    }
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.body.prompt_cache_key).toBe(sessionId);
      expect(request.headers.get("session_id")).toBe(sessionId);
      expect(request.headers.get("x-client-request-id")).toBe(sessionId);
    }
  });
  it("defaults verbosity only for supported Responses models and preserves explicit text settings", async () => {
    const saved = { ...responsesModel(), id: "gpt-6.3-astra" };
    const api = { ...saved, auth: undefined };
    const cases: [Model, string | undefined][] = [
      [saved, "low"],
      [api, "low"],
      [{ ...api, baseUrl: "https://other.example/v1" }, undefined],
      [responsesModel(), undefined],
      [{ ...saved, compat: { supportsVerbosity: false } }, undefined],
      [{ ...responsesModel(), compat: { supportsVerbosity: true } }, "low"],
      [{ ...saved, samplingParams: { text: { verbosity: "high" } } }, "high"],
    ];
    for (const [model, expected] of cases) {
      let request: Record<string, unknown> = {};
      const result = await streamSimple(model, normalizeContext({ messages: [] }), {
        apiKey: "fake",
        samplingParams: { response_format: { type: "json_object" } },
        fetch: (async (_url, options) => {
          request = JSON.parse(String(options?.body));
          return sse([terminal([textItem])]);
        }) as typeof fetch,
      }).result();
      expect(result.stopReason).toBe("stop");
      expect(request.text).toStrictEqual({
        format: { type: "json_object" },
        ...(expected ? { verbosity: expected } : {}),
      });
    }
  });
  it("requests summaries for custom reasoning objects and final request overrides", async () => {
    for (const override of [undefined, { effort: "high" }, { effort: "high", summary: "detailed" }]) {
      let request: Record<string, unknown> = {};
      const model: Model = {
        ...responsesModel(),
        reasoningConfig: { levels: ["balanced"], map: '{"reasoning": {"effort": "medium"}}' },
      };
      const result = await streamSimple(model, normalizeContext({ messages: [] }), {
        apiKey: "fake",
        reasoning: "balanced",
        onPayload: (payload) => ({ ...(payload as object), ...(override ? { reasoning: override } : {}) }),
        fetch: (async (_url, options) => {
          request = JSON.parse(String(options?.body));
          return sse([terminal([textItem])]);
        }) as typeof fetch,
      }).result();
      expect(result.stopReason).toBe("stop");
      expect(request.reasoning).toEqual({
        effort: override?.effort ?? "medium",
        summary: override?.summary ?? "auto",
      });
      expect(result.providerThinkingLevel).toBe(override?.effort ?? "medium");
    }
  });
  it.each([
    [{ type: "response.reasoning_summary_text.done", item_id: "rs_test", summary_index: 0, text: "计划" }],
    [
      {
        type: "response.reasoning_summary_part.done",
        item_id: "rs_test",
        summary_index: 0,
        part: { type: "summary_text", text: "计划" },
      },
    ],
    [{ type: "response.output_item.done", item: reasonItem }],
    [
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_test",
        summary_index: 0,
        delta: "计",
      },
    ],
  ])("fills completed summaries even after an empty or partial reasoning start", async (...events) => {
    const result = await streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      apiKey: "fake",
      fetch: (async () =>
        sse([
          { type: "response.output_item.added", item: { ...reasonItem, summary: [] } },
          ...events,
          terminal([reasonItem, textItem]),
        ])) as typeof fetch,
    }).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "计划",
      thinkingSignature: JSON.stringify(reasonItem),
    });
  });
  it.each(["delta", "text.done", "part.done", "item.done", "terminal"])(
    "groups summaries by reasoning item with %s events and preserves tool calls and replay",
    async (delivery) => {
      const item = {
        ...reasonItem,
        summary: ["检查记录", "检查覆盖范围", "汇总结果"].map((text) => ({ type: "summary_text", text })),
      };
      const next = { ...reasonItem, id: "rs_next" };
      const summaryEvents = item.summary.flatMap((part, summary_index) => {
        const base = { item_id: item.id, summary_index };
        return delivery === "delta"
          ? [
              { ...base, type: "response.reasoning_summary_text.delta", delta: part.text.slice(0, 1) },
              { ...base, type: "response.reasoning_summary_text.delta", delta: part.text.slice(1) },
              { ...base, type: "response.reasoning_summary_text.done", text: part.text },
              { ...base, type: "response.reasoning_summary_part.done", part },
            ]
          : delivery === "text.done"
            ? [{ ...base, type: "response.reasoning_summary_text.done", text: part.text }]
            : delivery === "part.done"
              ? [{ ...base, type: "response.reasoning_summary_part.done", part }]
              : [];
      });
      const stream = streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
        apiKey: "fake",
        fetch: (async () =>
          sse([
            ...(delivery === "terminal"
              ? []
              : [
                  { type: "response.output_item.added", item: { ...item, summary: [] } },
                  ...summaryEvents,
                  { type: "response.output_item.done", item },
                ]),
            terminal([item, textItem, next, callItem]),
          ])) as typeof fetch,
      });
      const starts: number[] = [];
      const ends: string[] = [];
      const deltas: string[] = [];
      for await (const event of stream) {
        if (event.type === "thinking_start") starts.push(event.contentIndex);
        if (event.type === "thinking_end") ends.push(event.content);
        if (event.type === "thinking_delta" && event.contentIndex === 0) deltas.push(event.delta);
      }
      const text = "检查记录\n\n检查覆盖范围\n\n汇总结果";
      const result = await stream.result();
      expect(result.stopReason).toBe("toolUse");
      expect(result.content).toMatchObject([
        { type: "thinking", thinking: text, thinkingSignature: JSON.stringify(item) },
        { type: "text", text: "你好" },
        { type: "thinking", thinking: "计划", thinkingSignature: JSON.stringify(next) },
        { type: "toolCall", name: "read", arguments: { path: "README.md" } },
      ]);
      expect(starts).toEqual([0, 2]);
      expect(ends).toEqual([text, "计划"]);
      expect(deltas.join("")).toBe(text);
      const replay = responsesInput(responsesModel(), normalizeContext({ messages: [result] }));
      expect(replay.filter((entry) => entry.type === "reasoning")).toEqual([item, next]);
      expect(replay.filter((entry) => entry.type === "function_call")).toMatchObject([
        { call_id: callItem.call_id, name: "read", arguments: callItem.arguments },
      ]);
    },
  );
  it("keeps streamed summaries when the completed reasoning item omits summary text", async () => {
    const item = { ...reasonItem, summary: [] };
    const result = await streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      apiKey: "fake",
      fetch: (async () =>
        sse([
          ...["检查记录", "汇总结果"].map((delta, summary_index) => ({
            type: "response.reasoning_summary_text.delta",
            item_id: item.id,
            summary_index,
            delta,
          })),
          terminal([item, textItem]),
        ])) as typeof fetch,
    }).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "检查记录\n\n汇总结果",
      thinkingSignature: JSON.stringify(item),
    });
  });
  it("keeps all streamed summary parts in one block when the response fails", async () => {
    const stream = streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      apiKey: "fake",
      maxRetries: 0,
      fetch: (async () =>
        sse([
          { type: "response.output_item.added", item: { ...reasonItem, summary: [] } },
          ...["检查记录", "检查覆盖范围"].map((delta, summary_index) => ({
            type: "response.reasoning_summary_text.delta",
            item_id: reasonItem.id,
            summary_index,
            delta,
          })),
          { type: "response.failed", response: { error: { code: "server_error", message: "failed" } } },
        ])) as typeof fetch,
    });
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    expect(result.content).toEqual([{ type: "thinking", thinking: "检查记录\n\n检查覆盖范围" }]);
  });
  it("preserves reasoning_text events and completed content when no summary is returned", async () => {
    const item = {
      ...reasonItem,
      summary: [],
      content: ["计划", "核对"].map((text) => ({ type: "reasoning_text", text })),
    };
    const stream = streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      apiKey: "fake",
      fetch: (async () =>
        sse([
          { type: "response.output_item.added", item: { ...item, content: [] } },
          { type: "response.reasoning_text.delta", item_id: item.id, content_index: 0, delta: "计" },
          { type: "response.reasoning_text.done", item_id: item.id, content_index: 0, text: "计划" },
          { type: "response.reasoning_text.delta", item_id: item.id, content_index: 1, delta: "核" },
          { type: "response.reasoning_text.done", item_id: item.id, content_index: 1, text: "核对" },
          { type: "response.output_item.done", item },
          terminal([item, textItem]),
        ])) as typeof fetch,
    });
    const deltas: string[] = [];
    for await (const event of stream) if (event.type === "thinking_delta") deltas.push(event.delta);
    expect(deltas.join("")).toBe("计划\n\n核对");
    expect((await stream.result()).content[0]).toEqual({
      type: "thinking",
      thinking: "计划\n\n核对",
      thinkingSignature: JSON.stringify(item),
    });
  });
  it.each(["openai-chatgpt", "openai-api"])("sends each %s GPT effort through Responses", async (preset) => {
    for (const metadata of presetModels(preset)) {
      const model: Model = {
        ...responsesModel(),
        ...metadata,
        auth: preset === "openai-chatgpt" ? "chatgpt" : undefined,
        input: ["text", "image"],
        reasoning: true,
      };
      for (const effort of [
        undefined,
        ...(metadata.thinkingLevelMap?.off === "none" ? ["off" as const] : []),
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ] as const) {
        let request: Record<string, unknown> = {};
        const result = await streamSimple(model, normalizeContext({ messages: [] }), {
          apiKey: "fake",
          reasoning: effort,
          fetch: (async (_url, options) => {
            request = JSON.parse(String(options?.body));
            return sse([terminal([textItem])]);
          }) as typeof fetch,
        }).result();
        expect(result.stopReason).toBe("stop");
        expect(request.reasoning).toMatchObject({ effort: effort === "off" ? "none" : (effort ?? "medium") });
        expect(request.max_output_tokens).toBe(preset === "openai-api" ? model.maxTokens : undefined);
        expect(request.max_tokens).toBeUndefined();
        expect(request.max_completion_tokens).toBeUndefined();
      }
    }
  });
  it("streams text, reasoning, tools and usage; replays encrypted reasoning only to its originating model", async () => {
    let body: Record<string, unknown> = {};
    const model = responsesModel();
    const stream = streamSimple(
      model,
      normalizeContext({
        systemPrompt: "instructions",
        messages: [{ role: "user", content: "read it", timestamp: 0 }],
        tools: [
          { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) },
        ],
      }),
      {
        apiKey: "oauth-secret",
        reasoning: "high",
        maxTokens: 100,
        temperature: 0.5,
        samplingParams: { previous_response_id: "must-not-send", metadata: { test: true } },
        fetch: (async (_url, init) => {
          body = JSON.parse(String(init?.body));
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oauth-secret");
          return sse([
            { type: "response.output_text.delta", item_id: "msg_test", content_index: 0, delta: "你好" },
            { type: "response.output_item.done", item: textItem },
            {
              type: "response.reasoning_summary_text.delta",
              item_id: "rs_test",
              summary_index: 0,
              delta: "计划",
            },
            { type: "response.output_item.done", item: reasonItem },
            { type: "response.output_item.added", item: { ...callItem, arguments: "" } },
            { type: "response.function_call_arguments.delta", item_id: "fc_test", delta: '{"path":' },
            { type: "response.function_call_arguments.delta", item_id: "fc_test", delta: '"README.md"}' },
            { type: "response.output_item.done", item: callItem },
            terminal([textItem, reasonItem, callItem]),
          ]);
        }) as typeof fetch,
      },
    );
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    const output = await stream.result();
    expect(output.stopReason).toBe("toolUse");
    expect(output.content).toEqual([
      { type: "text", text: "你好", textSignature: "msg_test" },
      { type: "thinking", thinking: "计划", thinkingSignature: JSON.stringify(reasonItem) },
      {
        type: "toolCall",
        id: "call_test|fc_test",
        namespace: "ZPI",
        name: "read",
        arguments: { path: "README.md" },
      },
    ]);
    expect(output.usage).toMatchObject({ input: 8, cacheRead: 2, output: 7, reasoning: 3, totalTokens: 17 });
    expect(types).toContain("toolcall_delta");
    expect(types.at(-1)).toBe("done");
    expect(body).toMatchObject({
      store: false,
      stream: true,
      instructions: "instructions",
      reasoning: { effort: "high" },
      tools: [{ type: "namespace", name: "ZPI" }],
    });
    for (const key of ["max_output_tokens", "temperature", "metadata", "previous_response_id"])
      expect(body).not.toHaveProperty(key);
    const history: Message[] = [
      output,
      {
        role: "toolResult",
        toolCallId: "call_test|fc_test",
        toolName: "read",
        content: [{ type: "text", text: "file contents" }],
        isError: false,
        timestamp: 0,
      },
    ];
    expect(responsesInput(model, normalizeContext({ messages: history }))).toContainEqual(reasonItem);
    const changed = responsesInput({ ...model, id: "other" }, normalizeContext({ messages: history }));
    expect(changed.some((item) => item.type === "reasoning")).toBe(false);
    expect(changed).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
        call_id: "call_test",
        output: "file contents",
      }),
    );
    let reverse: Record<string, unknown> = {};
    const completions = { ...model, api: "openai-completions", auth: undefined };
    await streamSimple(completions, normalizeContext({ messages: history }), {
      apiKey: "key",
      fetch: (async (_url, init) => {
        reverse = JSON.parse(String(init?.body));
        return sse([
          {
            id: "reply",
            model: "other",
            choices: [{ index: 0, delta: { content: "continued" }, finish_reason: "stop" }],
          },
        ]);
      }) as typeof fetch,
    }).result();
    expect(reverse.messages).toContainEqual(
      expect.objectContaining({ role: "tool", tool_call_id: "call_test", content: "file contents" }),
    );
    expect(JSON.stringify(reverse)).not.toContain("encrypted-reasoning");
    expect(JSON.stringify(reverse)).not.toContain("fc_test");
  });
  it("round-trips OpenAI → DeepSeek → OpenAI with reasoning, paired tools and isolated credentials", async () => {
    const openai = { ...responsesModel(), provider: "openai" };
    const deepseek: Model = {
      ...fakeModel("https://api.deepseek.com"),
      ...presetModels("deepseek")[0],
      provider: "deepseek",
      input: ["text", "image"],
    };
    const history: Message[] = [];
    const requests: Record<string, unknown>[] = [];
    const tools = [{ name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) }];
    const fetcher = (async (url, init) => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(request);
      const responses = String(url).endsWith("/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${responses ? "openai-key" : "deepseek-key"}`,
      );
      expect(new Headers(init?.headers).get("session_id")).toBe(responses ? "roundtrip-session" : null);
      if (responses) expect(request.prompt_cache_key).toBe("roundtrip-session");
      else expect(request).not.toHaveProperty("prompt_cache_key");
      if (responses) {
        const returned = requests.length > 4;
        const item = returned ? { ...callItem, id: "fc_return", call_id: "call_return" } : callItem;
        const reasoning = returned ? { ...reasonItem, id: "rs_return" } : reasonItem;
        return sse([terminal(requests.length % 2 ? [reasoning, item] : [textItem])]);
      }
      const tool = requests.length === 3;
      return sse([
        {
          id: "deepseek-reply",
          choices: [
            {
              index: 0,
              delta: tool
                ? {
                    reasoning_content: "DeepSeek tool reasoning",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_deepseek",
                        type: "function",
                        function: { name: "read", arguments: '{"path":"README.md"}' },
                      },
                    ],
                  }
                : { reasoning_content: "DeepSeek final reasoning", content: "DeepSeek answer" },
              finish_reason: tool ? "tool_calls" : "stop",
            },
          ],
        },
      ]);
    }) as typeof fetch;
    for (const model of [openai, deepseek, openai]) {
      history.push({ role: "user", content: "read and continue", timestamp: 0 });
      for (let step = 0; step < 2; step++) {
        const before = structuredClone(history);
        const result = await streamSimple(model, normalizeContext({ messages: history, tools }), {
          apiKey: model === openai ? "openai-key" : "deepseek-key",
          sessionId: "roundtrip-session",
          reasoning: "high",
          fetch: fetcher,
        }).result();
        expect(history).toEqual(before);
        expect(result.stopReason).toBe(step ? "stop" : "toolUse");
        history.push(result);
        for (const call of result.content.filter((block) => block.type === "toolCall"))
          history.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: "text", text: "file contents" }],
            isError: false,
            timestamp: 0,
          });
      }
    }
    const deepseekInput = requests[3].messages as Record<string, unknown>[];
    const assistants = deepseekInput.filter((row) => row.role === "assistant");
    expect(assistants.map((row) => row.reasoning_content)).toEqual(["", "", "DeepSeek tool reasoning"]);
    expect(deepseekInput.filter((row) => row.role === "tool").map((row) => row.tool_call_id)).toEqual([
      "call_test",
      "call_deepseek",
    ]);
    expect(JSON.stringify(deepseekInput)).not.toMatch(/encrypted-reasoning|rs_test|fc_test|namespace/);
    expect(deepseekInput).toContainEqual(expect.objectContaining({ content: "计划", role: "assistant" }));
    const returnedInput = requests[4].input as Record<string, unknown>[];
    expect(returnedInput).toContainEqual(reasonItem);
    expect(returnedInput).toContainEqual(
      expect.objectContaining({ type: "function_call", call_id: "call_test", id: "fc_test" }),
    );
    expect(returnedInput).toContainEqual({
      type: "function_call",
      call_id: "call_deepseek",
      name: "read",
      arguments: '{"path":"README.md"}',
      namespace: "ZPI",
    });
    expect(
      returnedInput.filter((row) => row.type === "function_call_output").map((row) => row.call_id),
    ).toEqual(["call_test", "call_deepseek"]);
    expect(JSON.stringify(returnedInput)).toContain("DeepSeek final reasoning");
    expect(JSON.stringify(history)).toContain("encrypted-reasoning");
  });
  it("converts completion tools, images and interrupted turns without changing stored history", () => {
    const assistant = {
      ...emptyAssistant(fakeModel("")),
      stopReason: "toolUse" as const,
      content: [{ type: "toolCall" as const, id: "bad.call/id", name: "read", arguments: {} }],
    };
    const history: Message[] = [
      assistant,
      {
        role: "toolResult",
        toolCallId: "bad.call/id",
        toolName: "read",
        content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        isError: false,
        timestamp: 0,
      },
      { ...assistant, stopReason: "aborted" },
      {
        role: "toolResult",
        toolCallId: "bad.call/id",
        toolName: "read",
        content: [{ type: "text", text: "orphan" }],
        isError: true,
        timestamp: 0,
      },
    ];
    const before = JSON.stringify(history);
    const input = responsesInput(responsesModel(), normalizeContext({ messages: history }));
    expect(input).toContainEqual(
      expect.objectContaining({ type: "function_call", call_id: "bad_call_id", namespace: "ZPI" }),
    );
    expect(JSON.stringify(input)).toContain("data:image/png;base64,abc");
    expect(JSON.stringify(input)).not.toContain("orphan");
    expect(JSON.stringify(history)).toBe(before);
    const interrupted = responsesInput(
      responsesModel(),
      normalizeContext({ messages: [assistant, { role: "user", content: "continue", timestamp: 0 }] }),
    );
    expect(interrupted).toContainEqual(
      expect.objectContaining({ type: "function_call_output", output: "Tool execution was interrupted." }),
    );
  });
  it.each([
    [[{ type: "response.output_text.delta", item_id: "msg", content_index: 0, delta: "partial" }], "error"],
    [
      [
        {
          type: "response.failed",
          response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "oauth-secret" } },
        },
      ],
      "error",
    ],
    [[terminal([], "response.incomplete", "max_output_tokens")], "length"],
    [[terminal([], "response.incomplete", "content_filter")], "error"],
  ])("handles missing completion, usage errors and incomplete responses", async (events, reason) => {
    const output = await streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      apiKey: "oauth-secret",
      fetch: (async () => sse(events)) as typeof fetch,
    }).result();
    expect(output.stopReason).toBe(reason);
    expect(output.errorMessage ?? "").not.toContain("oauth-secret");
  });
  it("resolves fresh credentials per request and reports cancellation", async () => {
    let keys = 0;
    const controller = new AbortController();
    controller.abort();
    const output = await streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      signal: controller.signal,
      getApiKey: async () => {
        keys++;
        return "secret";
      },
    }).result();
    expect(output.stopReason).toBe("aborted");
    expect(keys).toBe(0);
  });
  it("cancels promptly while a shared credential refresh is pending", async () => {
    const controller = new AbortController();
    let release!: (key: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const stream = streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
      signal: controller.signal,
      getApiKey: () => pending,
    });
    controller.abort();
    expect((await stream.result()).stopReason).toBe("aborted");
    release("renewed-key");
  });
});

it("emits safe boundaries only after complete items include authoritative text, phase and reasoning signature", async () => {
  const commentary = {
    ...textItem,
    phase: "partial_answer",
    content: [{ type: "output_text", text: "Authoritative answer", annotations: [] }],
  };
  const stream = streamSimple(responsesModel(), normalizeContext({ messages: [] }), {
    apiKey: "fake",
    fetch: (async () =>
      sse([
        {
          type: "response.reasoning_summary_text.delta",
          item_id: reasonItem.id,
          summary_index: 0,
          delta: "计划",
        },
        {
          type: "response.reasoning_summary_text.done",
          item_id: reasonItem.id,
          summary_index: 0,
          text: "计划",
        },
        { type: "response.output_item.done", item: reasonItem },
        { type: "response.output_text.delta", item_id: textItem.id, content_index: 0, delta: "Draft answer" },
        { type: "response.output_text.done", item_id: textItem.id, content_index: 0, text: "Draft answer" },
        { type: "response.output_item.done", item: commentary },
        terminal([reasonItem, commentary]),
      ])) as typeof fetch,
  });
  const closed = [];
  for await (const event of stream) {
    if (event.type === "thinking_end" || event.type === "text_end") closed.push(structuredClone(event));
  }
  expect(closed).toHaveLength(2);
  expect(closed[0].partial.content[0]).toMatchObject({ thinkingSignature: JSON.stringify(reasonItem) });
  expect(closed[1].partial.content[1]).toMatchObject({
    text: "Authoritative answer",
    phase: "partial_answer",
    textSignature: textItem.id,
  });
  expect(closed[1].content).toBe("Authoritative answer");
  expect(
    responsesInput(responsesModel(), normalizeContext({ messages: [await stream.result()] })).at(-1),
  ).toMatchObject({ phase: "partial_answer" });
});
