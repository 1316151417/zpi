import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assembleSession,
  createCodingTools,
  type PluginSnapshot,
  SessionManager,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { deferred, fakeModel } from "../../../tests/fake-server.ts";
import { desktopPluginManifests } from "../src/index.ts";
import type { BuiltinPluginPorts, PluginConfiguration, PluginSessionRecord } from "../src/ports.ts";
import { BuiltinPluginRuntime } from "../src/runtime.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "zpi-builtin-runtime-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const settings = new Map<string, unknown>();
  const records = new Map<string, PluginSessionRecord>([
    ["owner", { id: "owner", projectId: null, title: "Task" }],
  ]);
  const snapshots: PluginSnapshot[] = structuredClone([...desktopPluginManifests]);
  const config: PluginConfiguration = { plugins: snapshots };
  const ports: BuiltinPluginPorts = {
    directory,
    homeDirectory: directory,
    storage: {
      getSetting<T>(key: string) {
        return settings.get(key) as T | undefined;
      },
      setSetting: (key, value) => {
        settings.set(key, value);
      },
      setRuntime: vi.fn(),
    },
    sessions: {
      get: (id) => records.get(id),
      cwd: () => directory,
      configuration: () => config,
      configure: vi.fn(),
      state: () => ({ titleState: "new" }),
      update: vi.fn(),
      createChild: vi.fn(async () => "child"),
      delete: vi.fn(async () => {}),
      select: vi.fn(),
      run: vi.fn(async () => {}),
      deliverAfterInput: (_id, deliver) => deliver(),
      active: () => undefined,
      stop: vi.fn(async () => {}),
      closed: (id) => !records.has(id),
      deleting: () => false,
      blocked: () => false,
      history: () => ({
        snapshot: () => ({ generation: "generation", endSeq: 0 }),
        readRange: () => [],
      }),
    },
    models: {
      valid: () => true,
      selection: () => null,
    },
    files: { preview: async () => ({ kind: "text", text: "" }) },
    credentials: () => "",
    fetch: vi.fn(async () => {
      throw new Error("Unexpected network call");
    }),
    closing: () => false,
    publish: vi.fn(),
    titleChanged: vi.fn(),
    notify: vi.fn(() => true),
    error: vi.fn(),
  };
  const runtime = new BuiltinPluginRuntime(ports);
  cleanup.push(async () => {
    await runtime.close();
  });
  return { runtime, ports, snapshots, directory, records };
}

test("all seven runtimes assemble with generic ports and preview performs no execution", async () => {
  const { runtime, ports, snapshots, directory } = await fixture();
  const contributions = runtime.contributions(
    snapshots,
    { sessionId: "preview", cwd: directory, preview: true },
    { validate: () => {}, bind: (snapshot) => snapshot, agents: () => [] },
  );
  const assembly = assembleSession({ ...contributions, builtinTools: createCodingTools(directory) });
  expect(contributions.plugins?.slice(0, 7).map((plugin) => plugin.runtime)).toEqual([
    "desktop.questions",
    "desktop.web-search",
    "desktop.collaboration",
    "desktop.background-tasks",
    "desktop.memory",
    "desktop.session-title",
    "desktop.notifications",
  ]);
  const tools = assembly.activeTools.map((tool) => tool.name);
  expect(tools).toEqual(
    expect.arrayContaining([
      "AskUserQuestion",
      "web_search",
      "web_fetch",
      "Agent",
      "SendMessage",
      "TaskOutput",
      "TaskStop",
    ]),
  );
  expect(tools.filter((name) => name === "TaskOutput")).toHaveLength(1);
  expect(Object.values(assembly.getContextSections()).join("\n")).toContain("Available agent types");
  expect(ports.fetch).not.toHaveBeenCalled();
  expect(ports.sessions.run).not.toHaveBeenCalled();
  expect(ports.storage.setRuntime).not.toHaveBeenCalled();
  expect(await readdir(directory)).toEqual([]);
});

