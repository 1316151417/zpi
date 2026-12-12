import { expect, test, vi } from "vitest";
import { chunk, fakeModel } from "../../../tests/fake-server.ts";
import { directory } from "../../coding-agent/test/helpers/session-fixture.ts";
import { type Options, type Query, query, type SDKMessage } from "../src/index.ts";
import { runtimeFor } from "../src/runtime.ts";

function reply(api = "openai-completions") {
  const output = [
    { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "Hello" }] },
  ];
  const events =
    api === "openai-responses"
      ? [{ type: "response.completed", response: { id: "resp", status: "completed", output } }]
      : [chunk({ content: "Hello" }), chunk({}, "stop")];
  return stream(events);
}
function stream(events: unknown[]) {
  return new Response(
    `${events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}
async function options(
  fetch: typeof globalThis.fetch,
  api: "openai-completions" | "openai-responses" | "anthropic-messages" = "openai-completions",
): Promise<Options> {
  const cwd = await directory();
  const { provider, baseUrl, api: _, ...model } = fakeModel("https://example.invalid/v1");
  return {
    cwd,
    env: {},
    model: model.id,
    tools: [],
    persistSession: false,
    zpi: {
      fetch,
      agentDir: cwd,
      providers: { [provider]: { baseUrl, api, apiKey: "test", models: [model] } },
    },
  };
}
async function collect(response: Query) {
  const messages: SDKMessage[] = [];
  for await (const message of response) messages.push(message);
  return messages;
}

test.each([
  { model: "inherit", active: "primary", skill: "shared" },
  { model: undefined, active: "switched", skill: "hidden" },
])(
  "a delegated agent uses the $active model and respects the caller's skill selection",
  async ({ model, active, skill }) => {
    const models: string[] = [];
    const config = await options(async (_, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      if (models.length > 2) return reply();
      const name = models.length === 1 ? "Agent" : "Skill";
      const args =
        name === "Agent" ? { description: "Run", subagent_type: "worker", prompt: "Work" } : { skill };
      const call = {
        index: 0,
        id: name,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      };
      return stream([chunk({ tool_calls: [call] }), chunk({}, "tool_calls")]);
    });
    const provider = config.zpi?.providers?.fake;
    const initial = provider?.models?.[0];
    if (!initial) throw new Error("Missing fixture model");
    const modelsWithSameIds = ["primary", "switched"].map((id) => ({ ...initial, id }));
    const metadata = (name: string) => ({
      name,
      description: name,
      source: "user" as const,
      path: "/virtual/SKILL.md",
      baseDir: "/virtual",
    });
    const loadSkill = vi.fn(async (name: string) => ({ ...metadata(name), body: "Loaded" }));
    config.zpi = {
      ...config.zpi,
      providers: {
        fake: { ...provider, models: [initial, ...modelsWithSameIds] },
        other: { ...provider, models: modelsWithSameIds },
      },
      resourceLoader: {
        listSkills: () => ({ skills: ["shared", "hidden"].map(metadata), diagnostics: [] }),
        loadSkill,
      },
    };
    config.skills = ["shared"];
    config.agent = "primary";
    config.agents = {
      primary: { description: "Main", prompt: "Main", tools: ["Agent"], model: "fake/primary" },
      worker: {
        description: "Worker",
        prompt: "Worker",
        tools: ["Skill"],
        skills: ["shared", "hidden"],
        model,
      },
    };
    const response = query({ prompt: "Hello", options: config });
    if (active === "switched") await response.setModel("fake/switched");
    expect((await collect(response)).at(-1)).toMatchObject({ result: "Hello" });
    expect(loadSkill.mock.calls.map(([name]) => name)).toEqual(skill === "shared" ? ["shared"] : []);
    expect(models).toEqual([active, active, active, active]);
  },
);

test.each([
  ["custom provider", "user"],
  ["host runtime", "user"],
  ["environment", "env"],
  ["environment alongside a custom provider", "env"],
])("initialization reports a consistent credential source for %s", async (source, expected) => {
  const config = await options(async () => reply());
  if (source === "host runtime") {
    config.zpi = { agentDir: config.cwd, modelRuntime: await runtimeFor(config) };
  } else if (source.startsWith("environment")) {
    config.model = "anthropic/environment-model";
    config.env = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "https://example.invalid" };
    if (source === "environment") config.zpi = { ...config.zpi, providers: undefined };
  }
  const response = query({ prompt: "Hello", options: config });
  try {
    const init = await response.initializationResult();
    const first = await response.next();
    expect(init.account.apiKeySource).toBe(expected);
    expect(first.value).toMatchObject({ type: "system", subtype: "init", apiKeySource: expected });
  } finally {
    await response.return();
  }
});

test("a busy thinking budget change leaves the pending and following turns unchanged", async () => {
  const fetch = vi.fn(async () => reply());
  async function* inputs() {
    for (const content of ["first", "second"])
      yield { type: "user", parent_tool_use_id: null, message: { role: "user", content } } as const;
  }
  const response = query({ prompt: inputs(), options: await options(fetch) });
  const results: SDKMessage[] = [];
  let attempted = false;
  for await (const message of response) {
    if (message.type === "user" && message.message.content === "first") {
      attempted = true;
      await expect(response.setMaxThinkingTokens(2048)).rejects.toThrow("Session busy");
    }
    if (message.type === "result") results.push(message);
  }
  expect(attempted).toBe(true);
  expect(results).toMatchObject([{ result: "Hello" }, { result: "Hello" }]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each(["openai-completions", "openai-responses"] as const)(
  "%s restores only a supported thinking level when a budget is cleared",
  async (api) => {
    const fetch = vi.fn(async () => reply(api));
    const response = query({ prompt: "Hello", options: await options(fetch, api) });
    await response.setMaxThinkingTokens(0);
    await response.setMaxThinkingTokens(null);
    expect((await collect(response)).at(-1)).toMatchObject({ result: "Hello" });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

test.each(["openai-completions", "openai-responses"] as const)(
  "%s rejects an unsupported budget change without altering the next request",
  async (api) => {
    const fetch = vi.fn(async () => reply(api));
    const config = await options(fetch, api);
    const unsupported = query({ prompt: "Hello", options: { ...config, maxThinkingTokens: 2048 } });
    expect((await collect(unsupported)).at(-1)).toMatchObject({
      is_error: true,
      errors: [expect.stringContaining("unsupported option thinkingBudgets")],
    });
    expect(fetch).not.toHaveBeenCalled();
    const response = query({ prompt: "Hello", options: config });
    try {
      await expect(response.setMaxThinkingTokens(2048)).rejects.toThrow("maxThinkingTokens");
      expect((await collect(response)).at(-1)).toMatchObject({ result: "Hello" });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await response.return();
    }
  },
);

test("a supported budget reaches the Anthropic request and survives a rejected change", async () => {
  const payloads: unknown[] = [];
  const config = await options(async (_, init) => {
    payloads.push(JSON.parse(String(init?.body)).thinking);
    const events = [
      { type: "message_start", message: { id: "msg", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }, "anthropic-messages");
  const provider = config.zpi?.providers?.fake;
  if (!config.zpi || !provider) throw new Error("Missing fixture provider");
  config.zpi.providers = { fake: provider, other: { ...provider, api: "openai-completions" } };
  config.model = "fake/fake";
  const response = query({ prompt: "Hello", options: config });
  await response.setMaxThinkingTokens(2048);
  await expect(response.setMaxThinkingTokens(-1)).rejects.toThrow("Invalid maxThinkingTokens");
  await expect(response.setMaxThinkingTokens(1023)).rejects.toThrow("1024");
  await expect(response.setModel("other/fake")).rejects.toThrow("maxThinkingTokens");
  expect((await collect(response)).at(-1)).toMatchObject({ result: "Done" });
  expect(payloads).toMatchObject([{ type: "enabled", budget_tokens: 2048 }]);
});

test("an initial thinking budget below the provider minimum cannot increase on the wire", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 400 }));
  const config = await options(fetch, "anthropic-messages");
  config.thinking = { type: "enabled", budgetTokens: 128 };
  const messages = await collect(query({ prompt: "Hello", options: config }));
  expect(fetch).not.toHaveBeenCalled();
  expect(messages.at(-1)).toMatchObject({ is_error: true, errors: [expect.stringContaining("1024")] });
});

test.each([
  { reasoning: false },
  { compat: { forceAdaptiveThinking: true } },
  { thinkingLevelMap: { medium: { thinking: { type: "enabled", budget_tokens: 1600 } } } },
])("a model with %j cannot silently discard a thinking budget", async (overrides) => {
  const config = await options(async () => reply(), "anthropic-messages");
  const model = config.zpi?.providers?.fake.models?.[0];
  if (!model) throw new Error("Missing fixture model");
  Object.assign(model, overrides);
  const response = query({ prompt: "Hello", options: config });
  try {
    await expect(response.setMaxThinkingTokens(2048)).rejects.toThrow("maxThinkingTokens");
  } finally {
    await response.return();
  }
});
