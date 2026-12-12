import { HookRunner } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { coreHooks } from "../src/hooks.ts";

async function run(output: unknown, onFailure: "block" | "continue") {
  const observe = vi.fn();
  const hooks = coreHooks(
    {
      hooks: { PreToolUse: [{ onFailure, hooks: [async () => output as never] }] },
    },
    "",
  );
  const result = await new HookRunner(hooks, observe).run({
    event: "PreToolUse",
    cwd: process.cwd(),
    sessionId: "s",
    toolName: "Count",
    toolCallId: "count",
    toolInput: {},
  });
  return { result, observe };
}

test.each(["block", "continue"] as const)("invalid hook decisions respect onFailure=%s", async (policy) => {
  for (const output of [
    { decision: ["block"] },
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: ["deny"] } },
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: ["ask"] } },
  ]) {
    const { result, observe } = await run(output, policy);
    expect(result.block).toBe(policy === "block");
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        error: "decision" in output ? "Invalid hook decision" : "Invalid hook permissionDecision",
      }),
    );
  }
});

test.each(["allow", "deny", "ask"])(
  "valid hook permission %s retains its meaning",
  async (permissionDecision) => {
    const { result, observe } = await run(
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision } },
      "block",
    );
    expect(result.block).toBe(permissionDecision !== "allow");
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        status: permissionDecision === "allow" ? "completed" : "blocked",
      }),
    );
  },
);