test("memory snapshots and child inheritance keep one copy of injected instructions", async () => {
  const { runtime } = await fixture();
  const legacy = {
    instructions: ["INJECTED MEMORY"],
    shortInstructions: ["INJECTED MEMORY"],
    diagnostics: [],
  };
  runtime.memory.restore("owner", legacy);
  expect(runtime.memory.snapshot("owner")).toEqual({
    instructions: ["INJECTED MEMORY"],
    diagnostics: [],
  });
  expect(runtime.memory.inherit("owner")).toEqual({ memoryInstructions: ["INJECTED MEMORY"] });
  legacy.instructions.push("LATER CHANGE");
  expect(runtime.memory.instructions("owner")).toEqual(["INJECTED MEMORY"]);
  runtime.restoreResources("legacy-without-resources");
  expect(runtime.memory.snapshot("legacy-without-resources")).toEqual({
    instructions: [],
    diagnostics: [],
  });
});

test("imported Agent definitions are loaded only when collaboration requests them", async () => {
  const { runtime, snapshots, directory } = await fixture();
  const agents = vi.fn(() => []);
  const external = { validate: () => {}, bind: (snapshot: PluginSnapshot) => snapshot, agents };
  const context = { sessionId: "preview", cwd: directory, preview: true };
  const disabled = runtime.contributions(
    snapshots.filter((plugin) => plugin.runtime !== "desktop.collaboration"),
    context,
    external,
  );
  assembleSession({ ...disabled, builtinTools: createCodingTools(directory) }).getContextSections();
  expect(agents).not.toHaveBeenCalled();

  const enabled = runtime.contributions(snapshots, context, external);
  expect(agents).not.toHaveBeenCalled();
  assembleSession({ ...enabled, builtinTools: createCodingTools(directory) }).getContextSections();
  expect(agents).toHaveBeenCalledOnce();
});

test("parallel profile discovery preserves user-before-workspace ordering and workspace precedence", async () => {
  const { runtime, directory } = await fixture();
  const config = {
    name: "reviewer",
    description: "User reviewer",
    systemPrompt: "USER ROLE",
    color: "blue" as const,
    injectAgentsMd: false,
  };
  runtime.saveSubagent({ config, scope: "user", sessionId: null });
  runtime.saveSubagent({
    config: { ...config, description: "Workspace reviewer", systemPrompt: "WORKSPACE ROLE" },
    scope: "workspace",
    sessionId: "owner",
  });
  const catalog = await runtime.collaboration.profiles.listAsync(directory);
  expect(catalog.agents.filter((agent) => agent.name === "reviewer").map((agent) => agent.scope)).toEqual([
    "user",
    "workspace",
  ]);
  const current = await runtime.collaboration.currentProfiles("owner");
  expect(current.filter((agent) => agent.name === "reviewer")).toMatchObject([
    { scope: "workspace", systemPrompt: "WORKSPACE ROLE" },
  ]);
});

test.each(["disabled", "child"])(
  "resource snapshots skip %s agents and preserve memory capture",
  async (mode) => {
    const { runtime, ports } = await fixture();
    const config = ports.sessions.configuration("owner");
    const profile = runtime.listSubagents("owner", []).agents[0];
    if (!profile) throw new Error("Missing agent");
    const scan = vi.spyOn(runtime.collaboration.profiles, "listAsync");
    const capture = vi.spyOn(runtime.memory, "capture");
    const result = await runtime.captureResources(
      "owner",
      mode === "disabled"
        ? {
            ...config,
            plugins: config.plugins.filter((plugin) => plugin.runtime !== "desktop.collaboration"),
          }
        : { ...config, subagentProfile: profile },
      [profile],
    );
    expect(scan).not.toHaveBeenCalled();
    expect(result.agents).toEqual([]);
    expect(capture).toHaveBeenCalledOnce();
  },
);

