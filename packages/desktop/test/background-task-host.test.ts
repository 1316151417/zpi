import { TaskControls } from "@zpi-dev/builtin-plugins/tasks/controls";
import { SessionManager } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { chunk, deferred, done, send } from "../../../tests/fake-server.ts";
import { SessionHooks } from "../../coding-agent/src/plugins/session-hooks.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { cleanup, codec, fixture, run } from "./helpers/context-fixture.ts";

test("desktop Bash and shared controls work with subagents disabled; services outlive turns and persist terminal history", async () => {
  const f = await fixture((body, response) => {
    const messages = body.messages as { role: string; content: string }[];
    if (!messages.some((message) => message.role === "tool")) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "service",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({
                  command: "echo ready; sleep 30",
                  description: "Dev server",
                  run_in_background: true,
                }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "Server started" }));
      done(response);
    }
  });
  f.settings.setPluginEnabled("zpi.collaboration", false);
  await run(f, "Start a server");
  const task = f.host.getSessionSnapshot(f.session.id).view.backgroundTasks?.[0];
  if (!task) throw new Error("Missing background task");
  expect(task).toMatchObject({ status: "running", description: "Dev server" });
  const names = (f.server.requests[0].tools as { function: { name: string } }[]).map(
    (tool) => tool.function.name,
  );
  expect(names).toEqual([
    "read",
    "bash",
    "edit",
    "write",
    "AskUserQuestion",
    "show_widget",
    "TaskStop",
    "CronCreate",
    "CronList",
    "CronUpdate",
    "CronDelete",
  ]);
  const controls = new TaskControls([f.host.plugins.background.taskBackend()]).tools(f.session.id);
  const session = f.host.sessions.get(f.session.id);
  if (!session) throw new Error("Missing agent session");
  const context = {
    cwd: f.workspace,
    model: session.model,
    sessionManager: SessionManager.inMemory(),
    isIdle: () => true,
    getSystemPrompt: () => "",
  };
  const stopTool = controls.find((tool) => tool.name === "TaskStop");
  if (!stopTool) throw new Error("Missing task controls");
  await expect
    .poll(async () => (await f.host.plugins.background.read(f.session.id, task.taskId)).output)
    .toContain("ready");
  await stopTool.execute("stop", { task_id: task.taskId }, undefined, undefined, context);
  expect(f.host.getSessionSnapshot(f.session.id).view.backgroundTasks?.[0].status).toBe("cancelled");
  await f.host.close();
  const restored = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  await restored.init();
  cleanup.push(() => restored.close());
  expect(restored.getSessionSnapshot(f.session.id).view.backgroundTasks?.[0]).toMatchObject({
    taskId: task.taskId,
    status: "cancelled",
  });
  expect((await restored.plugins.background.read(f.session.id, task.taskId)).output).toContain("ready");
});

test("completion wakes an idle owner with a model-only task notification", async () => {
  const f = await fixture((body, response) => {
    const messages = body.messages as { role: string; content: string }[];
    const notification = messages.find((message) => message.content?.includes("<task-notification>"));
    const path = notification?.content.match(/Output file: ([^\n]+)/)?.[1];
    if (path && messages.filter((message) => message.role === "tool").length === 1) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "read-log",
              type: "function",
              function: { name: "read", arguments: JSON.stringify({ path }) },
            },
          ],
        }),
      );
      done(response, "tool_calls");
      return;
    }
    if (!messages.some((message) => message.role === "tool")) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "job",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({ command: "sleep 0.2; echo built", run_in_background: true }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      send(
        response,
        chunk({
          content: messages.some((message) => message.content?.includes("<task-notification>"))
            ? "Build finished"
            : "Working",
        }),
      );
      done(response);
    }
  });
  await run(f, "Build");
  await expect
    .poll(
      () =>
        f.host
          .getSessionSnapshot(f.session.id)
          .view.runs.filter((run) => run.subagentNotification && run.status === "completed").length,
    )
    .toBe(1);
  const snapshot = f.host.getSessionSnapshot(f.session.id).view;
  expect(snapshot.backgroundTasks?.[0].status).toBe("completed");
  expect(snapshot.runs.at(-1)).toMatchObject({ subagentNotification: { agentType: "bash" } });
  expect(JSON.stringify(f.server.requests)).not.toContain("TaskOutput");
  const messages = f.server.requests.at(-1)?.messages as { role: string; content: string }[];
  expect(messages.filter((message) => message.role === "tool").at(-1)?.content).toContain("built");
  expect(JSON.stringify(f.server.requests.at(-1))).toContain("task-notification");
});

