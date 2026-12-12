import { link, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HookRunner } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { directory } from "../../coding-agent/test/helpers/session-fixture.ts";
import { permissionHooks } from "../src/permissions.ts";
import type { Options, SDKPermissionDenial } from "../src/types.ts";

async function check(cwd: string, toolName: string, file_path: string, options: Options) {
  const denials: SDKPermissionDenial[] = [];
  const runner = new HookRunner(permissionHooks(options, denials, () => {}));
  const result = await runner.run(
    {
      sessionId: "session",
      cwd,
      event: "PreToolUse",
      toolCallId: "call",
      toolName,
      toolInput: { file_path },
    },
    undefined,
    (input) => input,
  );
  return { blocked: result.block, denials };
}

test.skipIf(process.platform === "win32").each([
  ["Read", "file", "private/data"],
  ["Write", "missing", "private/data"],
  ["Edit", "directory", "private/data"],
  ["Write", "directory", "private/*"],
  ["Read", "file", "private/d?ta"],
] as const)("%s applies deny rule %s through a link to %s", async (name, kind, pattern) => {
  const cwd = await directory();
  const folder = join(cwd, "private");
  const file = join(folder, "data");
  await mkdir(folder);
  if (kind !== "missing") await writeFile(file, "original");
  await symlink(kind === "directory" ? folder : file, join(cwd, "alias"));
  const file_path = kind === "directory" ? "alias/data" : "alias";
  const result = await check(cwd, name, file_path, {
    allowedTools: [name],
    disallowedTools: [`${name}(${pattern})`],
  });
  expect(result.blocked).toBe(true);
  expect(result.denials).toEqual([{ tool_name: name, tool_use_id: "call", tool_input: { file_path } }]);
});

test.each(["Read", "Write", "Edit"])(
  "%s rejects a hard link to the exact forbidden file but not a distinct copy",
  async (name) => {
    const cwd = await directory();
    const file = join(cwd, "private");
    await writeFile(file, "original");
    await link(file, join(cwd, "alias"));
    await writeFile(join(cwd, "copy"), "original");
    const options = { disallowedTools: [`${name}(private)`] };
    expect((await check(cwd, name, "alias", options)).blocked).toBe(true);
    expect((await check(cwd, name, "copy", options)).blocked).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "approval cannot retarget an unchanged alias to a forbidden file",
  async () => {
    const cwd = await directory();
    const alias = join(cwd, "alias");
    await symlink("before", alias);
    const canUseTool = vi.fn(async () => {
      await unlink(alias);
      await symlink("private", alias);
      return { behavior: "allow" as const };
    });
    const result = await check(cwd, "Write", "alias", { canUseTool, disallowedTools: ["Write(private)"] });
    expect(canUseTool).toHaveBeenCalledOnce();
    expect(result.blocked).toBe(true);
    expect(result.denials).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "physical aliases do not extend automatic approval or affect a custom tool",
  async () => {
    const cwd = await directory();
    await symlink("private", join(cwd, "alias"));
    const canUseTool = vi.fn(async () => ({ behavior: "deny" as const, message: "Review" }));
    const guarded = await check(cwd, "Write", "alias", { canUseTool, allowedTools: ["Write(private)"] });
    expect(canUseTool).toHaveBeenCalledOnce();
    expect(guarded.blocked).toBe(true);
    const custom = await check(cwd, "Remote", "alias", { disallowedTools: ["Remote(private)"] });
    expect(custom.blocked).toBe(false);
  },
);