test("ordinary messages skip Agent parsing while mentions still resolve", async () => {
  const { runtime } = await fixture();
  const imported = vi.fn(() => []);
  expect(await runtime.agentRequest("owner", "An ordinary user message", imported)).toBeUndefined();
  expect(imported).not.toHaveBeenCalled();

  const agent = runtime.listSubagents("owner", []).agents[0];
  if (!agent) throw new Error("Missing builtin agent");
  expect(await runtime.agentRequest("owner", `@${agent.name} Inspect the task`, imported)).toEqual({
    agent: agent.name,
    prompt: "Inspect the task",
  });
  expect(imported).toHaveBeenCalledOnce();
});

test("disabled collaboration still recognizes user and imported agents beside a workspace placeholder", async () => {
  const { runtime, ports, directory } = await fixture();
  ports.sessions.configuration("owner").plugins = [];
  const profile = runtime.listSubagents("owner", []).agents[0];
  const imported = () => [{ ...profile, name: "plugin-agent" }];
  await mkdir(join(directory, "agents"));
  await writeFile(
    join(directory, "agents", "review.md"),
    "---\nname: reviewer\ndescription: Review\n---\nReview this.",
  );
  await mkdir(join(directory, ".zpi"));
  await writeFile(join(directory, ".zpi", "agents"), "project file");
  for (const name of ["Reviewer", "plugin-agent", "general-purpose"])
    await expect(runtime.agentRequest("owner", `@${name} check this`, imported)).rejects.toThrow("未启用");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "disabled collaboration cannot assume an unreadable agent directory contains no matching names",
  async () => {
    const { runtime, ports, directory } = await fixture();
    ports.sessions.configuration("owner").plugins = [];
    const path = join(directory, ".zpi", "agents");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "review.md"), "---\nname: reviewer\ndescription: Review\n---\nReview this.");
    await chmod(path, 0);
    try {
      await expect(runtime.agentRequest("owner", "@reviewer inspect", () => [])).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      await chmod(path, 0o700);
    }
    await expect(runtime.agentRequest("owner", "@reviewer inspect", () => [])).rejects.toThrow("未启用");
  },
);

test.each(["disabled", "child"])(
  "slash suggestions skip imported Agent parsing for %s collaboration",
  async (mode) => {
    const { runtime, ports } = await fixture();
    const original = ports.sessions.configuration("owner");
    const profile = runtime.listSubagents("owner", []).agents[0];
    if (!profile) throw new Error("Missing builtin agent");
    const configuration = vi
      .spyOn(ports.sessions, "configuration")
      .mockReturnValue(
        mode === "disabled" ? { ...original, plugins: [] } : { ...original, subagentProfile: profile },
      );
    const imported = vi.fn(() => []);
    expect(await runtime.commandSubagents("owner", imported)).toEqual([]);
    expect(imported).not.toHaveBeenCalled();

    configuration.mockReturnValue(original);
    expect(await runtime.commandSubagents("owner", imported)).toContainEqual(profile);
    expect(imported).toHaveBeenCalledOnce();
  },
);

test("plugin shutdown attempts every owner and retains original failures", async () => {
  const { runtime } = await fixture();
  const failure = new Error("collaboration failed to close");
  const collaboration = vi.spyOn(runtime.collaboration, "close").mockRejectedValueOnce(failure);
  const background = vi.spyOn(runtime.background, "close");
  const titles = vi.spyOn(runtime.titles, "close");
  const notifications = vi.spyOn(runtime.notifications, "close");
  await expect(runtime.close()).rejects.toBe(failure);
  for (const owner of [collaboration, background, titles, notifications])
    expect(owner).toHaveBeenCalledOnce();
});

test("a late child result is durable while the parent's current run is cancelled", async () => {
  const { runtime, ports } = await fixture();
  vi.spyOn(ports.sessions, "active").mockReturnValue({
    runId: "cancelled-run",
    done: Promise.resolve(),
    aborted: true,
  });
  await runtime.inbox.deliver({
    parentSessionId: "owner",
    agentId: "child",
    agentType: "Explore",
    description: "Late findings",
    status: "completed",
    result: "Retain for the next interaction",
  });
  expect(ports.storage.setRuntime).toHaveBeenCalledWith(
    "owner",
    "subagent_inbox",
    "inbox",
    [expect.objectContaining({ text: expect.stringContaining("Retain for the next interaction") })],
    "queued",
  );
  expect(ports.sessions.run).not.toHaveBeenCalled();
});

