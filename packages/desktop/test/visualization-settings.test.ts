import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { SessionHost } from "../src/main/session-host.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { cleanup, codec, fixture } from "./helpers/context-fixture.ts";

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

test("a same-name project visualization skill wins while the session directory remains available across restart", async () => {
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
    expect(JSON.stringify(request?.messages)).toContain("Visualization directory: ");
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
});
