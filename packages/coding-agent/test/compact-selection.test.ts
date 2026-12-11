import { emptyAssistant, type Message } from "@zpi-dev/ai";
import { SessionManager } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { compactGroups, summarizeActive } from "../src/core/compact-active.ts";

it.each(["manual", "auto", "reactive"] as const)(
  "keeps whole rounds on %s prompt overflow and carries custom instructions through the retry",
  async (trigger) => {
    const model = fakeModel("");
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "user",
      content: "<system-reminder>legacy prefix</system-reminder>",
      timestamp: 0,
    });
    manager.appendMessage({ role: "user", content: "initial task", timestamp: 1 });
    for (let i = 0; i < 6; i++) {
      manager.appendMessage({
        ...emptyAssistant(model),
        stopReason: "toolUse",
        content: [{ type: "toolCall", name: "read", id: String(i), arguments: { path: "x" } }],
      });
      manager.appendMessage({
        role: "toolResult",
        toolCallId: String(i),
        toolName: "read",
        content: [{ type: "text", text: `round ${i} ${"x".repeat(5000)} END-${i}` }],
        isError: false,
        timestamp: i + 2,
      });
    }
    const messages = manager.buildSessionContext().messages;
    const selection = compactGroups(messages, trigger);
    const lastEntryId = manager.getLastEntry()?.id;
    if (!selection || !lastEntryId) throw Error("missing fixture");
    const requests: Message[][] = [];
    const result = await summarizeActive({
      model,
      selection,
      trigger,
      options: {},
      tokensBefore: 10000,
      lastEntryId,
      instructions: "track pending tests",
      request: async (context) => {
        requests.push(context.messages);
        const response = emptyAssistant(model);
        if (requests.length === 1)
          return { ...response, stopReason: "error", errorMessage: "prompt too long" };
        return {
          ...response,
          content: [
            { type: "text", text: "<summary>first summary</summary>" },
            { type: "text", text: "<summary>final summary</summary>" },
            { type: "text", text: "footer" },
          ],
        };
      },
    });
    expect(result.summary).toContain("final summary");
    expect(result.summary).not.toMatch(/footer|first summary/);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(JSON.stringify(request.at(-1))).toContain("track pending tests");
    const first = JSON.stringify(requests[0]);
    expect(first).toContain("END-3");
    const second = JSON.stringify(requests[1]);
    if (trigger === "manual") {
      expect(result.tail).toHaveLength(0);
      expect(second).toContain("earlier conversation truncated");
      expect(second).not.toContain("initial task");
      expect(second).toContain("END-5");
    } else {
      expect(result.tail).toHaveLength(4);
      expect(second).toContain("initial task");
      expect(second).not.toContain("END-4");
      expect(JSON.stringify(result.tail)).toContain("END-4");
    }
    manager.appendCompaction(result.summary, result.firstKeptEntryId, 10000, result.details);
    expect(JSON.stringify(manager.buildSessionContext().messages[1])).toContain("legacy prefix");
  },
);
