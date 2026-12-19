import { expect, test } from "vitest";
import { SessionHost } from "../src/main/session-host.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { cleanup, codec, fixture, run } from "./helpers/context-fixture.ts";
import { readHistory } from "./helpers/history-reader.ts";

test("system rules stay enabled with collaboration off and after restart", async () => {
  const f = await fixture();
  f.settings.setPluginEnabled("zpi.collaboration", false);
  const checkRules = () => {
    const prompt = ((f.server.requests.at(-1)?.messages ?? []) as { role: string; content: string }[])
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    for (const rule of [
      "Before the first tool call",
      "all answers, conclusions, and deliverables",
      "use clear, complete sentences",
      "answer simple questions directly in prose",
      "add comments only for constraints the code cannot express",
      "Independent tool calls",
      "return local file references as Markdown links",
      "Reuse file content already in context",
      "When you have enough information to act, act.",
      "Always honor explicit user instructions to ask for confirmation",
      "wait for that confirmation",
      "report findings without applying changes",
    ])
      expect(prompt).toContain(rule);
    expect(prompt.indexOf("Before the first tool call")).toBeLessThan(
      prompt.indexOf("Independent tool calls"),
    );
    expect(prompt).not.toContain("cannot answer questions mid-task");
    expect(prompt).not.toContain("not watching in real time");
  };
  await run(f, "first send");
  checkRules();
  await f.host.close();
  const host = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  await host.init();
  cleanup.push(() => host.close());
  for (const { id } of [f.session, await host.createSession(null)]) {
    await host.startRun({ sessionId: id, text: "show files" });
    await host.activeRuns.get(id)?.done;
    checkRules();
  }
});

test("system plugins have no persisted switches and cannot be disabled", async () => {
  const f = await fixture();
  for (const id of [
    "zpi.questions",
    "zpi.communication-style",
    "zpi.tool-batching",
    "zpi.file-links",
    "zpi.file-context-reuse",
    "zpi.proactive-execution",
    "zpi.session-title",
  ]) {
    expect(f.settings.get().plugins.enabled[id]).toBeUndefined();
    expect(() => f.settings.setPluginEnabled(id, false)).toThrow("无效插件");
  }
  expect(() => f.settings.setPluginEnabled("unknown", true)).toThrow("无效插件");
});

test.each(["missing-runtime", "unknown-runtime", "different-version"])(
  "unavailable %s plugin blocks restoration before any model request",
  async (mode) => {
    const f = await fixture();
    await run(f, "freeze runtime plugins");
    await f.host.close();
    const task = f.settings.state.getTask(f.session.id);
    if (!task) throw new Error("Missing task fixture");
    const config = task.frozenConfiguration as { plugins: import("@zpi-dev/coding-agent").PluginSnapshot[] };
    const runtime = config.plugins.find((plugin) => plugin.id === "zpi.questions");
    if (!runtime) throw new Error("Missing runtime plugin fixture");
    if (mode === "missing-runtime") delete runtime.runtime;
    if (mode === "unknown-runtime") runtime.runtime = "unknown.runtime";
    if (mode === "different-version") runtime.version = "next";
    f.settings.state.upsertTask({ ...task, frozenConfiguration: config });
    const restored = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
    cleanup.push(() => restored.close());
    await restored.init();
    await expect(restored.startRun({ sessionId: f.session.id, text: "continue" })).rejects.toThrow(
      "运行时不可用或版本不匹配",
    );
    expect(f.server.requests).toHaveLength(1);
  },
);

test("init is available in new and resumed sessions without plugin registration", async () => {
  const f = await fixture();
  await run(f, "freeze plugins");
  await f.host.close();
  const host = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  cleanup.push(() => host.close());
  await host.init();
  const next = await host.createSession(null);
  for (const { id } of [f.session, next]) {
    await host.startRun({ sessionId: id, text: "/init preserve" });
    await host.activeRuns.get(id)?.done;
    expect(JSON.stringify(f.server.requests.at(-1)?.messages)).toContain("Additional requirements: preserve");
    expect(
      host.sessions
        .get(id)
        ?.listCommands()
        .map(({ name }) => name),
    ).toEqual(["init", "compact"]);
  }
});

test("session locators resolve to the SQLite transcript and reject missing session IDs", async () => {
  const f = await fixture();
  await run(f, "find my history");
  const path = f.host.sessionPath(f.session.id);
  expect(path).toMatch(/^sqlite:file:.*\/cli\/db\/db\.sqlite#/);
  expect(readHistory(path)).toContain("find my history");
  expect(() => f.host.sessionPath("../other")).toThrow("会话不存在");
});

test("rejects an invalid communication switch in a saved conversation before sending a model request", async () => {
  const f = await fixture();
  await run(f, "first send");
  await f.host.close();
  const task = f.settings.state.getTask(f.session.id);
  if (!task) throw new Error("Missing task fixture");
  f.settings.state.upsertTask({
    ...task,
    frozenConfiguration: {
      ...(task.frozenConfiguration as Record<string, unknown>),
      communicationStyle: "on",
    },
  });
  const host = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace, undefined);
  cleanup.push(() => host.close());
  await host.init();
  await expect(host.startRun({ sessionId: f.session.id, text: "continue" })).rejects.toThrow(
    "session configuration: unsupported option communicationStyle",
  );
  expect(f.server.requests).toHaveLength(1);
});
