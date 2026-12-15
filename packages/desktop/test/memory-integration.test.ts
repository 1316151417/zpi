import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSnapshot } from "@zpi-dev/coding-agent";
import { expect, test } from "vitest";
import { SessionHost } from "../src/main/session-host.ts";
import { cleanup, fixture, run } from "./helpers/context-fixture.ts";

test.each([true, false])(
  "freezes short memory enablement (%s) and contents for the session",
  async (short) => {
    const f = await fixture();
    await mkdir(join(f.resources, ".zpi"), { recursive: true });
    const path = join(f.resources, ".zpi", "MEMORY.md");
    await writeFile(path, "# Memory\n- [language] USER_MEMORY_FIRST\n");
    f.settings.setPluginEnabled("zpi.memory", short);
    await run(f, "first");
    const system = () => f.host.sessions.get(f.session.id)?.systemPrompt ?? "";
    expect(system().includes("USER_MEMORY_FIRST")).toBe(short);
    f.settings.setPluginEnabled("zpi.memory", !short);
    await writeFile(path, "# Memory\n- [language] USER_MEMORY_SECOND\n");
    expect(system().includes("USER_MEMORY_SECOND")).toBe(false);
    await run(f, "second");
    expect(system().includes("USER_MEMORY_SECOND")).toBe(false);
    expect(system().includes("USER_MEMORY_FIRST")).toBe(short);
    const next = await f.host.createSession(null);
    await f.host.startRun({ sessionId: next.id, text: "new session" });
    await f.host.activeRuns.get(next.id)?.done;
    expect(f.host.sessions.get(next.id)?.systemPrompt.includes("USER_MEMORY_SECOND")).toBe(!short);
    expect(await readFile(path, "utf8")).toContain("USER_MEMORY_SECOND");
  },
);

test("short memory respects workspace bindings and keeps warnings in memory settings out of the composer", async () => {
  const f = await fixture();
  await mkdir(join(f.resources, ".zpi"), { recursive: true });
  await writeFile(join(f.resources, ".zpi", "MEMORY.md"), "- [language] DEFAULT_USER_MEMORY\n");
  await mkdir(join(f.workspace, ".zpi"), { recursive: true });
  await writeFile(join(f.workspace, ".zpi", "MEMORY.md"), "# Memory\n- [root] MAIN_CHECKOUT_MEMORY\n");
  await run(f, "projectless");
  expect(f.host.sessions.get(f.session.id)?.systemPrompt).toContain("DEFAULT_USER_MEMORY");
  expect(f.host.sessions.get(f.session.id)?.systemPrompt).not.toContain("MAIN_CHECKOUT_MEMORY");
  const project = await f.host.addProject(f.workspace);
  const worktree = join(f.dir, "worktree");
  await mkdir(join(worktree, ".zpi"), { recursive: true });
  await writeFile(join(worktree, ".zpi", "MEMORY.md"), "# Memory\n- [branch] WORKTREE_MEMORY\n");
  const session = await f.host.createSession(project.id, { cwd: worktree });
  await f.host.startRun({ sessionId: session.id, text: "bound checkout" });
  await f.host.activeRuns.get(session.id)?.done;
  expect(f.host.sessions.get(session.id)?.systemPrompt).toContain("WORKTREE_MEMORY");
  expect(f.host.sessions.get(session.id)?.systemPrompt).not.toContain("MAIN_CHECKOUT_MEMORY");
  const path = join(worktree, ".zpi", "MEMORY.md");
  await writeFile(path, `# Memory\n- [bad] ${"长".repeat(2001)}`);
  await f.host.startRun({ sessionId: session.id, text: "refresh" });
  await f.host.activeRuns.get(session.id)?.done;
  expect(f.host.sessions.get(session.id)?.systemPrompt).toContain("WORKTREE_MEMORY");
  const invalidResource = join(worktree, "AGENTS.md");
  await mkdir(invalidResource);
  const next = await f.host.createSession(project.id, { cwd: worktree });
  await f.host.startRun({ sessionId: next.id, text: "new conversation reads current memory" });
  await f.host.activeRuns.get(next.id)?.done;
  expect(f.host.sessions.get(next.id)?.systemPrompt).not.toContain("WORKTREE_MEMORY");
  const diagnostics = f.host.getSessionSnapshot(next.id).view.controls?.diagnostics;
  expect(diagnostics).toContainEqual(expect.objectContaining({ path: invalidResource }));
  expect(diagnostics).not.toContainEqual(expect.objectContaining({ path }));
  const status = await f.host.plugins.getMemoryStatus(session.id);
  expect(status.shortFiles.find((item) => item.scope === "project")).toMatchObject({
    characters: 2001,
    diagnostics: expect.arrayContaining([expect.stringContaining("超过上限")]),
  });
  expect((await f.host.plugins.openMemoryFile(session.id, "project", "view")).path).toBe(path);
  expect((await f.host.plugins.openMemoryFile(session.id, "project", "view")).content).toContain(
    "长".repeat(2001),
  );
});

