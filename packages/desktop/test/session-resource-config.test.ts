import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SubagentProfiles } from "@zpi-dev/builtin-plugins/collaboration/profiles";
import { FileResourceLoader } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { SessionHost } from "../src/main/session-host.ts";
import { type SessionResources, sessionResourceLoader } from "../src/main/session-resources.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { cleanup, codec, fixture, run } from "./helpers/context-fixture.ts";

test("user and project skills load independently of slash commands", async () => {
  const f = await fixture();
  for (const [root, name] of [
    [f.resources, "personal"],
    [f.workspace, "project-review"],
  ]) {
    const dir = join(root, ".agents", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\ndescription: ${name} guide\n---\n${name} body`);
  }
  await run(f, "$personal $project-review");
  const session = f.host.sessions.get(f.session.id);
  if (!session) throw new Error("Missing session");
  for (const name of ["personal", "project-review"]) {
    expect((await session.loadSkill(name)).body).toContain(`${name} body`);
    expect(JSON.stringify(f.server.requests[0].messages)).toContain(`<name>${name}</name>`);
  }
  expect(session.listCommands().map(({ name }) => name)).toEqual(["init", "compact"]);
});

test("skill suggestions track current files and switches without changing captured context", async () => {
  const f = await fixture();
  const root = join(f.resources, ".agents", "skills", "review");
  const path = join(root, "SKILL.md");
  await mkdir(root, { recursive: true });
  await writeFile(path, "---\ndescription: Original review\n---\nORIGINAL BODY");
  await f.host.setSkillEnabled(path, false);
  await run(f, "capture disabled skill");
  const frozen = structuredClone(f.settings.state.getTask(f.session.id)?.frozenConfiguration);
  expect((await f.host.listSessionSkills(f.session.id)).skills).toEqual([]);
  await f.host.setSkillEnabled(path, true);
  await writeFile(path, "---\ndescription: Updated review\n---\nUPDATED BODY");
  expect((await f.host.listSessionSkills(f.session.id)).skills).toMatchObject([
    { name: "review", description: "Updated review" },
  ]);
  const late = join(f.workspace, ".agents", "skills", "late");
  await mkdir(late, { recursive: true });
  await writeFile(join(late, "SKILL.md"), "---\ndescription: Newly installed\n---\nLATE BODY");
  expect((await f.host.listSessionSkills(f.session.id)).skills.map((skill) => skill.name)).toEqual([
    "review",
    "late",
  ]);
  await f.host.setSkillEnabled(path, false);
  expect((await f.host.listSessionSkills(f.session.id)).skills.map((skill) => skill.name)).toEqual(["late"]);
  await rm(late, { recursive: true });
  expect((await f.host.listSessionSkills(f.session.id)).skills).toEqual([]);
  await f.host.setSkillEnabled(path, true);
  await rm(root, { recursive: true });
  expect((await f.host.listSessionSkills(f.session.id)).skills).toEqual([]);
  expect(f.settings.state.getTask(f.session.id)?.frozenConfiguration).toEqual(frozen);
  await run(f, "continue with original context");
  const request = JSON.stringify(f.server.requests.at(-1));
  expect(request).not.toContain("available_skills");
  expect(request).not.toContain("Updated review");
  expect(request).not.toContain("Newly installed");
});

test("forks and side chats inherit injected instructions without rediscovering removed sources", async () => {
  const f = await fixture();
  await mkdir(join(f.workspace, ".agents"), { recursive: true });
  await writeFile(join(f.workspace, "AGENTS.md"), "SHADOWED POLICY");
  const override = join(f.workspace, ".agents", "AGENTS.override.md");
  await writeFile(override, "INHERITED POLICY");
  await run(f, "original");
  await rm(override);
  const reload = vi.spyOn(FileResourceLoader.prototype, "reload");
  try {
    const runId = f.host.getSessionSnapshot(f.session.id).view.runs[0].runId;
    const fork = await f.host.forkSession(f.session.id, runId);
    const side = await f.host.createSideChat(f.session.id);
    for (const session of [fork, side]) {
      await f.host.startRun({ sessionId: session.id, text: "continue inherited conversation" });
      await f.host.activeRuns.get(session.id)?.done;
      const request = JSON.stringify(f.server.requests.at(-1));
      expect(request).toContain("INHERITED POLICY");
      expect(request).not.toContain("SHADOWED POLICY");
    }
    expect(reload).not.toHaveBeenCalled();
  } finally {
    reload.mockRestore();
  }
});

test("a failed first input leaves the draft free to capture updated resources on retry", async () => {
  const f = await fixture();
  await writeFile(join(f.workspace, "AGENTS.md"), "BEFORE RETRY");
  const capture = vi
    .spyOn(FileResourceLoader.prototype, "reload")
    .mockRejectedValueOnce(new Error("capture failed"));
  try {
    await expect(f.host.startRun({ sessionId: f.session.id, text: "first" })).rejects.toThrow(
      "capture failed",
    );
  } finally {
    capture.mockRestore();
  }
  expect(f.host.getSessionSnapshot(f.session.id).session.draft).toBe(true);
  await writeFile(join(f.workspace, "AGENTS.md"), "AFTER RETRY");
  await run(f, "retry");
  expect(JSON.stringify(f.server.requests.at(-1))).toContain("AFTER RETRY");
  expect(JSON.stringify(f.server.requests.at(-1))).not.toContain("BEFORE RETRY");
});

test.each([true, false])(
  "legacy resume preserves context while the picker discovers current skills (historical resources: %s)",
  async (injected) => {
    const f = await fixture();
    if (injected) {
      await writeFile(join(f.workspace, "AGENTS.md"), "HISTORICAL POLICY");
    }
    await run(f, "before upgrade");
    const systems = structuredClone(
      f.host.sessions.get(f.session.id)?.messages.filter((message) => message.role === "system"),
    );
    const state = f.settings.state.getTask(f.session.id);
    if (!state) throw new Error("Missing task");
    const config = structuredClone(state.frozenConfiguration) as Record<string, unknown>;
    delete config.resources;
    f.settings.state.upsertTask({ ...state, frozenConfiguration: config });
    await f.host.close();
    await writeFile(join(f.workspace, "AGENTS.md"), "CURRENT DISK POLICY");
    const skill = join(f.resources, ".agents", "skills", "late");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\ndescription: CURRENT DISK SKILL\n---\nNew role");
    const reload = vi.spyOn(FileResourceLoader.prototype, "reload");
    const agents = vi.spyOn(SubagentProfiles.prototype, "listAsync");
    const syncAgents = vi.spyOn(SubagentProfiles.prototype, "list");
    const restored = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
    cleanup.push(() => restored.close());
    try {
      await restored.init();
      expect((await restored.listSessionSkills(f.session.id)).skills).toMatchObject([
        { name: "late", description: "CURRENT DISK SKILL" },
      ]);
      await restored.listSessionSubagents(f.session.id);
      await restored.startRun({ sessionId: f.session.id, text: "continue" });
      await restored.activeRuns.get(f.session.id)?.done;
      expect(
        restored.sessions.get(f.session.id)?.messages.filter((message) => message.role === "system"),
      ).toEqual(systems);
      const request = JSON.stringify(f.server.requests.at(-1));
      expect(request).not.toContain("CURRENT DISK");
      if (injected) {
        expect(request).toContain("HISTORICAL POLICY");
      }
      expect(
        (f.settings.state.getTask(f.session.id)?.frozenConfiguration as Record<string, unknown> | undefined)
          ?.resources,
      ).toBeUndefined();
      const runId = restored.getSessionSnapshot(f.session.id).view.runs[0].runId;
      const fork = await restored.forkSession(f.session.id, runId);
      const side = await restored.createSideChat(f.session.id);
      for (const child of [fork, side]) {
        await restored.startRun({ sessionId: child.id, text: "continue inherited history" });
        await restored.activeRuns.get(child.id)?.done;
        expect(JSON.stringify(f.server.requests.at(-1))).not.toContain("CURRENT DISK");
      }
      expect(reload).not.toHaveBeenCalled();
      expect(agents).toHaveBeenCalledTimes(1);
      expect(syncAgents).not.toHaveBeenCalled();
    } finally {
      reload.mockRestore();
      agents.mockRestore();
      syncAgents.mockRestore();
    }
  },
);

test("skill bodies and references keep original paths and are read live, without copying their directory", async () => {
  const f = await fixture();
  const root = join(f.dir, "installed", "review");
  const alias = join(f.resources, ".agents", "skills", "linked-review");
  await mkdir(root, { recursive: true });
  await mkdir(dirname(alias), { recursive: true });
  const original = `---\ndescription: Linked skill\n---\nRead ${root}/guide.md and ${alias}/guide.md`;
  await writeFile(join(root, "SKILL.md"), original);
  await writeFile(join(root, "guide.md"), "INITIAL GUIDE");
  // These unused resources must never be traversed or copied at first send.
  await symlink(join(root, "missing"), join(root, "unused-link"));
  await writeFile(join(root, "unused-large-file"), Buffer.alloc(3 * 1024 * 1024));
  await symlink(root, alias, "dir");
  await run(f, "discover linked skill");
  const [skill] = (await f.host.listSessionSkills(f.session.id)).skills;
  expect(skill.path).toBe(await realpath(join(root, "SKILL.md")));
  const config = f.settings.state.getTask(f.session.id)?.frozenConfiguration as {
    resources: SessionResources;
  };
  const loader = sessionResourceLoader(config.resources);
  expect((await loader.loadSkill(skill.name)).body).toContain(`${root}/guide.md and ${alias}/guide.md`);
  await writeFile(join(root, "SKILL.md"), "---\ndescription: Updated skill\n---\nLATEST BODY");
  await writeFile(join(root, "guide.md"), "LATEST GUIDE");
  expect((await loader.loadSkill(skill.name)).body).toBe("LATEST BODY");
  expect(await readFile(join(root, "guide.md"), "utf8")).toBe("LATEST GUIDE");
  await rm(root, { recursive: true });
  await expect(loader.loadSkill(skill.name)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(root, "guide.md"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(f.dir, "session-resources", "manifests"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
