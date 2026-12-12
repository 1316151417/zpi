import { mkdir, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { CustomCommandsStore } from "../src/main/custom-commands.ts";
import { fixture } from "./helpers/host-fixture.ts";

it("canonicalizes trusted home aliases before checking command storage descendants", async () => {
  const { SessionHost } = await import("../src/main/session-host.ts");
  const { cleanup } = await import("./helpers/host-fixture.ts");
  const f = await fixture((_, response) => done(response));
  await f.host.close();
  const home = join(f.dir, "home"),
    alias = join(f.dir, "home-alias");
  await mkdir(home);
  await symlink(home, alias, "dir");
  const host = new SessionHost(f.dir, f.settings, alias);
  cleanup.push(() => host.close());
  await host.init();
  const command = await host.customCommands.create({ name: "review", prompt: "Review changes" });
  expect(command.filePath).toBe(join(await realpath(home), ".zpi", "commands", "review.md"));
  expect((await host.customCommands.list()).commands.map((item) => item.name)).toEqual(["/review"]);
});

it("uses the submitting session project before user commands and preserves original slash history", async () => {
  const { host, a, b, server } = await fixture((_, response) => {
    send(response, chunk({ content: "ok" }));
    done(response);
  });
  await host.customCommands.create({ name: "review", prompt: "USER $ARGUMENTS" });
  await host.commandServices(a.id).commands.create({ name: "review", prompt: "PROJECT A $1" });
  const sessionA = await host.createSession(a.id),
    sessionB = await host.createSession(b.id);
  host.activateSession(sessionB.id);
  const commandsA = await host.listSessionCustomCommands(sessionA.id);
  expect(commandsA.commands.filter((command) => command.name === "/review")).toHaveLength(1);
  await host.startRun({ sessionId: sessionA.id, text: '/review "first file"' });
  await host.activeRuns.get(sessionA.id)?.done;
  const messages = JSON.stringify(server.requests[0].messages);
  expect(messages).toContain("PROJECT A first file");
  expect(messages).not.toContain("USER first file");
  expect(host.getSessionSnapshot(sessionA.id).view.runs[0].userMessage).toBe('/review "first file"');
  await host.startRun({ sessionId: sessionB.id, text: "/review second" });
  await host.activeRuns.get(sessionB.id)?.done;
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("USER second");
});

it("disabled project command does not fall back to user command, and no request is accepted", async () => {
  const { host, a, server } = await fixture((_, response) => done(response));
  await host.customCommands.create({ name: "review", prompt: "USER" });
  const project = host.commandServices(a.id).commands;
  const command = await project.create({ name: "review", prompt: "PROJECT" });
  await project.setEnabled({ id: command.id, enabled: false });
  const session = await host.createSession(a.id);
  await expect(host.startRun({ sessionId: session.id, text: "/review" })).rejects.toThrow("禁用");
  expect(server.requests).toHaveLength(0);
  expect(host.getSessionSnapshot(session.id).view.runs).toHaveLength(0);
});

it.each([{ maxEntries: 1 }, { maxCommands: 1 }, { maxTotalBytes: 1 }, { maxDepth: 1 }])(
  "will not substitute a user command when the project scan stops at %o",
  async (limits) => {
    const shell = vi.fn(async () => "MOCK SHELL");
    const { host, a, server } = await fixture((_, response) => done(response), shell);
    const services = host.commandServices(a.id);
    const { rootDirectory, stateFilePath } = services.commands;
    const name = limits.maxDepth ? "tools/text/review" : "review";
    const id = `${name.toUpperCase()}.MD`;
    const user = join(host.customCommands.rootDirectory, `${name}.md`);
    await mkdir(dirname(user), { recursive: true });
    await writeFile(user, "WRONG !`fixture`");
    await host.customCommands.create({ name: "unrelated", prompt: "USER" });
    await services.commands.create({ name: "0-first", prompt: "a" });
    await mkdir(dirname(join(rootDirectory, id)), { recursive: true });
    await writeFile(join(rootDirectory, id), "PROJECT");
    await services.commands.setEnabled({ id, enabled: false });
    const normal = services.commands;
    services.commands = new CustomCommandsStore({ rootDirectory, stateFilePath, limits });
    const task = await host.createSession(a.id);
    const catalog = await host.listSessionCustomCommands(task.id);
    expect(catalog.diagnostics.some((item) => item.code === "scan_limit")).toBe(true);
    const invoke = (command: string) => host.startRun({ sessionId: task.id, text: `/${command}` });
    await expect(invoke(name)).rejects.toThrow("禁用");
    expect(catalog.commands.find((entry) => entry.name === `/${name}`)?.enabled).toBe(false);
    expect(host.getSessionSnapshot(task.id).view.runs).toHaveLength(0);
    expect(shell).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    if (!limits.maxEntries) {
      await invoke("unrelated");
      await host.activeRuns.get(task.id)?.done;
      expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("USER");
    }
    services.commands = normal;
    await unlink(join(rootDirectory, id));
    await invoke(name);
    await host.activeRuns.get(task.id)?.done;
    expect(shell).toHaveBeenCalledOnce();
  },
);

it.each(["review", "tools/review"])(
  "an unreadable project /%s cannot activate the user template of the same name",
  async (name) => {
    const shell = vi.fn(async () => "MOCK SHELL");
    const { host, a, b, server } = await fixture((_, response) => done(response), shell);
    const project = host.commandServices(a.id).commands;
    const id = `${name.toUpperCase()}.MD`;
    const userPath = join(host.customCommands.rootDirectory, `${name}.md`);
    const path = join(project.rootDirectory, id);
    await mkdir(dirname(userPath), { recursive: true });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(userPath, "USER !`fixture`");
    await writeFile(path, "PROJECT");
    await project.setEnabled({ id, enabled: false });
    const session = await host.createSession(a.id);
    const invoke = () => host.startRun({ sessionId: session.id, text: `/${name}` });
    await writeFile(path, "---\ndescription: incomplete");
    await expect(invoke()).rejects.toThrow("禁用");
    const catalog = await host.listSessionCustomCommands(session.id);
    expect(catalog.commands).toMatchObject([{ id, enabled: false }]);
    expect(catalog.diagnostics).toMatchObject([{ code: "invalid_frontmatter", path }]);
    expect((await project.list()).commands).toEqual([]);
    await writeFile(path, "PROJECT");
    await expect(invoke()).rejects.toThrow("禁用");
    expect(host.getSessionSnapshot(session.id).view.runs).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
    expect(shell).not.toHaveBeenCalled();

    const other = await host.createSession(b.id);
    await host.startRun({ sessionId: other.id, text: `/${name}` });
    await host.activeRuns.get(other.id)?.done;
    expect(shell).toHaveBeenCalledOnce();
    await unlink(path);
    await invoke();
    await host.activeRuns.get(session.id)?.done;
    expect(shell).toHaveBeenCalledTimes(2);
    expect(server.requests).toHaveLength(2);
  },
);

it("fresh disk content is used at invocation without scanning other framework directories", async () => {
  const { host, a, dir, server } = await fixture((_, response) => done(response));
  const command = await host.customCommands.create({ name: "review", prompt: "OLD" });
  const ignored = join(dir, "agent", ".agents", "commands");
  await mkdir(ignored, { recursive: true });
  await writeFile(join(ignored, "secret.md"), "DO NOT DISCOVER");
  await writeFile(command.filePath, "---\ndescription: Updated\n---\nNEW $ARGUMENTS");
  const session = await host.createSession(a.id);
  expect((await host.listSessionCustomCommands(session.id)).commands.map((item) => item.name)).toEqual([
    "/review",
  ]);
  await host.startRun({ sessionId: session.id, text: "/review now" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain("NEW now");
  expect(await readFile(join(ignored, "secret.md"), "utf8")).toBe("DO NOT DISCOVER");
});

it("existing sessions discover new commands, current templates and switches without persisting a catalog", async () => {
  const { host, a, settings, server } = await fixture((_, response) => done(response));
  const session = await host.createSession(a.id);
  const run = async (text: string) => {
    await host.startRun({ sessionId: session.id, text });
    await host.activeRuns.get(session.id)?.done;
  };
  await run("capture context");
  const frozen = structuredClone(settings.state.getTask(session.id)?.frozenConfiguration);
  const command = await host.customCommands.create({ name: "live", prompt: "FIRST $ARGUMENTS" });
  const scan = vi.spyOn(host.plugins.collaboration.profiles, "listAsync");
  try {
    await run("/live one");
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("FIRST one");
  const suggestion = (await host.listSessionCustomCommands(session.id)).commands[0];
  for (const field of ["prompt", "revision", "skills"]) expect(suggestion).not.toHaveProperty(field);
  await writeFile(command.filePath, "---\ndescription: Updated\n---\nLATEST $ARGUMENTS");
  expect((await host.listSessionCustomCommands(session.id)).commands[0].description).toBe("Updated");
  await run("/live two");
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("LATEST two");
  await host.customCommands.setEnabled({ id: command.id, enabled: false });
  expect((await host.listSessionCustomCommands(session.id)).commands[0].enabled).toBe(false);
  await expect(host.startRun({ sessionId: session.id, text: "/live blocked" })).rejects.toThrow("禁用");
  expect(server.requests).toHaveLength(3);
  const enabled = await host.customCommands.setEnabled({ id: command.id, enabled: true });
  await run("/live three");
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("LATEST three");
  await host.customCommands.delete({ id: command.id, expectedRevision: enabled.revision });
  expect((await host.listSessionCustomCommands(session.id)).commands).toEqual([]);
  expect(settings.state.getTask(session.id)?.frozenConfiguration).toEqual(frozen);
  const systems = server.requests.map((request) =>
    (request.messages as unknown as { role: string }[]).filter((message) => message.role === "system"),
  );
  for (const system of systems) expect(system).toEqual(systems[0]);
});

it("current project commands override user commands even when added or disabled after the first turn", async () => {
  const { host, a, server } = await fixture((_, response) => done(response));
  await host.customCommands.create({ name: "review", prompt: "USER" });
  const session = await host.createSession(a.id);
  await host.startRun({ sessionId: session.id, text: "first" });
  await host.activeRuns.get(session.id)?.done;
  const project = host.commandServices(a.id).commands;
  const command = await project.create({ name: "review", prompt: "PROJECT" });
  await host.startRun({ sessionId: session.id, text: "/review" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("PROJECT");
  const disabled = await project.setEnabled({ id: command.id, enabled: false });
  await expect(host.startRun({ sessionId: session.id, text: "/review" })).rejects.toThrow("禁用");
  expect(server.requests).toHaveLength(2);
  await project.delete({ id: command.id, expectedRevision: disabled.revision });
  await host.startRun({ sessionId: session.id, text: "/review" });
  await host.activeRuns.get(session.id)?.done;
  const messages = (server.requests.at(-1)?.messages ?? []) as unknown as { role: string; content: string }[];
  expect(messages.at(-1)?.content).toContain("USER");
});

it("updated commands resolve new skill dependencies with current enable settings before running shell", async () => {
  const shell = vi.fn(async () => "MOCK SHELL");
  const { host, a, settings, server } = await fixture((_, response) => done(response), shell);
  const command = await host.customCommands.create({ name: "review", prompt: "REVIEW" });
  const session = await host.createSession(a.id);
  await host.startRun({ sessionId: session.id, text: "capture without skills" });
  await host.activeRuns.get(session.id)?.done;
  const directory = join(a.path, ".agents", "skills", "late");
  const path = join(directory, "SKILL.md");
  await mkdir(directory, { recursive: true });
  await writeFile(path, "---\ndescription: New skill\n---\nLATEST SKILL BODY");
  await writeFile(command.filePath, "---\nskills: late\n---\nREVIEW !`fixture`");
  await host.startRun({ sessionId: session.id, text: "/review" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain("LATEST SKILL BODY");
  expect(shell).toHaveBeenCalledTimes(1);
  settings.setSkillEnabled(path, false);
  await host.startRun({ sessionId: session.id, text: "/review" });
  await host.activeRuns.get(session.id)?.done;
  expect(host.getSessionSnapshot(session.id).view.runs.at(-1)).toMatchObject({ status: "error" });
  expect(server.requests).toHaveLength(2);
  expect(shell).toHaveBeenCalledTimes(1);
});

it("built-in init remains authoritative over a conflicting custom command", async () => {
  const { host, a, server } = await fixture((_, response) => done(response));
  await mkdir(host.customCommands.rootDirectory, { recursive: true });
  await writeFile(join(host.customCommands.rootDirectory, "init.md"), "SHADOWED BUILTIN");
  expect(
    (await host.customCommands.list()).diagnostics.some((item) => item.code === "unsupported_name"),
  ).toBe(true);
  const session = await host.createSession(a.id);
  await host.startRun({ sessionId: session.id, text: "/init" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain("AGENTS.md");
  expect(JSON.stringify(server.requests[0].messages)).not.toContain("SHADOWED BUILTIN");
  expect(server.requests).toHaveLength(1);
});

it("shell expansion runs only on dispatch, once, in the submitting session and keeps display text", async () => {
  const { SessionHost } = await import("../src/main/session-host.ts");
  const { cleanup } = await import("./helpers/host-fixture.ts");
  const { deferred } = await import("../../../tests/fake-server.ts");
  const gate = deferred();
  const f = await fixture(async (_body, response) => {
    if (f.server.requests.length === 1) await gate.promise;
    done(response);
  });
  await f.host.close();
  const calls: Array<{ command: string; cwd: string; sessionId: string }> = [];
  const host = new SessionHost(
    f.dir,
    f.settings,
    join(f.dir, "agent"),
    undefined,
    undefined,
    undefined,
    undefined,
    async (command, context) => {
      calls.push({ command, cwd: context.cwd, sessionId: context.sessionId });
      return "MOCK OUTPUT";
    },
  );
  cleanup.push(() => host.close());
  await host.init();
  await host.commandServices(f.a.id).commands.create({ name: "shell", prompt: "Result !`fixture $1`" });
  const a = await host.createSession(f.a.id),
    b = await host.createSession(f.b.id);
  await host.listSessionCustomCommands(a.id);
  expect(calls).toHaveLength(0);
  await host.startRun({ sessionId: a.id, text: "first" });
  const queued = await host.submitInput({ sessionId: a.id, text: '/shell "file name"' });
  expect(queued).toHaveProperty("queueItemId");
  expect(calls).toHaveLength(0);
  host.activateSession(b.id);
  gate.resolve();
  await expect.poll(() => calls.length).toBe(1);
  await expect.poll(() => f.server.requests.length).toBe(2);
  await host.activeRuns.get(a.id)?.done;
  expect(calls[0]).toEqual({ command: "fixture file name", cwd: f.a.path, sessionId: a.id });
  expect(JSON.stringify(f.server.requests[1].messages)).toContain("MOCK OUTPUT");
  expect(host.getSessionSnapshot(a.id).view.runs.at(-1)?.userMessage).toBe('/shell "file name"');
});

it("abort cancels template preparation and never sends a model request or automatically retries shell", async () => {
  const { SessionHost } = await import("../src/main/session-host.ts");
  const { cleanup } = await import("./helpers/host-fixture.ts");
  const f = await fixture((_, response) => done(response));
  await f.host.close();
  let calls = 0;
  const host = new SessionHost(
    f.dir,
    f.settings,
    join(f.dir, "agent"),
    undefined,
    undefined,
    undefined,
    undefined,
    async (_command, context) => {
      calls++;
      return new Promise<string>((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  );
  cleanup.push(() => host.close());
  await host.init();
  await host.customCommands.create({ name: "shell", prompt: "!`fixture`" });
  const session = await host.createSession(f.a.id);
  const run = await host.startRun({ sessionId: session.id, text: "/shell" });
  await expect.poll(() => calls).toBe(1);
  await host.abortRun({ sessionId: session.id, runId: run.runId });
  expect(host.getSessionSnapshot(session.id).view.runs[0].status).toBe("aborted");
  expect(f.server.requests).toHaveLength(0);
  expect(calls).toBe(1);
});

it("required skills use the owning session resource loader and preserve metadata on edit", async () => {
  const { host, a, server } = await fixture((_, response) => done(response));
  const skillDirectory = join(a.path, ".zpi", "skills", "review-skill");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    join(skillDirectory, "SKILL.md"),
    "---\nname: review-skill\ndescription: Fixture review skill\n---\nREQUIRED SKILL BODY",
  );
  const command = await host.commandServices(a.id).commands.create({ name: "review", prompt: "REVIEW" });
  await writeFile(command.filePath, "---\nskills: [review-skill]\ndisable-noninteractive: true\n---\nREVIEW");
  const session = await host.createSession(a.id);
  const catalog = await host.listSessionCustomCommands(session.id);
  expect(catalog.commands[0].disableNonInteractive).toBe(true);
  await host.startRun({ sessionId: session.id, text: "/review" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain("REQUIRED SKILL BODY");
  expect(JSON.stringify(server.requests[0].messages)).not.toContain("invoke the Skill tool");
});

it("subagent mentions route through the existing Agent tool and honor session capability snapshots", async () => {
  const { host, settings, a, server } = await fixture((_, response) => done(response));
  settings.setPluginEnabled("zpi.collaboration", true);
  const session = await host.createSession(a.id);
  expect(
    (await host.listSessionCustomCommands(session.id)).subagents?.some((agent) => agent.name === "Explore"),
  ).toBe(true);
  await host.startRun({ sessionId: session.id, text: "@Explore inspect the entry point" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain('subagent_type \\"Explore\\"');
  expect(JSON.stringify(server.requests[0].tools)).toContain('"name":"Agent"');
  expect(host.getSessionSnapshot(session.id).view.runs[0].userMessage).toBe(
    "@Explore inspect the entry point",
  );
  settings.setPluginEnabled("zpi.collaboration", false);
  expect((await host.listSessionCustomCommands(session.id)).subagents?.length).toBeGreaterThan(0);
  const disabled = await host.createSession(a.id);
  expect((await host.listSessionCustomCommands(disabled.id)).subagents).toEqual([]);
  await expect(host.startRun({ sessionId: disabled.id, text: "@Explore inspect" })).rejects.toThrow("未启用");
  expect(server.requests).toHaveLength(1);
});

it("sends an unknown mention unchanged with collaboration disabled and a non-directory project agents path", async () => {
  const { host, settings, a, server } = await fixture((_, response) => {
    send(response, chunk({ content: "ok" }));
    done(response);
  });
  settings.setPluginEnabled("zpi.collaboration", false);
  const path = join(a.path, ".zpi", "agents");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "project file");
  const session = await host.createSession(a.id);
  const text = "@someone Could you check this?";
  await host.startRun({ sessionId: session.id, text });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain(text);
  expect(host.getSessionSnapshot(session.id).view.runs[0].userMessage).toBe(text);
  await expect(host.startRun({ sessionId: session.id, text: "@Explore inspect" })).rejects.toThrow("未启用");
  expect(server.requests).toHaveLength(1);
  expect(await readFile(path, "utf8")).toBe("project file");
});

it("internal subagent inputs never interpret user command templates or agent mentions", async () => {
  const shell = vi.fn(async () => "MOCK SHELL");
  const { host, a, server } = await fixture((_, response) => done(response), shell);
  await host.customCommands.create({ name: "shell", prompt: "!`MUST NEVER EXECUTE`" });
  const session = await host.createSession(a.id);
  await host.startRun({ sessionId: session.id, text: "/shell" }, undefined, true);
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain("/shell");
  expect(JSON.stringify(server.requests[0].messages)).not.toContain("MUST NEVER EXECUTE");
  await host.startRun({ sessionId: session.id, text: "@Explore delegated text" }, undefined, true);
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[1].messages)).toContain("@Explore delegated text");
  expect(JSON.stringify(server.requests[1].messages)).not.toContain("Use the Agent tool with subagent_type");
  expect(shell).not.toHaveBeenCalled();
});

it("a readonly Agent delegation cannot run command shell templates", async () => {
  const { SessionHost } = await import("../src/main/session-host.ts");
  const { cleanup } = await import("./helpers/host-fixture.ts");
  let parentSent = false;
  const f = await fixture((body, response) => {
    const tools = JSON.stringify(body.tools);
    if (tools.includes('"name":"Agent"') && !parentSent) {
      parentSent = true;
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "readonly-delegation",
              type: "function",
              function: {
                name: "Agent",
                arguments: JSON.stringify({
                  description: "Inspect",
                  prompt: "/shell",
                  subagent_type: "readonly-fixture",
                }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "done" }));
      done(response);
    }
  });
  await f.host.close();
  const shell = vi.fn(async () => "MOCK SHELL");
  const host = new SessionHost(
    f.dir,
    f.settings,
    join(f.dir, "agent"),
    undefined,
    undefined,
    undefined,
    undefined,
    shell,
  );
  cleanup.push(() => host.close());
  await host.init();
  f.settings.setPluginEnabled("zpi.collaboration", true);
  host.plugins.saveSubagent({
    scope: "user",
    sessionId: null,
    config: {
      name: "readonly-fixture",
      description: "Read only",
      systemPrompt: "Inspect only",
      color: "blue",
      injectAgentsMd: false,
      tools: ["read"],
    },
  });
  await host.customCommands.create({ name: "shell", prompt: "!`fixture`" });
  const session = await host.createSession(f.a.id);
  await host.startRun({ sessionId: session.id, text: "delegate inspection" });
  await host.activeRuns.get(session.id)?.done;
  expect(shell).not.toHaveBeenCalled();
  const child = f.server.requests.find((body) => !JSON.stringify(body.tools).includes('"name":"Agent"'));
  expect(child).toBeDefined();
  expect(JSON.stringify(child?.messages)).toContain("/shell");
  expect(JSON.stringify(child?.tools)).not.toContain('"name":"bash"');
  await host.startRun({ sessionId: session.id, text: "/shell" });
  await host.activeRuns.get(session.id)?.done;
  expect(shell).toHaveBeenCalledTimes(1);
});

it("a command appearing during preparation cannot introduce unaccepted shell side effects", async () => {
  const shell = vi.fn(async () => "MOCK SHELL");
  const { host, a, server } = await fixture((_, response) => done(response), shell);
  const original = host.customCommands.list.bind(host.customCommands);
  let reads = 0;
  const spy = vi.spyOn(host.customCommands, "list").mockImplementation(async () => {
    reads++;
    if (reads === 2) await host.customCommands.create({ name: "late", prompt: "!`fixture-never-run`" });
    return original();
  });
  const session = await host.createSession(a.id);
  try {
    await expect(host.startRun({ sessionId: session.id, text: "/late" })).rejects.toThrow("准备期间已更改");
    expect(server.requests).toHaveLength(0);
    expect(shell).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it.each(["edited", "deleted", "disabled"])(
  "rejects a command %s during preparation before any shell side effects",
  async (change) => {
    const shell = vi.fn(async () => "MOCK SHELL");
    const { host, a, server } = await fixture((_, response) => done(response), shell);
    const command = await host.customCommands.create({ name: "race", prompt: "!`fixture-original`" });
    const original = host.customCommands.list.bind(host.customCommands);
    let reads = 0;
    const spy = vi.spyOn(host.customCommands, "list").mockImplementation(async () => {
      if (++reads === 2) {
        if (change === "edited") await writeFile(command.filePath, "Changed !`fixture-changed`");
        else if (change === "deleted") await unlink(command.filePath);
        else await host.customCommands.setEnabled({ id: command.id, enabled: false });
      }
      return original();
    });
    const session = await host.createSession(a.id);
    try {
      await host.startRun({ sessionId: session.id, text: "/race" });
      await host.activeRuns.get(session.id)?.done;
      const run = host.getSessionSnapshot(session.id).view.runs[0];
      expect(reads).toBe(2);
      expect(run.status).toBe("error");
      expect(JSON.stringify(run)).toContain(change === "disabled" ? "禁用" : "准备期间已更改");
      expect(server.requests).toHaveLength(0);
      expect(shell).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);

it("uses the same normalized uppercase colon invocation in both preparation phases", async () => {
  const { host, a, server } = await fixture((_, response) => done(response));
  const directory = join(host.customCommands.rootDirectory, "Tools");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "Review.md"), "NESTED $ARGUMENTS");
  const session = await host.createSession(a.id);
  await host.startRun({ sessionId: session.id, text: "/TOOLS:REVIEW argument" });
  await host.activeRuns.get(session.id)?.done;
  expect(JSON.stringify(server.requests[0].messages)).toContain("NESTED argument");
});
