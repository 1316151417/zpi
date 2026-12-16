import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSessionMentionMarkdown } from "@zpi-dev/coding-agent";
import { expect, it, vi } from "vitest";
import { chunk, deferred, done, send } from "../../../tests/fake-server.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { cleanup, fixture, run } from "./helpers/context-fixture.ts";

async function enableAssistant(host: SessionHost) {
  const session = await host.assistant.prepare();
  await host.setSessionSelection(session.id, { provider: "p", modelId: "vision", reasoning: "none" });
  host.assistant.setEnabled(true);
  return host.assistant.open();
}

function tools(host: SessionHost, owner: string) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const tool = host.sessions.get(owner)?.state.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Missing tool: ${name}`);
    const result = await tool.execute(name, args);
    const text = result.content[0];
    if (text?.type !== "text") throw new Error("Missing text");
    return JSON.parse(text.text);
  };
}

it("keeps a single persistent assistant, with its own model, context and tools", async () => {
  const f = await fixture();
  const { host, settings } = f;
  await run(f, "private user session");
  const [a, b] = await Promise.all([host.assistant.prepare(), host.assistant.prepare()]);
  expect(a.id).toBe(b.id);
  expect(a.cwd).toBe(join(f.workspace, "assistant"));
  const selection = { provider: "p", modelId: "plain", reasoning: "none" };
  expect(() => host.assistant.setEnabled(true)).toThrow("可用");
  await host.setSessionSelection(a.id, selection);
  host.assistant.setEnabled(true);
  await run({ ...f, session: a }, `直接回答${buildSessionMentionMarkdown(f.session.id, "普通任务")}`);
  const request = f.server.requests.at(-1);
  expect(request?.model).toBe("plain");
  expect(JSON.stringify(request?.messages)).toContain("personal assistant");
  expect(JSON.stringify(request?.messages)).not.toMatch(/session-context|private user session/);
  const names = host.sessions
    .get(a.id)
    ?.state.tools.map((t) => t.name)
    .sort();
  expect(names).toEqual(
    [
      "ListProjects",
      "AddProject",
      "TaskCreate",
      "TaskList",
      "TaskStatus",
      "TaskSend",
      "TaskClose",
      "TaskHistory",
      "CronCreate",
      "CronList",
      "CronDelete",
      "CronUpdate",
      "CronResume",
      "CronPause",
    ].sort(),
  );
  expect(settings.get().lastSelection?.modelId).toBe("vision");
  expect(host.listRecentSessions().map((r) => r.id)).toEqual([f.session.id]);
  expect(host.listSessionMentions(a.id)).toEqual([]);
  expect(host.listSessionMentions(f.session.id)).toEqual([]);
  expect(host.assistant.snapshot()).toMatchObject({
    selection,
    selectionValid: true,
    root: { id: a.id, title: "助理" },
  });
  await host.close();
  const restored = new SessionHost(f.dir, settings, f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  expect(restored.assistant.open()).toMatchObject({ id: a.id });
  expect((await restored.openSessionSnapshot(a.id)).view.runs[0].userMessage).toContain("直接回答");
  await run({ ...f, session: a, host: restored }, "第二轮");
  expect(
    restored.sessions
      .get(a.id)
      ?.state.tools.map((t) => t.name)
      .sort(),
  ).toEqual(names);
  expect(f.server.requests.at(-1)?.model).toBe("plain");
});

it("isolates project and standalone tasks, returns results, resumes history and permanently retires work", async () => {
  const f = await fixture();
  const { host } = f;
  await run(f, "私有");
  const session = await enableAssistant(host);
  await run({ ...f, session }, "hello");
  const call = tools(host, session.id);
  const path = join(f.workspace, "ZCode");
  expect(await call("ListProjects")).toEqual([]);
  await expect(call("AddProject", { path: "ZCode" })).rejects.toThrow("绝对路径");
  await expect(call("AddProject", { path })).rejects.toThrow();
  await mkdir(path);
  const file = join(path, "README.md");
  await writeFile(file, "original");
  await expect(call("AddProject", { path: file })).rejects.toThrow("目录");
  const p = await call("AddProject", { path });
  expect(p).toMatchObject({ name: "ZCode", path });
  expect(await call("AddProject", { path })).toEqual(p);
  expect(await readFile(file, "utf8")).toBe("original");
  expect(host.assistant.snapshot().tasks).toHaveLength(0);
  expect(await call("ListProjects")).toMatchObject([{ id: p.id }]);
  for (const name of ["TaskHistory", "TaskStatus", "TaskSend", "TaskClose"])
    await expect(call(name, { id: f.session.id, message: "hidden" })).rejects.toThrow("不存在");
  await expect(call("TaskCreate", { title: "unknown", message: "task", projectId: "no" })).rejects.toThrow(
    "项目不存在",
  );
  for (const projectId of [p.id, null]) {
    const { id } = await call("TaskCreate", { title: "分析日志", message: "排查具体原因", projectId });
    await host.activeRuns.get(id)?.done;
    await expect
      .poll(() => host.getSessionSnapshot(session.id).view.runs.at(-1)?.subagentNotification?.agentId)
      .toBe(id);
    await host.activeRuns.get(session.id)?.done;
    expect((await call("TaskList")).tasks).toMatchObject([{ id, projectId }]);
    expect(host.listSessions(p.id)).toEqual([]);
    expect(() => host.activateSession(id)).toThrow("通过助理");
    expect(() => host.submitInput({ sessionId: id, text: "直接续聊" })).toThrow("通过助理");
    await expect(host.deleteSession(id)).rejects.toThrow("不支持删除");
    expect(await host.searchTasks("分析日志")).toEqual([]);
    expect(f.settings.state.taskIndex.search("分析日志", null)).toEqual([]);
    expect(f.settings.state.taskIndex.search("", null).map((r) => r.id)).toEqual([f.session.id]);
    expect(host.listRecentSessions().map((r) => r.id)).toEqual([f.session.id]);
    expect((await call("TaskHistory", { id })).transcript).toContain("排查具体原因");
    expect(host.sessions.get(id)?.state.tools.some((t) => t.name === "bash")).toBe(true);
    expect(host.sessions.get(id)?.state.tools.some((t) => t.name.startsWith("Cron"))).toBe(false);
    await call("TaskSend", { id, message: "继续分析" });
    await host.activeRuns.get(id)?.done;
    expect(host.getSessionSnapshot(id).view.runs).toHaveLength(2);
    await expect
      .poll(() =>
        host.getSessionSnapshot(session.id).view.runs.filter((r) => r.subagentNotification?.agentId === id),
      )
      .toHaveLength(2);
    await host.activeRuns.get(session.id)?.done;
    await call("TaskClose", { id });
    expect((await call("TaskList")).tasks).toEqual([]);
    await expect(call("TaskSend", { id, message: "越权" })).rejects.toThrow("已结束");
    expect(host.getSessionSnapshot(id).session.assistant).toMatchObject({ closedAt: expect.any(Number) });
    await expect(host.archiveSession(id)).rejects.toThrow("归档");
  }
  expect(host.assistant.snapshot().tasks).toHaveLength(2);
  await host.close();
  const restored = new SessionHost(f.dir, f.settings, f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  expect(restored.listRecentSessions()).toHaveLength(1);
  expect(restored.assistant.snapshot().tasks).toHaveLength(2);
  await run({ ...f, session, host: restored }, "列出任务");
  expect((await tools(restored, session.id)("TaskList")).tasks).toEqual([]);
});

it("accepts a real model tool call without waiting on the worker, then wakes the assistant", async () => {
  const wait = deferred();
  const report = deferred();
  const f = await fixture(async (body, response, index) => {
    if (index === 0) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "spawn",
              type: "function",
              function: {
                name: "TaskCreate",
                arguments: JSON.stringify({ title: "异步任务", message: "等待信号" }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
      return;
    }
    const messages = body.messages as { role: string; content: string }[];
    const worker = messages.at(-1)?.content === "等待信号";
    if (worker) await wait.promise;
    if (index > 2) await report.promise;
    send(response, chunk({ content: worker ? "返回标志" : index > 2 ? "工作已完成" : "正在执行" }));
    done(response);
  });
  const { host } = f;
  const session = await enableAssistant(host);
  try {
    await run({ ...f, session }, "委托任务");
    const [task] = host.assistant.snapshot().tasks;
    expect(task?.running).toBe(true);
    const block = host
      .getSessionSnapshot(session.id)
      .view.runs[0].orderedBlocks.find((b) => b.type === "tool");
    expect(block).toMatchObject({ status: "completed", output: expect.stringContaining(task.id) });
    await expect(tools(host, session.id)("TaskClose", { id: task.id })).rejects.toThrow("仍在执行");
  } finally {
    wait.resolve();
  }
  await expect.poll(() => JSON.stringify(f.server.requests.at(-1)?.messages)).toContain("返回标志");
  try {
    await expect(
      tools(host, session.id)("TaskCreate", { title: "不应派发", message: "循环" }),
    ).rejects.toThrow("自动汇报");
    await expect(tools(host, session.id)("AddProject", { path: f.workspace })).rejects.toThrow("自动汇报");
    expect(host.assistant.snapshot().tasks).toHaveLength(1);
    const queued = await host.submitInput(
      { sessionId: session.id, text: "用户要求的下一步" },
      undefined,
      false,
      "guide",
    );
    expect(queued).toHaveProperty("queueItemId");
    expect(host.inputQueue.get(session.id).items[0].state).toBe("queued");
  } finally {
    report.resolve();
  }
  await host.activeRuns.get(session.id)?.done;
  await expect
    .poll(() => host.getSessionSnapshot(session.id).view.runs.at(-1)?.userMessage)
    .toBe("用户要求的下一步");
  await host.activeRuns.get(session.id)?.done;
  expect(host.getSessionSnapshot(session.id).view.runs.at(-2)?.subagentNotification?.description).toBe(
    "异步任务",
  );
});

it("scopes automation tools, history and scheduled sessions separately from the same user project", async () => {
  const f = await fixture();
  const { host } = f;
  const p = await host.addProject(f.workspace);
  const session = await enableAssistant(host);
  await run({ ...f, session }, "定时");
  const call = tools(host, session.id);
  const user = host.automations.save({
    projectId: p.id,
    title: "用户计划",
    prompt: "隐私",
    modelSelection: { provider: "p", modelId: "vision", reasoning: "none" },
    cronExpr: "0 10 * * *",
  });
  expect((await call("CronList")).automations).toEqual([]);
  await expect(call("CronDelete", { id: user.automationId })).rejects.toThrow("未找到");
  const { id, automation } = await call("CronCreate", {
    title: "每日日志",
    prompt: "分析日志",
    projectId: p.id,
    cron: "0 9 * * *",
  });
  expect(automation.targetTaskId).toBeUndefined();
  expect(automation.workspacePath).toBe(f.workspace);
  const schedules = host.assistant.automations;
  expect(host.automations.get(id)).toBeUndefined();
  await call("CronPause", { id });
  expect(schedules.get(id)?.enabled).toBe(false);
  await call("CronResume", { id });
  await call("CronUpdate", { id, title: "更新日志", cron: "0 8 * * *" });
  expect(schedules.get(id)?.cronExpr).toBe("0 8 * * *");
  schedules.request({ action: "run", id });
  const history = () => schedules.request({ action: "list", history: id }).runs;
  await expect.poll(() => history()[0]?.outcome).toBe("succeeded");
  expect(host.assistant.snapshot().tasks).toEqual([]);
  expect((await call("TaskList", { automationId: id })).tasks).toMatchObject([
    { id: history()[0].sessionId },
  ]);
  expect(host.getSessionSnapshot(history()[0].sessionId as string).session).toMatchObject({
    id: history()[0].sessionId,
    assistant: { kind: "task", ownerId: session.id, automationId: id },
  });
  expect(host.listSessions(p.id)).toEqual([]);
  await host.activeRuns.get(session.id)?.done;
  await call("CronDelete", { id });
  expect(host.automations.list()).toEqual([user]);
});

it("defers reports that arrive during tools and rejects a real attempt to start more work from a report", async () => {
  const releaseWorker = deferred();
  const releaseTurn = deferred();
  const f = await fixture(async (body, res) => {
    const messages = body.messages as { role: string; content: string }[];
    const last = messages.at(-1);
    const tool = (name: string, args: unknown) => {
      send(
        res,
        chunk({
          tool_calls: [
            { index: 0, id: name, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        }),
      );
      done(res, "tool_calls");
    };
    if (last?.content === "列出任务") {
      await releaseTurn.promise;
      return tool("TaskList", {});
    }
    if (last?.content === "执行工单") await releaseWorker.promise;
    if (last?.role === "user" && last.content.includes("<task-notification>")) {
      return tool("TaskCreate", { title: "错误的重复调用", message: "不应派发" });
    }
    send(res, chunk({ content: last?.content === "执行工单" ? "工单已完成" : "收到" }));
    done(res);
  });
  const { host } = f;
  const session = await enableAssistant(host);
  await run({ ...f, session }, "你好");
  const call = tools(host, session.id);
  const { id } = await call("TaskCreate", { title: "独立任务", message: "执行工单" });
  try {
    await host.startRun({ sessionId: session.id, text: "列出任务" });
    await expect.poll(() => f.server.requests.length).toBe(3);
    releaseWorker.resolve();
    await host.activeRuns.get(id)?.done;
    expect(host.plugins.inbox.followUp(session.id)).toHaveLength(1);
  } finally {
    releaseWorker.resolve();
    releaseTurn.resolve();
  }
  await expect
    .poll(() => JSON.stringify(f.server.requests.at(-1)?.messages))
    .toContain("自动汇报期间只能查询");
  await host.activeRuns.get(session.id)?.done;
  const turns = host.getSessionSnapshot(session.id).view.runs;
  expect(turns.map((turn) => turn.subagentNotification?.agentId)).toEqual([undefined, undefined, id]);
  expect(JSON.stringify(f.server.requests[3]?.messages)).not.toContain("<task-notification>");
  expect(host.assistant.snapshot().tasks).toHaveLength(1);
});

it("queues follow-ups, refuses to close busy work and stops dispatching into removed projects", async () => {
  const wait = deferred();
  const f = await fixture(async (body, res) => {
    const messages = body.messages as { content: string }[];
    if (messages.at(-1)?.content === "第一步") await wait.promise;
    send(res, chunk({ content: "完成" }));
    done(res);
  });
  const { host } = f;
  const p = await host.addProject(f.workspace);
  const session = await enableAssistant(host);
  await run({ ...f, session }, "创建任务");
  const call = tools(host, session.id);
  const { id } = await call("TaskCreate", { title: "分步执行", message: "第一步", projectId: p.id });
  try {
    expect(await call("TaskSend", { id, message: "第二步" })).toMatchObject({ id, queued: true });
    expect(host.inputQueue.get(id).items[0].text).toBe("第二步");
    await expect(call("TaskClose", { id })).rejects.toThrow("仍在执行");
  } finally {
    wait.resolve();
  }
  await expect.poll(() => host.getSessionSnapshot(id).view.runs.at(-1)?.userMessage).toBe("第二步");
  await host.activeRuns.get(id)?.done;
  await expect
    .poll(() =>
      host.getSessionSnapshot(session.id).view.runs.filter((r) => r.subagentNotification?.agentId === id),
    )
    .toHaveLength(2);
  await host.activeRuns.get(session.id)?.done;
  expect(host.inputQueue.get(id).items).toEqual([]);
  const schedule = await call("CronCreate", {
    title: "检查项目",
    prompt: "检查",
    cron: "0 9 * * *",
    projectId: p.id,
  });
  host.removeProject(p.id);
  expect(await call("ListProjects")).toEqual([]);
  await expect(call("TaskSend", { id, message: "不执行" })).rejects.toThrow("已移除");
  host.assistant.automations.request({ action: "run", id: schedule.id });
  await expect
    .poll(() => host.assistant.automations.request({ action: "list", history: schedule.id }).runs[0]?.error)
    .toContain("已移除");
  expect(host.getSessionSnapshot(id).view.runs).toHaveLength(2);
  await call("TaskClose", { id });
  for (const name of ["TaskStatus", "TaskHistory", "TaskSend", "TaskClose"]) {
    await expect(call(name, { id, message: "关闭后不可用" })).rejects.toThrow("已结束");
  }
});

it("recovers a one-time independent schedule on restart and fires exactly once with the assistant model", async () => {
  const f = await fixture();
  const { host } = f;
  const session = await enableAssistant(host);
  await host.setSessionSelection(session.id, { provider: "p", modelId: "plain", reasoning: "none" });
  await run({ ...f, session }, "稍后提醒我");
  const { id, automation } = await tools(host, session.id)("CronCreate", {
    title: "喝水提醒",
    prompt: "提醒我喝水",
    delayMinutes: 5,
  });
  expect(automation.projectId).toBeNull();
  expect(automation.modelSelection.modelId).toBe("plain");
  await host.close();
  const restored = new SessionHost(f.dir, f.settings, f.resources, f.workspace);
  cleanup.push(() => restored.close());
  await restored.init();
  const notify = vi.fn(() => true);
  restored.setNotificationSink(notify);
  const schedules = restored.assistant.automations;
  expect(schedules.list()).toHaveLength(1);
  const time = vi.spyOn(Date, "now").mockReturnValue(automation.nextRunAt + 1000);
  try {
    schedules.start();
    schedules.tick();
    const history = () => schedules.request({ action: "list", history: id }).runs;
    await expect.poll(() => history()[0]?.outcome).toBe("succeeded");
    await expect
      .poll(() => restored.getSessionSnapshot(session.id).view.runs.at(-1)?.subagentNotification?.description)
      .toBe("喝水提醒");
    await restored.activeRuns.get(session.id)?.done;
    schedules.tick();
    expect(history()).toHaveLength(1);
    expect(history()[0].trigger).toBe("schedule");
    expect(schedules.get(id)).toMatchObject({ enabled: false, lifecycleStatus: "completed" });
    const worker = history()[0].sessionId as string;
    const snapshot = restored.getSessionSnapshot(worker);
    expect(snapshot.session.cwd).toBe(join(f.workspace, `automation-${id}`));
    expect(snapshot.view.controls?.selection?.modelId).toBe("plain");
    expect(snapshot.view.runs[0].userMessage).toBe("提醒我喝水");
    expect(restored.listRecentSessions().some((r) => r.id === worker)).toBe(false);
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      sessionId: session.id,
      title: "助理",
      body: "喝水提醒",
    });
    expect((await tools(restored, session.id)("TaskHistory", { id: worker })).transcript).toContain(
      "提醒我喝水",
    );
  } finally {
    time.mockRestore();
  }
});

it("continues with the selected assistant model if a worker's old model is removed, and respects muted notifications", async () => {
  const f = await fixture();
  const { host, settings, server } = f;
  settings.updatePreferences({ notificationEnabled: false });
  const notify = vi.fn(() => true);
  host.setNotificationSink(notify);
  const session = await enableAssistant(host);
  await run({ ...f, session }, "你好");
  const call = tools(host, session.id);
  const { id } = await call("TaskCreate", { title: "保存上下文", message: "初始请求" });
  await host.activeRuns.get(id)?.done;
  await expect
    .poll(() => host.getSessionSnapshot(session.id).view.runs.at(-1)?.subagentNotification?.agentId)
    .toBe(id);
  await host.activeRuns.get(session.id)?.done;
  const { id: schedule } = await call("CronCreate", { title: "明天", prompt: "工作", cron: "0 9 * * *" });
  expect((await call("CronList")).localTime).toContain("GMT");
  settings.saveProvider({
    id: "p",
    name: "Provider",
    baseUrl: server.url,
    apiKey: "",
    models: [{ id: "plain", input: ["text"] }],
  });
  expect(host.assistant.snapshot().selectionValid).toBe(false);
  await expect(call("TaskSend", { id, message: "不允许使用失效模型" })).rejects.toThrow("重新选择助理模型");
  await host.setSessionSelection(session.id, { provider: "p", modelId: "plain", reasoning: "none" });
  expect((await call("CronUpdate", { id: schedule, title: "明天" })).automation.modelSelection.modelId).toBe(
    "plain",
  );
  await call("TaskSend", { id, message: "继续" });
  await host.activeRuns.get(id)?.done;
  expect(host.getSessionSnapshot(id).view.controls?.selection?.modelId).toBe("plain");
  expect(host.getSessionSnapshot(id).view.runs.map((r) => r.userMessage)).toEqual(["初始请求", "继续"]);
  await expect.poll(() => host.getSessionSnapshot(session.id).view.runs.length).toBe(3);
  await host.activeRuns.get(session.id)?.done;
  expect(notify).not.toHaveBeenCalled();
});

it("disabling the assistant blocks new work, skips missed fires and preserves the original conversation", async () => {
  const f = await fixture();
  const { host, settings, server } = f;
  const { assistant } = host;
  expect(assistant.snapshot()).toMatchObject({ enabled: false, selection: null, selectionValid: false });
  expect(() => assistant.open()).toThrow("未开启");
  const session = await enableAssistant(host);
  await run({ ...f, session }, "保留这次对话");
  const { id, automation } = await tools(host, session.id)("CronCreate", {
    title: "提醒",
    prompt: "检查",
    delayMinutes: 2,
  });
  assistant.setEnabled(false);
  expect(() => host.submitInput({ sessionId: session.id, text: "关闭后" })).toThrow("未开启");
  expect(() => assistant.automations.request({ action: "run", id })).toThrow("未开启");
  const time = vi.spyOn(Date, "now").mockReturnValue(automation.nextRunAt + 1000);
  try {
    const history = () => assistant.automations.request({ action: "list", history: id }).runs;
    assistant.automations.tick();
    expect(history()).toHaveLength(0);
    assistant.setEnabled(true);
    assistant.automations.tick();
    expect(history()).toMatchObject([{ dispatchStatus: "skipped", error: "assistant_disabled" }]);
    expect(assistant.open().id).toBe(session.id);
    expect(host.getSessionSnapshot(session.id).view.runs[0].userMessage).toBe("保留这次对话");
    expect(server.requests).toHaveLength(1);
  } finally {
    time.mockRestore();
  }
  settings.saveProvider({
    id: "p",
    name: "Provider",
    baseUrl: server.url,
    apiKey: "",
    models: [{ id: "plain", input: ["text"] }],
  });
  assistant.reconcileModel();
  expect(assistant.snapshot()).toMatchObject({ enabled: false, selectionValid: false });
  expect(() => assistant.setEnabled(true)).toThrow("可用");
  await host.setSessionSelection(session.id, { provider: "p", modelId: "plain", reasoning: "none" });
  expect(assistant.snapshot()).toMatchObject({ enabled: false, selectionValid: true });
});
