import { isAbsolute, resolve } from "node:path";
import { assertSupportedOptions } from "@zpi-dev/ai";
import { type HookRegistration, resolveReadPathAsync, resolveToCwd } from "@zpi-dev/coding-agent";
import type { Options, SDKPermissionDenial } from "./types.ts";

interface Rule {
  name: string;
  argument?: string;
}
export function permissionRules(rules: readonly string[] = []): Rule[] {
  return rules.map((source) => {
    const match = /^([A-Za-z0-9_*.-]+)(?:\((.+)\))?$/.exec(source);
    if (!match) throw new Error(`Invalid tool permission rule: ${source}`);
    return { name: match[1], argument: match[2] };
  });
}
function glob(text: string, pattern: string): boolean {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
  ).test(text);
}
function fileTool(name: string): boolean {
  return name === "Read" || name === "Write" || name === "Edit";
}
export function matchesRule(rule: Rule, name: string, input: Record<string, unknown>, cwd: string): boolean {
  if (!glob(name, rule.name)) return false;
  if (rule.argument === undefined) return true;
  if (!fileTool(name) && typeof input.command === "string") {
    if (rule.argument.endsWith(":*")) {
      const prefix = rule.argument.slice(0, -2);
      return input.command === prefix || input.command.startsWith(`${prefix} `);
    }
    return glob(input.command, rule.argument);
  }
  if (name !== "Bash" && typeof input.file_path === "string") {
    const pattern = isAbsolute(rule.argument) ? rule.argument : resolve(cwd, rule.argument);
    return glob(resolve(cwd, input.file_path), pattern);
  }
  return false;
}
export function permissionHooks(
  options: Options,
  denials: SDKPermissionDenial[],
  interrupt: () => void,
  fail?: (error: Error) => void,
): HookRegistration[] {
  const allow = permissionRules(options.allowedTools),
    deny = permissionRules(options.disallowedTools);
  const qualified = [...allow, ...deny].filter((rule) => rule.argument !== undefined);
  const recheck = options.canUseTool && deny.some((rule) => rule.argument !== undefined);
  const approvals = new Set<string>();
  const check = (final: boolean): HookRegistration => ({
    event: "PreToolUse",
    onError: "block",
    handler: async (event, signal) => {
      if (!("toolName" in event)) return;
      if (final && !approvals.delete(event.invocationId)) return;
      const { toolName, cwd } = event;
      const input = event.toolInput as Record<string, unknown>;
      const targets = [input];
      if (
        fileTool(toolName) &&
        typeof input.file_path === "string" &&
        qualified.some((rule) => glob(toolName, rule.name))
      ) {
        const file_path =
          toolName === "Read"
            ? await resolveReadPathAsync(input.file_path, cwd)
            : resolveToCwd(input.file_path, cwd);
        targets.push({ file_path });
      }
      // Never extend an automatic approval to a different native target.
      const denied = targets.some((target) => deny.some((rule) => matchesRule(rule, toolName, target, cwd)));
      const allowed =
        final || targets.every((target) => allow.some((rule) => matchesRule(rule, toolName, target, cwd)));
      try {
        const result = denied
          ? { behavior: "deny" as const, message: "Tool use denied by disallowedTools" }
          : allowed || !options.canUseTool
            ? { behavior: "allow" as const }
            : await options.canUseTool(event.toolName, structuredClone(input), {
                signal,
                toolUseID: event.toolCallId,
                requestId: event.invocationId,
              });
        signal.throwIfAborted();
        if (result === null)
          throw new Error("SDK_UNSUPPORTED_PERMISSION_NULL: external approval transport is not supported");
        if (!result || typeof result !== "object" || !["allow", "deny"].includes(result.behavior))
          throw new Error("SDK_INVALID_PERMISSION_RESULT: canUseTool must return allow or deny");
        assertSupportedOptions(
          result,
          result.behavior === "allow" ? ["behavior", "updatedInput"] : ["behavior", "message", "interrupt"],
          "canUseTool result",
        );
        if (
          result.behavior === "allow" &&
          result.updatedInput !== undefined &&
          (!result.updatedInput ||
            typeof result.updatedInput !== "object" ||
            Array.isArray(result.updatedInput))
        )
          throw new Error("SDK_INVALID_PERMISSION_RESULT: updatedInput must be an object");
        if (
          result.behavior === "deny" &&
          (typeof result.message !== "string" ||
            (result.interrupt !== undefined && typeof result.interrupt !== "boolean"))
        )
          throw new Error("SDK_INVALID_PERMISSION_RESULT: invalid denial");
        if (result.behavior === "allow") {
          if (recheck && !allowed) approvals.add(event.invocationId);
          return { ...(result.updatedInput ? { updatedInput: result.updatedInput } : {}) };
        }
        denials.push({
          tool_name: event.toolName,
          tool_use_id: event.toolCallId,
          tool_input: structuredClone(input),
        });
        if (result.interrupt) interrupt();
        return { block: true, reason: result.message || "Tool use was not approved" };
      } catch (error) {
        if (!signal.aborted) fail?.(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    },
  });
  // A callback may change the input or the file it resolves to while waiting.
  // Recheck its prepared arguments after validation. Blocked calls also reach
  // this hook, so only recheck approvals and record each denial once.
  return recheck ? [check(false), check(true)] : [check(false)];
}
