import { type AssistantMessage, emptyAssistant, type ToolCall } from "@zpi-dev/ai";
import { fakeModel } from "../../../../tests/fake-server.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { StreamingToolJournal } from "../../src/core/streaming-tool-journal.ts";

// Exit with the real SQLite writer PID in place. Nothing executes or replays a tool here.
const [file, boundary] = process.argv.slice(2);
const manager = SessionManager.open(file);
const journal = new StreamingToolJournal(manager, () => {});
const deferred: ToolCall = { type: "toolCall", id: "first", name: "write", arguments: {} };
const streamed: ToolCall = { type: "toolCall", id: "second", name: "read", arguments: {} };
const message: AssistantMessage = {
  ...emptyAssistant(fakeModel("")),
  content: [deferred, streamed],
  stopReason: "toolUse",
};
await manager.beginAssistantStep(message);
await journal.observe({ type: "message_start", message });
await journal.observe({
  type: "tool_execution_start",
  toolCallId: streamed.id,
  toolName: streamed.name,
  args: streamed.arguments,
  executionTiming: "during_stream",
});
await journal.observe({
  type: "tool_execution_end",
  toolCallId: streamed.id,
  toolName: streamed.name,
  isError: false,
  result: { content: [{ type: "text", text: "durable output" }], details: { source: "read" } },
});
await journal.observe({ type: "message_end", message });
if (boundary === "published") manager.appendMessage(message);
