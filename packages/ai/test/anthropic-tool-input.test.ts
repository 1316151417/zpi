import { Agent, type AgentTool } from "@zpi-dev/agent";
import { normalizeContext, streamSimple } from "@zpi-dev/ai";
import { stream } from "@zpi-dev/ai/api/anthropic-messages";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { getModel } from "./helpers/anthropic.ts";

const start = { type: "message_start", message: { id: "msg" } };
const finish = { type: "message_delta", delta: { stop_reason: "tool_use" } };
const endTurn = { type: "message_delta", delta: { stop_reason: "end_turn" } };
const stop = { type: "message_stop" };
const close = (index: number | undefined) => ({ type: "content_block_stop", index });
const text = { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } };
const write = (index: number | undefined, id = "one") => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", name: "write", id, input: { value: id } },
});
const args = (index: number, partial_json: unknown = '{"value":"one"}') => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json },
});

type Frame = { type: string; label?: string; [key: string]: unknown };
async function execute(frames: Frame[]) {
  const executions: unknown[] = [];
  let requests = 0;
  const tool: AgentTool = {
    name: "write",
    label: "write",
    description: "write",
    parameters: Type.Object({ value: Type.String() }),
    metadata: { sideEffectScope: "workspace" },
    async execute(id, input) {
      executions.push({ id, input });
      return { content: [{ type: "text", text: "ok" }], details: undefined };
    },
  };
  const agent = new Agent({
    initialState: { model: { ...getModel(), baseUrl: "https://example.invalid/v1" }, tools: [tool] },
    streamFn: (model, context, options) =>
      streamSimple(model, context, {
        ...options,
        apiKey: "fake",
        fetch: async () => {
          const events: Frame[] = requests++ === 0 ? frames : [start, text, close(0), endTurn, stop];
          return new Response(
            events
              .map(
                ({ label, ...frame }) => `event: ${label ?? frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
              )
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }),
  });
  await agent.prompt("test");
  return { executions, requests, assistant: agent.state.messages.find((m) => m.role === "assistant") };
}

const first = [write(0), close(0)];
it.each([
  ["a mislabeled message start", [{ ...start, label: "content_block_stop" }, ...first, finish, stop]],
  ["a mislabeled tool", [start, { ...write(0), label: "message_stop" }, close(0), finish, stop]],
  ["a mislabeled message stop", [start, ...first, finish, { ...stop, label: "content_block_stop" }]],
  [
    "a mislabeled provider error",
    [
      start,
      ...first,
      { label: "message_delta", type: "error", index: 0, error: { message: "provider failed" } },
      finish,
      stop,
    ],
  ],
  ["no message boundaries", [...first, finish]],
  ["missing message_start", [...first, finish, stop]],
  ["missing message_stop", [start, ...first, finish]],
  ["second message_start", [start, ...first, finish, start, write(1, "two"), close(1), finish, stop]],
  ["two starts before the first tool", [start, start, ...first, finish, stop]],
  ["missing tool index", [start, write(undefined), close(undefined), finish, stop]],
  ["negative tool index", [start, write(-1), close(-1), finish, stop]],
  ["reused closed tool slot", [start, ...first, write(0, "two"), close(0), finish, stop]],
  ["reused open slot", [start, write(0), write(0, "two"), close(0), close(0), finish, stop]],
  ["reused text slot", [start, text, close(0), ...first, finish, stop]],
  ["unclosed sibling tool", [start, ...first, write(1, "two"), finish, stop]],
  ["arguments after block stop", [start, ...first, args(0), finish, stop]],
  ["arguments for an unknown slot", [start, write(0), args(1), close(0), finish, stop]],
  [
    "conflicting nonempty initial and streamed input",
    [start, write(0, "two"), args(0), close(0), finish, stop],
  ],
  ["a non-string argument fragment", [start, write(0), args(0, ['{"value":"one"}']), close(0), finish, stop]],
  [
    "text delta for a tool",
    [start, write(0), { ...args(0), delta: { type: "text_delta", text: "other" } }, close(0), finish, stop],
  ],
  ["new tool after stop reason", [start, ...first, finish, write(1, "two"), close(1), stop]],
  ["late block stop", [start, write(0), finish, close(0), stop]],
  ["end_turn with a tool", [start, ...first, endTurn, stop]],
  ["conflicting stop reasons", [start, ...first, endTurn, finish, stop]],
])("prevents tool side effects with %s", async (_, frames) => {
  const result = await execute(frames);
  expect(result.executions).toEqual([]);
  expect(result.requests).toBe(1);
  expect(result.assistant).toMatchObject({ stopReason: "error" });
});

it("allows sparse interleaved tool slots and usage-only updates", async () => {
  const one = write(2);
  const result = await execute([
    start,
    { ...one, content_block: { ...one.content_block, input: undefined } },
    write(8, "two"),
    args(8, ' { "value": "two" } '),
    close(8),
    args(2),
    close(2),
    finish,
    { type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 7 } },
    { type: "message_delta", usage: { output_tokens: 9 } },
    stop,
  ]);
  expect(result.executions).toEqual([
    { id: "one", input: { value: "one" } },
    { id: "two", input: { value: "two" } },
  ]);
  expect(result.assistant).toMatchObject({ stopReason: "toolUse", usage: { output: 9 } });
  expect(result.requests).toBe(2);
});

it("preserves a text-only gateway stream without the outer message frames", async () => {
  expect((await execute([text, close(0), endTurn])).assistant).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "ok" }],
  });
});

it("ignores unknown extension frames without disabling valid tool calls", async () => {
  const result = await execute([
    start,
    { ...write(0, "ignored"), label: "proxy.event" },
    { label: "message_delta", type: "proxy.counter" },
    ...first,
    finish,
    stop,
  ]);
  expect(result.executions).toEqual([{ id: "one", input: { value: "one" } }]);
});

it.each([
  { id: undefined, name: "write", stop: "tool_use" },
  { id: " ", name: "write", stop: "tool_use" },
  { id: 42, name: "write", stop: "tool_use" },
  { id: "tool", name: undefined, stop: "tool_use" },
  { id: "tool", name: " ", stop: "tool_use" },
  { id: "tool", name: ["write"], stop: "tool_use" },
  { id: undefined, name: "write", stop: "max_tokens" },
])("never publishes an invalid tool identity ($id, $name, $stop)", async ({ id, name, stop }) => {
  const body = [
    { type: "message_start", message: { id: "msg", usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "Earlier text" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name, input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  const response = stream(getModel(), normalizeContext({ messages: [] }), {
    apiKey: "test",
    fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  const toolEvents: string[] = [];
  for await (const event of response) if (event.type.startsWith("toolcall_")) toolEvents.push(event.type);
  const result = await response.result();
  expect(toolEvents).toEqual([]);
  expect(result.content).toEqual([{ type: "text", text: "Earlier text" }]);
  expect(result.usage.totalTokens).toBe(7);
  expect(result.stopReason).toBe(stop === "max_tokens" ? "length" : "error");
  if (stop !== "max_tokens") expect(result.errorMessage).toMatch(/tool call/i);
});

it("streams raw tool deltas and only materializes arguments at the explicit block boundary", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value;
    },
  });
  const send = (event: { type: string; [key: string]: unknown }) =>
    controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
  const firstDelta = deferred();
  const content = '中文 🌍\n\\"'.repeat(10000);
  const input = JSON.stringify({ path: "large.ts", content });
  const response = stream(getModel(), normalizeContext({ messages: [] }), {
    apiKey: "test",
    fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  let raw = "";
  let closed = false;
  const consume = (async () => {
    for await (const event of response) {
      if (event.type === "toolcall_delta") {
        raw += event.delta;
        if (raw.length === 127) {
          expect(event.partial.content[0]).toMatchObject({ type: "toolCall", arguments: {} });
          firstDelta.resolve();
        }
      }
      if (event.type === "toolcall_end") {
        closed = true;
        expect(event.toolCall.arguments).toEqual({ path: "large.ts", content });
        expect(event.toolCall).not.toHaveProperty("partialJson");
      }
    }
  })();
  send({ type: "message_start", message: { id: "input", usage: { input_tokens: 1, output_tokens: 0 } } });
  send({
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "write", name: "write", input: {} },
  });
  send({
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: input.slice(0, 127) },
  });
  await firstDelta.promise;
  expect(closed).toBe(false);
  for (let i = 127; i < input.length; i += 127)
    send({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: input.slice(i, i + 127) },
    });
  send({ type: "content_block_stop", index: 0 });
  send({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
  send({ type: "message_stop" });
  controller.close();
  await consume;
  expect(raw).toBe(input);
  expect(closed).toBe(true);
  expect((await response.result()).stopReason).toBe("toolUse");
});