const bashResult = {
  parentSessionId: "owner",
  agentId: "exec_job",
  agentType: "bash",
  description: "Build",
  status: "completed" as const,
  result: "Build finished",
};

test.each(["active stop", "handoff stop", "normal handoff"])(
  "unconsumed SendMessage guidance respects %s without discarding task results",
  async (mode) => {
    const { runtime, ports, records, directory } = await fixture();
    records.set("child", { id: "child", parentSessionId: "owner", projectId: null, title: "Child" });
    runtime.collaboration.restore({
      agentId: "agent",
      childSessionId: "child",
      parentSessionId: "owner",
      parentToolCallId: "tool",
      agentType: "Explore",
      description: "Explore",
      color: "blue",
      background: true,
      status: "interrupted",
      startedAt: 1,
      modelLabel: "model",
      totalToolUseCount: 0,
      totalTokens: 0,
    });
    runtime.collaboration.update("agent", { status: "running" });
    const turn = { runId: "preparing", done: Promise.resolve(), aborted: false };
    const active = vi
      .spyOn(ports.sessions, "active")
      .mockImplementation((id) => (id === "child" ? turn : undefined));
    const send = runtime.collaboration.tools("owner").find((tool) => tool.name === "SendMessage");
    if (!send) throw new Error("Missing SendMessage");
    const reply = await send.execute(
      "guide",
      { to: "agent", summary: "Earlier scope", message: "OLD_GUIDANCE" },
      undefined,
      undefined,
      {
        cwd: directory,
        model: fakeModel(""),
        sessionManager: SessionManager.inMemory(),
        isIdle: () => false,
        getSystemPrompt: () => "",
      },
    );
    expect(reply.details).toMatchObject({ status: "success", delivery: "steered" });
    await runtime.inbox.deliver({ ...bashResult, parentSessionId: "child" }, undefined, true);
    if (mode === "active stop") {
      turn.aborted = true;
      await runtime.stopSession("child");
    }
    const next = runtime.settle(
      "child",
      turn,
      { status: turn.aborted ? "aborted" : "completed", endedAt: 2 },
      String,
    );
    active.mockReturnValue(undefined);
    if (mode === "handoff stop") await runtime.collaboration.stop("owner", "agent");
    if (mode !== "normal handoff") runtime.collaboration.update("agent", { status: "running" });
    runtime.continueRun("child", next);
    if (mode === "normal handoff")
      expect(ports.sessions.run).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining("OLD_GUIDANCE") }),
        true,
      );
    else expect(ports.sessions.run).not.toHaveBeenCalled();
    const steer = vi.fn(() => true);
    runtime.observe(
      "child",
      { runId: "later", done: Promise.resolve(), session: { steer } },
      { type: "agent_start" },
    );
    expect(steer).not.toHaveBeenCalled();
    expect(runtime.inbox.followUp("child")).toMatchObject([
      { text: expect.stringContaining("Build finished") },
    ]);
  },
);

test("a Bash wake that never accepted its input cannot feed or reschedule itself", async () => {
  const { runtime, ports } = await fixture();
  const wake = { runId: "wake", done: Promise.resolve(), session: { steer: vi.fn(() => true) } };
  const active = vi.spyOn(ports.sessions, "active");
  vi.mocked(ports.sessions.run).mockImplementationOnce(async () => {
    active.mockReturnValue(wake);
  });
  await runtime.inbox.deliver(bashResult, undefined, true);
  expect(ports.sessions.run).toHaveBeenCalledTimes(1);
  const [input] = vi.mocked(ports.sessions.run).mock.calls[0];
  expect(runtime.inbox.followUp("owner")).toMatchObject([{ deliveryId: input.deliveryId }]);
  runtime.inbox.offer("owner", wake, true);
  expect(wake.session.steer).not.toHaveBeenCalled();
  expect(runtime.settle("owner", wake, { status: "error", endedAt: 3 }, String)).toBeUndefined();
  const next = { runId: "user", done: Promise.resolve() };
  const later = runtime.settle("owner", next, { status: "completed", endedAt: 5 }, String);
  expect(later?.input.deliveryId).toBe(input.deliveryId);
  runtime.inbox.acknowledge("owner", input.text, input.deliveryId);
  active.mockReturnValue(undefined);
  runtime.continueRun("owner", later);
  expect(ports.sessions.run).toHaveBeenCalledTimes(1);
  expect(runtime.inbox.followUp("owner")).toEqual([]);
});