function deliverBuildResult(host: SessionHost, parentSessionId: string) {
  return host.plugins.inbox.deliver(
    {
      parentSessionId,
      agentId: "exec_job",
      agentType: "bash",
      description: "Build",
      status: "completed",
      result: "PENDING_BUILD_RESULT",
    },
    undefined,
    true,
  );
}

test("a child blocked at the run checkpoint reports the failure and keeps its Bash result across restart", async () => {
  let resume: string | undefined;
  const f = await fixture((_, response, index) => {
    if (index === 0 || resume) {
      const name = resume ? "SendMessage" : "Agent";
      const args = resume
        ? { to: resume, summary: "Resume search", message: "Continue" }
        : { description: "Search", prompt: "Inspect files" };
      resume = undefined;
      const call = {
        index: 0,
        id: name,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      };
      send(response, chunk({ tool_calls: [call] }));
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "ok" }));
      done(response);
    }
  });
  f.settings.setPluginEnabled("zpi.collaboration", true);
  const deliveries: Promise<void>[] = [];
  const off = f.host.subscribe(({ sessionId, event }) => {
    if (sessionId !== f.session.id && event.type === "started")
      deliveries.push(deliverBuildResult(f.host, sessionId));
  });
  const save = f.settings.state.setRuntime.bind(f.settings.state);
  const checkpoint = vi
    .spyOn(f.settings.state, "setRuntime")
    .mockImplementation((id, kind, key, data, status) => {
      if (id !== f.session.id && kind === "run" && status === "completed")
        throw new Error("child checkpoint failed");
      save(id, kind, key, data, status);
    });
  try {
    await run(f, "Delegate search");
    await Promise.all(deliveries);
  } finally {
    checkpoint.mockRestore();
    off();
  }
  const [child] = f.host.plugins.collaboration.list(f.session.id);
  const terminal = { status: "error", error: "storage: child checkpoint failed" };
  expect(child).toMatchObject(terminal);
  expect(f.server.requests).toHaveLength(3);
  expect(JSON.stringify(f.server.requests[2].messages)).toContain(terminal.error);
  const pending = f.host.plugins.inbox.followUp(child.childSessionId);
  expect(pending).toMatchObject([{ text: expect.stringContaining("PENDING_BUILD_RESULT") }]);
  await f.host.close();
  const restored = new SessionHost(f.dir, new SettingsStore(f.dir, codec), f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  expect(restored.activeRuns.size).toBe(0);
  expect(restored.plugins.collaboration.list(f.session.id)).toMatchObject([terminal]);
  expect(restored.plugins.inbox.followUp(child.childSessionId)).toEqual(pending);
  resume = child.agentId;
  const resumed = deferred<string>();
  const unsubscribe = restored.subscribe(({ event }) => {
    if (
      event.type === "subagent_changed" &&
      event.task.agentId === child.agentId &&
      event.task.status !== "running"
    )
      resumed.resolve(event.task.status);
  });
  try {
    await run({ ...f, host: restored }, "Resume search");
    expect(await resumed.promise).toBe("completed");
  } finally {
    unsubscribe();
  }
  expect(restored.plugins.inbox.followUp(child.childSessionId)).toEqual([]);
  expect(
    restored.sessions
      .get(child.childSessionId)
      ?.messages.filter((message) => message.role === "user" && message.inputId === pending[0].deliveryId),
  ).toHaveLength(1);
});

