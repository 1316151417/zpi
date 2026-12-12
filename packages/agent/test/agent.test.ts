import type { AgentMessage, AgentOptions, AgentTool, StreamFn } from "@zpi-dev/agent";
import { Agent } from "@zpi-dev/agent";
import type { Message } from "@zpi-dev/ai";
import { createAssistantMessageEventStream, emptyAssistant } from "@zpi-dev/ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { deferred, fakeModel } from "../../../tests/fake-server.ts";

const model = fakeModel("http://localhost");
function scripted(calls = true): { streamFn: StreamFn; inputs: Message[][] } {
  let n = 0;
  const inputs: Message[][] = [];
  return {
    inputs,
    streamFn: (_, context) => {
      inputs.push(structuredClone(context.messages));
      const stream = createAssistantMessageEventStream();
      const m = emptyAssistant(model);
      m.content =
        n++ === 0 && calls
          ? [{ type: "toolCall", id: "id", name: "double", arguments: { value: 4 } }]
          : [{ type: "text", text: "done" }];
      m.stopReason = m.content[0].type === "toolCall" ? "toolUse" : "stop";
      stream.push({ type: "start", partial: m });
      stream.push({ type: "done", reason: m.stopReason, message: m });
      return stream;
    },
  };
}
const schema = Type.Object({ value: Type.Number() }, { additionalProperties: false });
const tool: AgentTool<typeof schema> = {
  name: "double",
  label: "Double",
  description: "double",
  parameters: schema,
  async execute(_, p) {
    return { content: [{ type: "text", text: String(p.value * 2) }], details: { value: p.value * 2 } };
  },
};
function make(options: Partial<AgentOptions> = {}, s = scripted()) {
  return {
    agent: new Agent({ initialState: { model, tools: [tool] }, streamFn: s.streamFn, ...options }),
    inputs: s.inputs,
  };
}
describe("Agent execution lifecycle", () => {
  const stages = ["transform", "convert", "key"] as const;
  it.each(stages)("stop during %s prevents later preparation and provider startup", async (stage) => {
    const entered = deferred();
    const release = deferred();
    const calls: string[] = [];
    const prepare = async <T>(step: string, result: T) => {
      calls.push(step);
      if (step === stage) {
        entered.resolve();
        await release.promise;
      }
      return result;
    };
    const { agent, inputs } = make(
      {
        transformContext: (messages) => prepare("transform", messages),
        convertToLlm: (messages) => prepare("convert", messages),
        getApiKey: () => prepare("key", "fake"),
      },
      scripted(false),
    );
    const running = agent.prompt("first");
    await entered.promise;
    agent.abort();
    release.resolve();
    await running;
    expect(inputs).toHaveLength(0);
    expect(calls.splice(0)).toEqual(stages.slice(0, stages.indexOf(stage) + 1));
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "aborted",
      content: [],
    });
    await agent.prompt("next");
    expect(calls).toEqual(stages);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].at(-1)).toMatchObject({ role: "user", content: "next" });
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "stop", content: [{ text: "done" }] });
  });

  it.each(["continue-start", "continue", "message_end"])(
    "stop during %s leaves pending input for the next request",
    async (stage) => {
      const entered = deferred();
      const release = deferred();
      const mail: Message = { role: "user", content: "incoming", timestamp: 2 };
      const inbox = [mail];
      let conversions = 0;
      let selections = 0;
      const prompt: Message = { role: "user", content: "first", timestamp: 1 };
      const { agent, inputs } = make(
        {
          initialState: { model, messages: stage === "message_end" ? [] : [prompt] },
          convertToLlm: async (messages) => {
            conversions++;
            if (stage === "continue") {
              entered.resolve();
              await release.promise;
            }
            return messages;
          },
          getPendingMessages: () => inbox.splice(0),
          getRequestSelection: () => {
            selections++;
            return { model, thinkingLevel: "off" };
          },
        },
        scripted(false),
      );
      agent.subscribe(async (event) => {
        if (stage === "message_end" && event.type === "message_end" && event.message === prompt) {
          entered.resolve();
          await release.promise;
        }
      });
      const run = stage === "message_end" ? agent.prompt(prompt) : agent.continue();
      if (stage !== "continue-start") await entered.promise;
      agent.abort();
      release.resolve();
      await run;
      expect(inbox).toEqual([mail]);
      expect(conversions).toBe(stage === "continue" ? 1 : 0);
      expect(selections).toBe(0);
      expect(inputs).toHaveLength(0);
      expect(agent.state.messages).not.toContain(mail);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
      await agent.prompt("next");
      expect(inbox).toEqual([]);
      expect(selections).toBe(1);
      expect(inputs[0].at(-1)).toEqual(mail);
      expect(agent.state.messages.filter((message) => message === mail)).toHaveLength(1);
    },
  );

  it("pairs results and emits ordered lifecycle", async () => {
    const { agent, inputs } = make();
    const events: string[] = [];
    agent.subscribe((e) => {
      events.push(e.type);
    });
    await agent.prompt("go");
    expect(inputs).toHaveLength(2);
    expect(inputs[1].find((m) => m.role === "toolResult")).toMatchObject({
      toolCallId: "id",
      content: [{ type: "text", text: "8" }],
    });
    expect(events).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "message_start",
      "message_end",
      "turn_end",
      "turn_start",
      "message_start",
      "message_end",
      "turn_end",
      "agent_end",
    ]);
    expect(agent.state.isStreaming).toBe(false);
  });
  it("blocked calls become error results without running the after hook, as in Pi", async () => {
    let after = 0;
    const { agent, inputs } = make({
      beforeToolCall: async () => ({ block: true, reason: "denied" }),
      afterToolCall: async () => {
        after++;
        return undefined;
      },
    });
    await agent.prompt("go");
    expect(inputs[1].find((m) => m.role === "toolResult")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "denied" }],
    });
    expect(after).toBe(0);
  });
  it("retains the active request selection across tool calls when raw state changes", async () => {
    const requests: [string, string | undefined][] = [];
    const script = scripted();
    const agent = new Agent({
      initialState: { model, tools: [tool] },
      streamFn: (selected, context, options) => {
        requests.push([selected.id, options?.reasoning]);
        return script.streamFn(selected, context, options);
      },
      beforeToolCall: async () => {
        agent.state.model = { ...model, id: "next-run-model" };
        agent.state.thinkingLevel = "high";
        return undefined;
      },
    });
    await agent.prompt("use the tool");
    await agent.prompt("new turn");
    expect(requests).toEqual([
      [model.id, "off"],
      [model.id, "off"],
      ["next-run-model", "high"],
    ]);
  });
  it("busy and independent instances", async () => {
    const gate = deferred();
    const { agent } = make({
      beforeToolCall: async () => {
        await gate.promise;
        return undefined;
      },
    });
    const run = agent.prompt("go");
    await expect(agent.prompt("again")).rejects.toThrow("busy");
    const { agent: b } = make({}, scripted(false));
    await b.prompt("independent");
    expect(agent.state.isStreaming).toBe(true);
    agent.abort();
    gate.resolve();
    await run;
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
  });
});