const handoffs = ["running", "aborted", "superseded", "active", "resumed"];
test.each(handoffs)("a Bash continuation respects the %s child at handoff", async (state) => {
  const { runtime, ports, records, directory } = await fixture();
  records.set("child", { id: "child", parentSessionId: "owner", projectId: null, title: "Child" });
  const task = {
    agentId: "agent",
    childSessionId: "child",
    parentSessionId: "owner",
    parentToolCallId: "tool",
    agentType: "Explore",
    description: "Explore",
    color: "blue",
    background: true,
    status: "running" as const,
    startedAt: 1,
    modelLabel: "model",
    totalToolUseCount: 0,
    totalTokens: 0,
  };
  runtime.collaboration.restore(task);
  runtime.collaboration.update(task.agentId, { status: "running" });
  const turn = { runId: "child-turn", done: Promise.resolve() };
  const active = vi.spyOn(ports.sessions, "active").mockReturnValue(turn);
  await runtime.inbox.deliver({ ...bashResult, parentSessionId: "child" }, undefined, true);
  const continuation = runtime.settle("child", turn, { status: "completed", endedAt: 2 }, String);
  expect(continuation?.childAgentId).toBe("agent");
  active.mockReturnValue(undefined);
  if (state === "aborted") runtime.collaboration.update(task.agentId, { status: "aborted" });
  const replacement = { runId: "next", done: Promise.resolve() };
  const newer =
    state === "superseded"
      ? runtime.settle("child", replacement, { status: "completed", endedAt: 3 }, String)
      : undefined;
  if (state === "active") active.mockReturnValue(replacement);
  if (state === "resumed")
    runtime.collaboration.update(task.agentId, { outputFile: join(directory, "next-output") });
  if (state === "active" || state === "resumed") vi.spyOn(ports.sessions, "blocked").mockReturnValue(true);
  runtime.continueRun("child", continuation);
  if (state !== "running") expect(ports.sessions.run).not.toHaveBeenCalled();
  if (state === "superseded") runtime.continueRun("child", newer);
  if (state === "running" || state === "superseded")
    expect(ports.sessions.run).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: continuation?.input.deliveryId }),
      true,
    );
  expect(runtime.inbox.followUp("child")).toHaveLength(1);
  expect(runtime.collaboration.taskForChild("child")?.status).toBe(
    state === "aborted" ? "aborted" : "running",
  );
  active.mockReturnValue(undefined);
});