test.each(["idle", "active"])(
  "a failed %s Bash notification wake survives restart and is accepted once",
  async (state) => {
    const f = await fixture();
    const id = f.session.id;
    const start = f.host.startRun.bind(f.host);
    const attempts: string[] = [];
    const intercepted = vi.spyOn(f.host, "startRun").mockImplementation(async (input, ...args) => {
      if (!input.subagentNotification) return start(input, ...args);
      attempts.push(input.deliveryId ?? "");
      throw new Error("model temporarily unavailable");
    });
    const deliver = () => deliverBuildResult(f.host, id);
    const deliveries: Promise<void>[] = [];
    const off = f.host.subscribe(({ event }) => {
      if (state === "active" && event.type === "started") deliveries.push(deliver());
    });
    try {
      await run(f, "Build");
      if (state === "idle") deliveries.push(deliver());
      await Promise.allSettled(deliveries);
      await expect.poll(() => attempts).toHaveLength(1);
      expect(attempts[0]).toBeTruthy();
    } finally {
      off();
      intercepted.mockRestore();
    }
    const pending = f.settings.state.getRuntime(id, "subagent_inbox")[0]?.data;
    expect(pending).toMatchObject([
      { deliveryId: attempts[0], text: expect.stringContaining("PENDING_BUILD_RESULT") },
    ]);
    await f.host.close();
    const settings = new SettingsStore(f.dir, codec);
    const restored = new SessionHost(f.dir, settings, f.resources, f.workspace);
    cleanup.push(() => restored.close());
    await restored.init();
    expect(restored.activeRuns.size).toBe(0);
    await restored.startRun({ sessionId: id, text: "Continue" });
    await restored.activeRuns.get(id)?.done;
    await expect.poll(() => settings.state.getRuntime(id, "subagent_inbox")[0]?.data).toEqual([]);
    await restored.activeRuns.get(id)?.done;
    expect(
      restored.sessions
        .get(id)
        ?.messages.filter((message) => message.role === "user" && message.inputId === attempts[0]),
    ).toHaveLength(1);
    expect(JSON.stringify(f.server.requests.at(-1))).toContain("PENDING_BUILD_RESULT");
    expect(
      restored.getSessionSnapshot(id).view.runs.filter((item) => item.subagentNotification),
    ).toHaveLength(1);
  },
);

test.each(["idle", "tool", "restart"])(
  "a stopped notification wake remains deliverable once via %s",
  async (mode) => {
    const f = await fixture((_, response, index) => {
      if (mode === "tool" && index === 1) {
        send(
          response,
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "read",
                type: "function",
                function: { name: "read", arguments: '{"path":"missing"}' },
              },
            ],
          }),
        );
        done(response, "tool_calls");
      } else {
        send(response, chunk({ content: "ok" }));
        done(response);
      }
    });
    const id = f.session.id;
    await run(f, "Build");
    const preparing = deferred();
    const release = deferred();
    const hook = vi.spyOn(SessionHooks.prototype, "preparePrompt").mockImplementationOnce(async () => {
      preparing.resolve();
      await release.promise;
      return [];
    });
    let host = f.host,
      settings = f.settings;
    let deliveryId: string;
    const row = () =>
      settings.state.db
        .prepare(
          "SELECT status,status_reason,promoted_message_id FROM agent_db.session_input WHERE session_id=? AND id=?",
        )
        .get(id, deliveryId);
    try {
      await deliverBuildResult(host, id);
      await preparing.promise;
      const notification = host.plugins.inbox.followUp(id)[0];
      const wake = host.activeRuns.get(id);
      if (!wake || !notification?.deliveryId) throw new Error("Missing notification wake");
      deliveryId = notification.deliveryId;
      expect(row()?.status).toBe("admitted");
      const stopped = host.abortRun({ sessionId: id, runId: wake.runId });
      release.resolve();
      await stopped;
    } finally {
      release.resolve();
      hook.mockRestore();
    }
    expect(row()).toMatchObject({
      status: "cancelled",
      status_reason: "turn_cancelled",
      promoted_message_id: null,
    });
    expect(f.server.requests).toHaveLength(1);
    expect(host.plugins.inbox.followUp(id)).toMatchObject([{ deliveryId }]);
    if (mode === "restart") {
      await host.close();
      settings = new SettingsStore(f.dir, codec);
      host = new SessionHost(f.dir, settings, f.resources, f.workspace);
      cleanup.push(() => host.close());
      await host.init();
    }
    await run({ ...f, host, settings }, "Continue");
    await expect.poll(() => row()?.status).toBe("promoted");
    await host.activeRuns.get(id)?.done;
    expect(row()?.status_reason).toBeNull();
    expect(settings.state.getRuntime(id, "subagent_inbox")[0]?.data).toEqual([]);
    expect(f.server.requests).toHaveLength(3);
    expect(JSON.stringify(f.server.requests[2].messages)).toContain("PENDING_BUILD_RESULT");
    await run({ ...f, host, settings }, "Another turn");
    expect(f.server.requests).toHaveLength(4);
    expect(
      host.sessions.get(id)?.messages.filter((m) => m.role === "user" && m.inputId === deliveryId),
    ).toHaveLength(1);
    await host.close();
  },
);

