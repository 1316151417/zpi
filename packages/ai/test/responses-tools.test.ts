import { Agent, type AgentTool } from "@zpi-dev/agent";
import { streamSimple } from "@zpi-dev/ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";

const call = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "write",
  arguments: '{"value":"one","count":1}',
  status: "completed",
};
const added = { type: "response.output_item.added", item: { ...call, status: "in_progress", arguments: "" } };
const second = { ...call, id: "fc_2", call_id: "call_2", arguments: '{"value":"two","count":2}' };
const message = { type: "message", id: "msg", content: [{ type: "output_text", text: "ok" }] };
const done = (item: unknown, output_index?: number) => ({
  type: "response.output_item.done",
  item,
  output_index,
});
const argsDone = {
  type: "response.function_call_arguments.done",
  item_id: call.id,
  arguments: call.arguments,
};
const completed = (...output: unknown[]) => ({
  type: "response.completed",
  response: { id: "resp", model: "fake", status: "completed", output },
});

// Count actual tool bodies, not execution_start events (also sent for interrupted calls).
async function run(events: unknown[]) {
  const executions: unknown[] = [];
  const closed: string[] = [];
  let requests = 0;
  const tools: AgentTool[] = ["write", "other"].map((name) => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({ value: Type.String(), count: Type.Number() }),
    metadata: { sideEffectScope: "workspace" },
    async execute(id, input) {
      executions.push({ id, name, input });
      return { content: [{ type: "text", text: "ok" }], details: undefined };
    },
  }));
  const agent = new Agent({
    initialState: { model: { ...fakeModel("https://example.invalid/v1"), api: "openai-responses" }, tools },
    streamFn: (model, context, options) =>
      streamSimple(model, context, {
        ...options,
        apiKey: "fake",
        fetch: async () => {
          const frames =
            requests++ === 0
              ? events
              : [completed({ type: "message", id: "msg", content: [{ type: "output_text", text: "ok" }] })];
          return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        },
      }),
  });
  agent.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end")
      closed.push(event.assistantMessageEvent.toolCall.id);
  });
  await agent.prompt("test");
  const assistant = agent.state.messages.find((message) => message.role === "assistant");
  return { executions, requests, closed, assistant };
}

it.each([
  ["a message replacing a completed tool slot", [done(call, 0), completed(message)]],
  ["a new tool replacing a completed tool slot", [done(call, 0), completed(second)]],
  ["a tool replacing a streamed message slot", [done(message, 0), completed(call)]],
  ["two completed tools in one slot", [done(call, 0), done(second, 0), completed(call, second)]],
  ["a tool moving between slots", [done(call, 0), done(call, 1), completed(call)]],
  ["a tool moving after addition", [{ ...added, output_index: 1 }, done(call, 0), completed(call)]],
  [
    "arguments completed in a different slot",
    [{ ...argsDone, output_index: 1 }, done(call, 0), completed(call)],
  ],
  [
    "an argument fragment reusing a text slot",
    [
      { type: "response.output_text.delta", item_id: "msg", content_index: 0, output_index: 0, delta: "ok" },
      {
        type: "response.function_call_arguments.delta",
        item_id: call.id,
        output_index: 0,
        delta: call.arguments,
      },
      done(call),
      completed(),
    ],
  ],
  ["a text slot replacing a tool before the terminal event", [done(call, 9), done(message, 9), completed()]],
  [
    "an indexed text fragment without an item ID replacing a tool",
    [
      done(call, 0),
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
      completed(),
    ],
  ],
  ["a negative tool index", [done(call, -1), completed()]],
  ["same call ID under another item", [completed(call, { ...call, id: "fc_2" })]],
  ["same call ID after a streamed item", [done(call), completed({ ...call, id: "fc_2" })]],
  ["call replaced by a message", [done(call), completed({ type: "message", id: call.id, content: [] })]],
  ["call replaced by reasoning", [done(call), completed({ type: "reasoning", id: call.id, summary: [] })]],
  ["message replaced by a call", [done({ type: "message", id: call.id, content: [] }), completed(call)]],
  [
    "content part after a call",
    [
      done(call),
      {
        type: "response.content_part.done",
        item_id: call.id,
        content_index: 0,
        part: { type: "output_text", text: "a" },
      },
      completed(),
    ],
  ],
  [
    "message added over a call",
    [done(call), { ...added, item: { type: "message", id: call.id } }, completed()],
  ],
  [
    "text delta followed by a call",
    [{ type: "response.output_text.delta", item_id: call.id, content_index: 0, delta: "a" }, completed(call)],
  ],
  [
    "early arguments followed by a message and a separate call",
    [argsDone, completed({ type: "message", id: call.id, content: [] }, { ...call, id: "fc_2" })],
  ],
  ["changed name", [added, completed({ ...call, name: "other" })]],
  ["changed call ID", [added, completed({ ...call, call_id: "call_2" })]],
  [
    "changed namespace",
    [{ ...added, item: { ...added.item, namespace: "first" } }, completed({ ...call, namespace: "second" })],
  ],
  ["changed final arguments", [done(call), completed({ ...call, arguments: '{"value":"two","count":1}' })]],
  [
    "changed arguments after item completion",
    [done(call), { ...argsDone, arguments: "{}" }, completed(call)],
  ],
  ["contradictory arguments.done", [added, argsDone, done({ ...call, arguments: "{}" }), completed(call)]],
  ["malformed arguments.done", [added, { ...argsDone, arguments: false }, completed(call)]],
  ["incomplete item with valid JSON", [completed({ ...call, status: "incomplete" })]],
  ["unfinished terminal item", [done(call), completed({ ...call, status: "in_progress" })]],
  ["ambiguous call ID", [completed({ ...call, call_id: "call_1|different" })]],
  ["blank name", [completed({ ...call, name: " " })]],
  ["invalid call ID", [completed({ ...call, call_id: 7 })]],
])("rejects %s without executing a side effect", async (_, frames) => {
  const result = await run(frames);
  expect(result.executions).toEqual([]);
  expect(result.requests).toBe(1);
  expect(result.assistant).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringMatching(/tool call/i),
  });
  expect(result.closed.length).toBeLessThanOrEqual(1);
});

