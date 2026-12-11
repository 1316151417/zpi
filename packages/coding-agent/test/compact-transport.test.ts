import { type Api, emptyAssistant } from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeConfig, fakeModel } from "../../../tests/fake-server.ts";

function summaryBody(api: Api) {
  const text = "<summary>verified summary</summary>";
  if (api === "anthropic-messages")
    return {
      type: "message",
      id: "msg",
      model: "fake",
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 345, output_tokens: 7 },
    };
  if (api === "openai-responses")
    return {
      id: "resp",
      model: "fake",
      status: "completed",
      output: [{ id: "item", type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 345, output_tokens: 7, total_tokens: 352 },
    };
  return {
    id: "msg",
    model: "fake",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
    usage: { prompt_tokens: 345, completion_tokens: 7, total_tokens: 352 },
  };
}
async function fixture(api: Api, partial: string) {
  const requests: boolean[] = [];
  const runtime = new ModelRuntime(async (url, init) => {
    const payload = await new Request(url, init).json();
    requests.push(payload.stream);
    return payload.stream
      ? new Response(partial, { headers: { "content-type": "text/event-stream" } })
      : Response.json(summaryBody(api));
  });
  const model = { ...fakeModel("https://fixture.invalid/v1"), api };
  runtime.registerProvider(model.provider, {
    api,
    baseUrl: model.baseUrl,
    apiKey: "test",
    models: [{ ...fakeConfig(model.baseUrl), api }],
  });
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", timestamp: 1, content: "task" });
  manager.appendMessage({ ...emptyAssistant(model), content: [{ type: "text", text: "answer" }] });
  const { session } = await createAgentSession({
    model,
    modelRuntime: runtime,
    sessionManager: manager,
    noTools: "all",
    resourceLoader: new StaticResourceLoader(),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
  });
  return { session, manager, requests };
}
it.each(["anthropic-messages", "openai-completions", "openai-responses"] as const)(
  "replaces an incomplete %s summary stream with one JSON request",
  async (api) => {
    const { session, manager, requests } = await fixture(api, "");
    try {
      await session.submit("/compact");
      expect(requests).toEqual([true, false]);
      expect(manager.getLastEntry()).toMatchObject({
        type: "compaction",
        summary: expect.stringContaining("verified summary"),
        usage: { input: 345, output: 7 },
      });
    } finally {
      session.dispose();
    }
  },
);
it("keeps the checkpoint intact when the provider disconnects after committing a summary block", async () => {
  const events = [
    ["message_start", { message: { id: "id", model: "fake", usage: { input_tokens: 10 } } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "partial" } }],
    ["content_block_stop", { index: 0 }],
  ] as const;
  const partial = events
    .map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    .join("");
  const { session, manager, requests } = await fixture("anthropic-messages", partial);
  try {
    await expect(session.submit("/compact")).rejects.toThrow(/message_stop/);
    expect(requests).toEqual([true]);
    expect(manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
  } finally {
    session.dispose();
  }
});
