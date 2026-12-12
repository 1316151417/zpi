import { normalizeContext } from "@zpi-dev/ai";
import { stream } from "@zpi-dev/ai/api/anthropic-messages";
import { expect, it } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { getModel } from "./helpers/anthropic.ts";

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