it("parallel starts both tools before completion; results retain source order and late updates are ignored", async () => {
  const gate = deferred();
  const started = deferred();
  let count = 0;
  let request = 0;
  let late: (() => void) | undefined;
  const events: string[] = [];
  const agent = new Agent({
    initialState: {
      model,
      tools: [
        {
          ...tool,
          async execute(id, _, __, update) {
            if (++count === 2) started.resolve();
            if (id === "first") await gate.promise;
            late = () => update?.({ content: [{ type: "text", text: "late" }], details: undefined });
            return { content: [{ type: "text", text: id }], details: undefined };
          },
        },
      ],
    },
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const message = emptyAssistant(model);
      message.content =
        request++ === 0
          ? [
              { type: "toolCall", id: "first", name: "double", arguments: { value: 1 } },
              { type: "toolCall", id: "second", name: "double", arguments: { value: 2 } },
            ]
          : [{ type: "text", text: "done" }];
      message.stopReason = request === 1 ? "toolUse" : "stop";
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason, message });
      return stream;
    },
  });
  agent.subscribe((event) => {
    events.push(event.type);
  });
  const run = agent.prompt("go");
  await started.promise;
  expect(agent.state.pendingToolCalls.size).toBe(2);
  gate.resolve();
  await run;
  late?.();
  await Promise.resolve();
  expect(events).not.toContain("tool_execution_update");
  expect(agent.state.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId)).toEqual([
    "first",
    "second",
  ]);
});

it("consumes FIFO guidance only after a complete tool batch and before preparing the next context", async () => {
  const gate = deferred();
  const entered = deferred();
  const guides: AgentMessage[] = [];
  const { agent, inputs } = make({
    getSteeringMessages: () => guides.splice(0),
    beforeToolCall: async () => {
      entered.resolve();
      await gate.promise;
      return undefined;
    },
    prepareNextTurnWithContext: async ({ context }) => {
      expect(context.messages.slice(-2).map((message) => message.content)).toEqual([
        "guide one",
        "guide two",
      ]);
      return undefined;
    },
  });
  const pending = agent.prompt("go");
  await entered.promise;
  guides.push(
    { role: "user", content: "guide one", timestamp: 1 },
    { role: "user", content: "guide two", timestamp: 2 },
  );
  expect(inputs).toHaveLength(1);
  expect(JSON.stringify(inputs[0])).not.toContain("guide one");
  gate.resolve();
  await pending;
  expect(inputs).toHaveLength(2);
  expect(inputs[1].slice(-3).map((message) => message.role)).toEqual(["toolResult", "user", "user"]);
  expect(guides).toEqual([]);
});

it("continues a text-only step when guidance arrives at its boundary", async () => {
  const guides: AgentMessage[] = [];
  const { agent, inputs } = make({ getSteeringMessages: () => guides.splice(0) }, scripted(false));
  let turns = 0;
  agent.subscribe((event) => {
    if (event.type === "turn_end" && ++turns === 1)
      guides.push({ role: "user", content: "Boundary guidance", timestamp: 1 });
  });
  await agent.prompt("go");
  expect(inputs).toHaveLength(2);
  expect(inputs[1].at(-1)?.content).toBe("Boundary guidance");
  expect(agent.state.messages.filter((message) => message.role === "user")).toHaveLength(2);
});