test("explicit edit creates only missing short memory files and never overwrites existing contents", async () => {
  const f = await fixture();
  const viewed = await f.host.plugins.openMemoryFile(null, "user", "view");
  expect(viewed.content).toBe("");
  await expect(readFile(viewed.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await f.host.plugins.openMemoryFile(null, "user", "edit")).content).toBe("# Memory\n");
  await writeFile(viewed.path, "existing custom text");
  expect((await f.host.plugins.openMemoryFile(null, "user", "edit")).content).toBe("existing custom text");
  const project = await f.host.addProject(f.workspace);
  const session = await f.host.createSession(project.id);
  const projectPath = join(f.workspace, ".zpi", "MEMORY.md");
  expect(await f.host.plugins.openMemoryFile(session.id, "project", "view")).toEqual({
    path: projectPath,
    content: "",
    exists: false,
  });
  await expect(readFile(projectPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await f.host.plugins.openMemoryFile(session.id, "project", "edit")).content).toBe("# Memory\n");
  await writeFile(projectPath, "existing project memory");
  expect((await f.host.plugins.openMemoryFile(session.id, "project", "edit")).content).toBe(
    "existing project memory",
  );
  await expect(readFile(join(f.workspace, "MEMORY.md"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(f.host.plugins.openMemoryFile(null, "project", "edit")).rejects.toThrow("没有项目");
  await expect(f.host.plugins.openMemoryFile(null, "long", "edit")).rejects.toThrow("记忆文件操作无效");
});

test.each([
  ["long", true],
  ["long", false],
  ["short", true],
] as const)(
  "restoring version 1 memory (%s, resources %s) preserves the conversation and applies the migrated policy",
  async (mode, hasResources) => {
    const f = await fixture();
    const path = join(f.resources, ".zpi", "MEMORY.md");
    await mkdir(join(f.resources, ".zpi"), { recursive: true });
    await writeFile(path, "- [legacy] FROZEN_MARKER");
    await run(f, "A prior conversation");
    const task = f.settings.state.getTask(f.session.id);
    if (!task) throw new Error("Missing task");
    const config = structuredClone(task.frozenConfiguration) as {
      plugins: PluginSnapshot[];
      resources?: object;
      memoryInstructions?: string[];
    };
    const plugin = config.plugins.find((item) => item.id === "zpi.memory");
    if (!plugin) throw new Error("Missing frozen plugin");
    plugin.version = "1";
    plugin.options = { mode };
    if (!hasResources) delete config.resources;
    if (mode === "long") config.memoryInstructions = ["FROZEN_MARKER"];
    f.settings.state.upsertTask({ ...task, frozenConfiguration: config });
    await f.host.close();
    await writeFile(path, "- [new] CURRENT_FILE_MARKER");
    const host = new SessionHost(f.dir, f.settings, f.resources, f.workspace);
    cleanup.push(() => host.close());
    await host.init();
    await host.startRun({ sessionId: f.session.id, text: "Continue after upgrade" });
    await host.activeRuns.get(f.session.id)?.done;
    const view = host.getSessionSnapshot(f.session.id).view;
    expect(view.runs[0].userMessage).toBe("A prior conversation");
    expect(view.runs.at(-1)?.status).toBe("completed");
    const key = JSON.stringify(["plugin", "zpi.memory", "memory"]);
    const blocks = host.sessions
      .get(f.session.id)
      ?.messages.flatMap((message) =>
        message.role === "system" && message.sections && Object.hasOwn(message.sections, key)
          ? [message.sections[key]]
          : [],
      );
    expect(blocks?.[0]).toContain("FROZEN_MARKER");
    if (mode === "long") {
      expect(blocks?.at(-1)).toBeNull();
      expect(host.plugins.memory.inherit(f.session.id).memoryInstructions).toEqual([]);
    } else expect(blocks?.at(-1)).toContain("FROZEN_MARKER");
    expect(JSON.stringify(f.server.requests.at(-1))).not.toContain("CURRENT_FILE_MARKER");
  },
);