test("only unpublished wake attempts retained by this inbox can be readmitted", async () => {
  const f = await fixture();
  const id = f.session.id;
  await run(f, "Published");
  const session = f.host.sessions.get(id);
  const published = session?.messages.find((message) => message.role === "user");
  if (!session?.sessionFile || !published?.inputId) throw new Error("Missing original input");
  const manager = SessionManager.open(session.sessionFile);
  for (const [inputId, reason] of [
    ["user", "turn_cancelled"],
    ["guide", "turn_cancelled"],
    ["foreign", "turn_cancelled"],
    ["removed", "transcript_replaced"],
    ["interrupted", "session_resumed"],
    ["failed-preparation", "turn_ended"],
  ]) {
    manager.admitInput(
      { role: "user", inputId, content: "input", timestamp: 1 },
      inputId === "guide" ? "guide" : "startNow",
    );
    manager.settleInputs([inputId], reason === "turn_cancelled" ? "cancelled" : "discarded", reason);
  }
  const state = f.settings.state;
  const pending = [published.inputId, "guide", "foreign", "removed", "interrupted", "failed-preparation"];
  state.setRuntime(
    id,
    "subagent_inbox",
    "inbox",
    pending.map((deliveryId) => ({
      deliveryId,
      sessionId: deliveryId === "foreign" ? "other" : id,
      subagentNotification: { agentId: "exec_job", agentType: "bash", description: "Build" },
      backgroundNotification: true,
    })),
    "queued",
  );
  state.readmitPendingNotifications(id);
  const rows = state.db.prepare("SELECT id,status FROM agent_db.session_input WHERE session_id=?").all(id);
  expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
    [published.inputId]: "promoted",
    user: "cancelled",
    guide: "cancelled",
    foreign: "cancelled",
    removed: "discarded",
    interrupted: "admitted",
    "failed-preparation": "admitted",
  });
});

test("archive stops a live service before hiding its session", async () => {
  const f = await fixture((body, response) => {
    const messages = body.messages as { role: string }[];
    if (!messages.some((message) => message.role === "tool")) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "job",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({ command: "sleep 30", run_in_background: true }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "Started" }));
      done(response);
    }
  });
  await run(f, "Start");
  await f.host.archiveSession(f.session.id);
  expect(f.host.plugins.background.list(f.session.id)[0].status).toBe("cancelled");
});

test("child services appear in the parent panel and archive cleans them even after the agent finishes", async () => {
  const f = await fixture((body, response) => {
    const names = (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
    const child = !names.includes("Agent");
    const messages = body.messages as { role: string }[];
    if (!messages.some((message) => message.role === "tool")) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: child ? "service" : "agent",
              type: "function",
              function: {
                name: child ? "bash" : "Agent",
                arguments: JSON.stringify(
                  child
                    ? { command: "echo child-ready; sleep 30", run_in_background: true }
                    : { description: "Launch service", prompt: "Start child service" },
                ),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "Started" }));
      done(response);
    }
  });
  f.settings.setPluginEnabled("zpi.collaboration", true);
  await run(f, "Delegate server startup");
  const view = f.host.getSessionSnapshot(f.session.id).view;
  expect(view.subagents?.[0].status).toBe("completed");
  const task = view.backgroundTasks?.[0];
  if (!task) throw new Error("Missing child service");
  expect(task.sessionId).toBe(view.subagents?.[0].childSessionId);
  expect(task.status).toBe("running");
  await expect(f.host.plugins.background.read(f.session.id, task.taskId)).rejects.toThrow("不存在");
  await expect
    .poll(async () => (await f.host.plugins.background.read(task.sessionId, task.taskId)).output)
    .toContain("child-ready");
  await f.host.archiveSession(f.session.id);
  expect(f.host.plugins.background.list(task.sessionId)[0].status).toBe("cancelled");
});