test.each(["reserve", "prepare"])(
  "a child Bash continuation failing to %s settles its owning job",
  async (stage) => {
    const { runtime, ports, records, directory } = await fixture();
    records.set("child", { id: "child", parentSessionId: "owner", projectId: null, title: "Child" });
    vi.spyOn(ports.models, "selection").mockReturnValue({
      provider: "test",
      modelId: "test",
      reasoning: "none",
    });
    const finish = deferred();
    const turn = { runId: "child-turn", done: finish.promise };
    let running: typeof turn | undefined;
    vi.spyOn(ports.sessions, "active").mockImplementation((id) => (id === "child" ? running : undefined));
    vi.mocked(ports.sessions.run).mockImplementation(async (input) => {
      if (!input.subagentNotification) {
        running = turn;
        return;
      }
      if (stage === "prepare") {
        // SessionHost releases the reserved run before rejecting asynchronous initialization.
        const preparation = deferred();
        running = { runId: "preparing", done: preparation.promise };
        await new Promise<void>((resolve) => setImmediate(resolve));
        running = undefined;
        preparation.resolve();
      }
      await Promise.reject(new Error("cannot start follow-up"));
    });
    try {
      const agent = runtime.collaboration.tools("owner").find((tool) => tool.name === "Agent");
      if (!agent) throw new Error("Missing Agent");
      await agent.execute(
        "call",
        { description: "Search", prompt: "Inspect files", run_in_background: true },
        undefined,
        undefined,
        {
          cwd: directory,
          model: fakeModel(""),
          sessionManager: SessionManager.inMemory(),
          isIdle: () => false,
          getSystemPrompt: () => "",
        },
      );
      await runtime.inbox.deliver({ ...bashResult, parentSessionId: "child" }, undefined, true);
      const continuation = runtime.settle("child", turn, { status: "completed", endedAt: 2 }, String);
      running = undefined;
      runtime.continueRun("child", continuation);
      finish.resolve();
      await vi.waitFor(() => expect(ports.error).toHaveBeenCalled());
      await runtime.collaboration.stopAll("owner");
      expect(ports.publish).toHaveBeenCalledWith(
        "owner",
        "subagents",
        expect.objectContaining({
          task: expect.objectContaining({
            status: "error",
            error: expect.stringContaining("cannot start follow-up"),
          }),
        }),
      );
      expect(ports.storage.setRuntime).toHaveBeenCalledWith(
        "owner",
        "subagent_inbox",
        "inbox",
        [expect.objectContaining({ text: expect.stringContaining("cannot start follow-up") })],
        "queued",
      );
      expect(runtime.inbox.followUp("child")).toHaveLength(1);
    } finally {
      running = undefined;
      finish.resolve();
    }
  },
);

test("child settlement retains the host's durable-storage diagnostic after publication fails", async () => {
  const { runtime } = await fixture();
  vi.spyOn(runtime.collaboration, "taskForChild").mockReturnValue({
    agentId: "agent",
    childSessionId: "child",
    parentSessionId: "owner",
    parentToolCallId: "tool",
    agentType: "Explore",
    description: "Explore",
    color: "blue",
    background: true,
    status: "running",
    startedAt: 1,
    modelLabel: "model",
    totalToolUseCount: 0,
    totalTokens: 0,
  });
  const failure = new Error("publication failed");
  const update = vi
    .spyOn(runtime.collaboration, "update")
    .mockImplementationOnce(() => {
      throw failure;
    })
    .mockImplementation(() => {});
  const report = vi.fn(() => "storage: publication failed");
  runtime.settle(
    "child",
    { runId: "run", done: Promise.resolve() },
    { status: "completed", endedAt: 2, result: "Findings" },
    report,
  );
  expect(report).toHaveBeenCalledWith(failure, "subagent.persist");
  expect(update).toHaveBeenLastCalledWith(
    "agent",
    expect.objectContaining({ status: "error", error: "storage: publication failed" }),
  );
});

test("builtin implementation graph has no desktop, UI or cross-package relative imports", async () => {
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const files = (await readdir(source, { recursive: true })).filter((name) => name.endsWith(".ts"));
  for (const name of files) {
    const file = join(source, name);
    const content = await readFile(file, "utf8");
    for (const match of content.matchAll(/(?:from\s*|import\s*\()?["']([^"'\n]+)["']/g)) {
      const specifier = match[1];
      if (!specifier.endsWith(".ts") && !specifier.startsWith("zpi-") && specifier !== "electron") continue;
      expect(specifier, `${name}: ${specifier}`).not.toMatch(
        /^(?:@zpi-dev\/(?:desktop|ui)|electron)(?:\/|$)/,
      );
      if (specifier.startsWith("."))
        expect(relative(source, resolve(dirname(file), specifier)), `${name}: ${specifier}`).not.toMatch(
          /^\.\.(?:\/|$)/,
        );
    }
  }
});
