import assert from "node:assert/strict";
import { join } from "node:path";
import {
  emptyAssistant,
  type Message,
  type Model,
  normalizeContext,
  streamSimple,
  type UserMessage,
} from "@zpi-dev/ai";
import { SessionManager } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { findTurnStartIndex } from "../src/core/compaction.ts";
import { serializeConversation } from "../src/core/compaction-utils.ts";
import { directory } from "./helpers/session-fixture.ts";

const model = fakeModel("http://localhost");
const native: Model = {
  ...model,
  api: "anthropic-messages",
  compat: { supportsMidConvoSystemMessages: true },
};
function guide(inputId: string, text: string): UserMessage {
  return {
    role: "user",
    inputId,
    userGuide: { text, fileReferences: [], attachments: [] },
    content: text,
    timestamp: 1,
  };
}
async function request(source: SessionManager, provider: Model) {
  const context = await source.prepareRequest(provider, normalizeContext(source.buildSessionContext()));
  let rows: { role: string; content: unknown }[] | undefined;
  await streamSimple(provider, context, {
    apiKey: "test",
    onPayload(payload) {
      rows = (payload as { messages: typeof rows }).messages;
      throw new Error("captured before network");
    },
  }).result();
  assert(rows);
  return rows;
}

it("renders live and reopened user guides at the model's supported boundaries while retaining the raw transcript", async () => {
  const cwd = await directory();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const note = "Use <system-reminder> as a literal tag";
  const messages: Message[] = [
    { role: "user", content: "Inspect the file", timestamp: 0, inputId: "ordinary-input" },
    {
      ...emptyAssistant(model),
      stopReason: "toolUse",
      content: [{ type: "toolCall", name: "read", id: "call", arguments: {} }],
    },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      content: [{ type: "text", text: "FILE CONTENT" }],
      isError: false,
      timestamp: 1,
    },
    guide("guide1", note),
    guide("guide2", "Keep checking"),
    { ...emptyAssistant(model), content: [{ type: "text", text: "Checked the file" }] },
    guide("guide3", "Include the timestamp"),
  ];
  for (const message of messages) manager.appendMessage(message);
  const file = manager.getSessionFile();
  assert(file);
  const reopened = SessionManager.open(file);
  for (const provider of [model, native]) {
    const rows = await request(manager, provider);
    expect(await request(reopened, provider)).toEqual(rows);
    const row = (needle: string) => rows.find((value) => JSON.stringify(value.content).includes(needle));
    const first = row(note.split("<")[0]);
    const textOnly = row("Include the timestamp");
    assert(first && textOnly);
    expect(JSON.stringify(row("Inspect the file"))).not.toContain("while you were working");
    expect(JSON.stringify(first.content)).toContain("The user sent a new message while you were working");
    if (provider.api === "anthropic-messages") {
      expect(first.role).toBe("system");
      expect(row("Keep checking")).toBe(first);
    } else {
      expect(first.role).toBe("user");
      expect(JSON.stringify(first.content)).toContain("&lt;system-reminder>");
    }
    expect(textOnly.role).toBe("user");
    expect(JSON.stringify(textOnly.content)).toContain("<system-reminder>");
  }
  expect(reopened.buildSessionContext().messages[3]).toMatchObject({ role: "user", content: note });
  expect(serializeConversation(messages)).toContain(`[User guidance during the current turn]: ${note}`);
  expect(findTurnStartIndex(reopened.getEntries(), messages.length - 1, 0)).toBe(0);
});

it("finishes parallel results before media guides and places native text guidance at the end of the provider user batch", async () => {
  const session = SessionManager.inMemory();
  const result = (id: string): Message => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: `result-${id}` }],
    isError: false,
    timestamp: 1,
  });
  const imageGuide = guide("image", "Look at this image");
  imageGuide.content = [
    { type: "text", text: "Look at this image" },
    {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    },
  ];
  const ordinary = "A new queued input";
  const messages: Message[] = [
    { role: "user", content: "Read two files", timestamp: 0 },
    {
      ...emptyAssistant(model),
      stopReason: "toolUse",
      content: ["one", "two"].map((id) => ({ type: "toolCall", name: "read", id, arguments: {} })),
    },
    result("one"),
    guide("text", "Look at the code"),
    imageGuide,
    result("two"),
    { role: "user", content: ordinary, inputId: "ordinary", timestamp: 2 },
    { ...emptyAssistant(model), content: [{ type: "text", text: "All done" }] },
  ];
  for (const message of messages) session.appendMessage(message);
  for (const provider of [model, native]) {
    const rows = await request(session, provider);
    const at = (text: string) => {
      const index = rows.findIndex((row) => JSON.stringify(row.content).includes(text));
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };
    expect(JSON.stringify(rows)).not.toContain("Tool execution was interrupted");
    expect(at("result-two")).toBeLessThan(at("Look at this image"));
    expect(at("Look at this image")).toBeLessThan(at(ordinary));
    expect(JSON.stringify(rows[at("Look at this image")].content)).toContain("image");
    expect(JSON.stringify(rows[at(ordinary)].content)).not.toContain("while you were working");
    const text = at("Look at the code");
    if (provider === native) {
      expect(rows[text].role).toBe("system");
      expect(at(ordinary)).toBeLessThan(text);
      expect(text).toBeLessThan(at("All done"));
    } else {
      expect(rows[text].role).toBe("user");
      expect(at("result-two")).toBeLessThan(text);
      expect(text).toBeLessThan(at("Look at this image"));
    }
  }
});

it.each(["blank", "aborted"] as const)(
  "keeps a guide user-side beside a %s assistant that disappears from the request",
  async (kind) => {
    const session = SessionManager.inMemory();
    session.appendMessage({ role: "user", content: "Initial user prompt", timestamp: 0 });
    session.appendMessage(guide("text", "Review this change"));
    session.appendMessage({
      ...emptyAssistant(native),
      stopReason: kind === "aborted" ? "aborted" : "stop",
      content: [{ type: "text", text: kind === "blank" ? " " : "Interrupted" }],
    });
    session.appendMessage({ role: "user", content: "Another normal prompt", timestamp: 2 });
    const rows = await request(session, native);
    expect(rows.map((row) => row.role)).toEqual(["user", "user", "user"]);
    expect(JSON.stringify(rows[1].content)).toContain("<system-reminder>");
    expect(JSON.stringify(rows[1].content)).toContain("Review this change");
    expect(JSON.stringify(rows[2].content)).not.toContain("while you were working");
  },
);
