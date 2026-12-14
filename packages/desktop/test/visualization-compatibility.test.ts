import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSnapshot } from "@zpi-dev/coding-agent";
import { expect, test } from "vitest";
import { SessionHost } from "../src/main/session-host.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { cleanup, codec, fixture, run } from "./helpers/context-fixture.ts";

test("old preview sessions become portable on startup, including sessions which are never opened", async () => {
  const f = await fixture();
  await run(f, "first request");
  const id = f.session.id;
  const task = f.settings.state.getTask(id);
  if (!task) throw new Error("Missing test session");
  const frozen = task.frozenConfiguration as { plugins: PluginSnapshot[] };
  const widget = frozen.plugins.find((plugin) => plugin.id === "zpi.visualize");
  if (!widget) throw new Error("Missing visualization declaration");
  expect(widget.runtime).toBeUndefined();
  expect(widget.skills).toBeUndefined();
  const portable = structuredClone(frozen);

  // Recreate the previous preview's frozen declaration and start the new desktop on that profile.
  await f.host.close();
  widget.runtime = "desktop.visualization";
  widget.skills = [
    { name: "zpi-visualize", path: "/old/SKILL.md", baseDir: "/old", body: "old", description: "old" },
  ];
  f.settings.state.upsertTask({ ...task, frozenConfiguration: frozen });
  f.settings.state.db
    .prepare("DELETE FROM app_settings WHERE key=?")
    .run("migration.visualization-optional-v1");
  f.settings.setPluginEnabled("zpi.visualize", false);
  const settings = new SettingsStore(f.dir, codec);
  const restored = new SessionHost(f.dir, settings, f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  expect(settings.state.getTask(id)?.frozenConfiguration).toEqual(portable);
  expect(restored.listTools().map((tool) => tool.name)).not.toContain("show_widget");
  expect((await restored.getSkillSettings()).skills).toEqual([]);
  await restored.startRun({ sessionId: id, text: "continue" });
  await restored.activeRuns.get(id)?.done;
  expect(f.server.requests.at(-1)?.tools).toContainEqual(
    expect.objectContaining({ function: expect.objectContaining({ name: "show_widget" }) }),
  );
  expect((await restored.listSessionSkills(id)).skills.map((skill) => skill.name)).toContain("visualize");
});

test("settings expose visualize only while its plugin supplies the global skill", async () => {
  const f = await fixture();
  const { skills } = await f.host.getSkillSettings();
  expect(skills).toMatchObject([
    {
      name: "visualize",
      source: "plugin",
      enabled: true,
      pluginId: "zpi.visualize",
      pluginName: "交互式可视化",
    },
  ]);
  const [bundled] = skills;
  expect(bundled).not.toHaveProperty("body");
  expect(await f.host.readSkill(bundled.path)).toContain("name: visualize\n");
  await expect(f.host.setSkillEnabled(bundled.path, false)).rejects.toThrow("插件设置");
  expect(f.settings.get().disabledSkillPaths).toEqual([]);

  f.settings.setPluginEnabled("zpi.visualize", false);
  expect((await f.host.getSkillSettings()).skills).toEqual([]);
  await expect(f.host.readSkill(bundled.path)).rejects.toThrow("invalid_input");
  expect((await f.host.listSessionSkills(f.session.id)).skills).toEqual([]);
  f.settings.setPluginEnabled("zpi.visualize", true);
  const dir = join(f.resources, ".agents", "skills", "visualize");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "---\ndescription: User diagrams\n---\nUser instructions");
  const overridden = await f.host.getSkillSettings();
  expect(overridden.skills).toMatchObject([{ name: "visualize", source: "user" }]);
  await f.host.setSkillEnabled(overridden.skills[0].path, false);
  expect((await f.host.getSkillSettings()).skills).toMatchObject([
    { name: "visualize", source: "user", enabled: false },
    bundled,
  ]);
  expect((await f.host.listSessionSkills(f.session.id)).skills).toMatchObject([
    { name: "visualize", source: "plugin" },
  ]);
});

test("interrupted visualization directory cleanup is retried after restart", async () => {
  const f = await fixture();
  const directory = join(f.dir, "visualizations");
  await writeFile(directory, "storage temporarily unavailable");
  await f.host.deleteSession(f.session.id);
  expect(f.settings.state.pendingCleanup()).toContainEqual(
    expect.objectContaining({ kind: "task", taskId: f.session.id }),
  );
  await f.host.close();
  await rename(directory, join(f.dir, "previous-root"));
  await mkdir(directory);
  const host = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  cleanup.push(() => host.close());
  await host.init();
  expect(f.settings.state.pendingCleanup()).toHaveLength(0);
});

test("a same-name project visualization skill wins while the widget tool remains usable across restart", async () => {
  const f = await fixture();
  const name = "visualize";
  const description = "Use the project diagram conventions";
  const directory = join(f.workspace, ".agents", "skills", name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nPrefer labeled boxes.\n`,
  );

  const { id } = f.session;
  const sendAndCheck = async (host: SessionHost, text: string) => {
    const catalog = await host.listSessionSkills(id);
    expect(catalog.skills.filter((skill) => skill.name === name)).toMatchObject([
      { name, source: "project", description },
    ]);
    await host.startRun({ sessionId: id, text });
    await host.activeRuns.get(id)?.done;
    const request = f.server.requests.at(-1);
    expect(request?.messages).toContainEqual(expect.objectContaining({ role: "user", content: text }));
    expect(request?.tools).toContainEqual(
      expect.objectContaining({ function: expect.objectContaining({ name: "show_widget" }) }),
    );
    const messages = JSON.stringify(request?.messages);
    expect(messages.match(/<name>visualize<\/name>/g)).toHaveLength(1);
    expect(messages).toContain(description);
  };

  await sendAndCheck(f.host, "Explain the project");
  await f.host.close();
  const restored = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  await sendAndCheck(restored, "Continue the explanation");
  expect(f.server.requests).toHaveLength(2);

  // Settings shows the global prompt, so only a user-level override belongs here.
  const userDirectory = join(f.resources, ".agents", "skills", name);
  await mkdir(userDirectory, { recursive: true });
  await writeFile(
    join(userDirectory, "SKILL.md"),
    "---\ndescription: Use the global diagram conventions\n---\n",
  );
  const preview = await restored.previewPrompt();
  expect(preview.prompt.match(/<name>visualize<\/name>/g)).toHaveLength(1);
  expect(preview.prompt).toContain("Use the global diagram conventions");
});