it("does not execute calls when the completion event reports a failed response", async () => {
  const result = await run([
    done(call),
    { type: "response.completed", response: { ...completed(call).response, status: "failed" } },
  ]);
  expect(result.executions).toEqual([]);
  expect(result.assistant).toMatchObject({ stopReason: "error" });
  expect(result.requests).toBe(1);
});

it("propagates a terminal provider error before accepting any calls", async () => {
  const event = completed(call);
  const error = { code: "invalid_request_error", message: "Generation failed" };
  const result = await run([done(call), { ...event, response: { ...event.response, error } }]);
  expect(result.executions).toEqual([]);
  expect(result.requests).toBe(1);
  expect(result.assistant).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining(error.message),
  });
});

it("does not close an incomplete item even when a token limit cuts off valid JSON", async () => {
  const item = { ...call, status: "incomplete" };
  const result = await run([
    added,
    argsDone,
    done(item),
    {
      type: "response.incomplete",
      response: {
        ...completed(item).response,
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
    },
  ]);
  expect(result.assistant).toMatchObject({ stopReason: "length", content: [] });
  expect(result.executions).toEqual([]);
  expect(result.closed).toEqual([]);
  expect(result.requests).toBe(1);
});

const blank = { ...call, arguments: "" };
it.each([
  [
    "sparse indexed events without a terminal echo",
    [{ ...argsDone, output_index: 7 }, done(blank, 7), completed()],
  ],
  ["an omitted output index with a preceding terminal message", [done(call), completed(message, call)]],
  ["a sparse slot echoed without the preceding slots", [done(call, 7), completed(call)]],
  ["repeated events for the same slot", [done(call, 1), done(call, 1), completed(message, call)]],
  ["arguments.done without deltas", [added, argsDone, done(blank), completed(blank)]],
  ["late arguments.done", [added, done(blank), argsDone, completed()]],
  [
    "early fragments",
    [
      { type: "response.function_call_arguments.delta", item_id: call.id, delta: '{"value":' },
      added,
      { type: "response.function_call_arguments.delta", item_id: call.id, delta: '"one","count":1}' },
      done(blank),
      completed(),
    ],
  ],
  [
    "duplicate events with equivalent JSON",
    [
      done(call),
      added,
      argsDone,
      done(call),
      completed({ ...call, arguments: '{ "count": 1, "value": "one" }' }),
    ],
  ],
  ["omitted status", [completed({ ...call, status: undefined })]],
  [
    "null error and omitted response status",
    [
      {
        type: "response.completed",
        response: { ...completed(call).response, status: undefined, error: null },
      },
    ],
  ],
])("executes one side effect for %s", async (_, frames) => {
  const result = await run(frames);
  expect(result.executions).toEqual([
    { id: "call_1|fc_1", name: "write", input: { value: "one", count: 1 } },
  ]);
  expect(result.closed).toEqual(["call_1|fc_1"]);
  expect(result.assistant).toMatchObject({ stopReason: "toolUse" });
  expect(result.requests).toBe(2);
});

it.each([true, false])(
  "keeps interleaved calls distinct when completions arrive in reverse order (indexed: %s)",
  async (indexed) => {
    const firstIndex = indexed ? 0 : undefined;
    const secondIndex = indexed ? 1 : undefined;
    const result = await run([
      { ...added, output_index: firstIndex },
      { ...added, output_index: secondIndex, item: { ...second, arguments: "" } },
      { ...argsDone, item_id: second.id, output_index: secondIndex, arguments: second.arguments },
      { ...argsDone, output_index: firstIndex },
      done({ ...second, arguments: "" }, secondIndex),
      done(blank, firstIndex),
      completed(call, second),
    ]);
    expect(result.closed).toEqual(["call_2|fc_2", "call_1|fc_1"]);
    expect(result.executions).toEqual([
      { id: "call_1|fc_1", name: "write", input: { value: "one", count: 1 } },
      { id: "call_2|fc_2", name: "write", input: { value: "two", count: 2 } },
    ]);
  },
);
