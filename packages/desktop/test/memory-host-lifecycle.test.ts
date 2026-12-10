import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { fixture, run } from "./helpers/context-fixture.ts";

test.each(["delete-child", "close-app"])(
  "a child retains the selected parent memory after its parent settles until %s",
  async (action) => {
    const f = await fixture((body, response) => {
      const tools = body.tools as { function: { name: string } }[] | undefined;
      if (tools && !tools.some((tool) => tool.function.name === "Agent")) {
        response.flushHeaders();
        return;
      }
      const messages = body.messages as { role: string }[];
      if (tools && !messages.some((message) => message.role === "tool")) {
        send(
          response,
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "spawn-child",
                type: "function",
                function: {
                  name: "Agent",
                  arguments: JSON.stringify({
                    description: "Use inherited memory",
                    prompt: "Inspect the inherited memory context.",
                    run_in_background: true,
                  }),
                },
              },
            ],
          }),
        );
        done(response, "tool_calls");
      } else {
        send(response, chunk({ content: "Parent has finished its reply." }));
        done(response);
      }
    });
    await mkdir(join(f.resources, ".zpi"), { recursive: true });
    await writeFile(join(f.resources, ".zpi", "MEMORY.md"), "- [test] PARENT_SELECTED_MEMORY\n");
    await run(f, "Delegate a task while using memory.");
    const task = f.host.plugins.collaboration.list(f.session.id).at(-1);
    if (!task) throw new Error("Expected delegated child");
    await vi.waitFor(() => expect(f.host.activeRuns.has(task.childSessionId)).toBe(true));
    await vi.waitFor(() =>
      expect(f.host.sessions.get(task.childSessionId)?.systemPrompt).toContain("PARENT_SELECTED_MEMORY"),
    );
    if (action === "delete-child") {
      await f.host.plugins.collaboration.stop(f.session.id, task.agentId);
      expect(f.host.sessions.get(task.childSessionId)?.systemPrompt).toContain("PARENT_SELECTED_MEMORY");
      await f.host.deleteSession(task.childSessionId);
    } else await f.host.close();
    expect(f.host.activeRuns.has(task.childSessionId)).toBe(false);
  },
);
