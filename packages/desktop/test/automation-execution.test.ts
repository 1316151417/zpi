import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { automationLimit, limitMessage } from "../src/shared/automations.ts";
import { fixture, run } from "./helpers/context-fixture.ts";

test.each(["yolo", "plan"] as const)(
  "an automated %s turn follows its access mode and cannot spawn another schedule",
  async (mode) => {
    const f = await fixture((body, response) => {
      const messages = body.messages as { role: string; tool_call_id?: string }[];
      const results = messages.filter((m) => m.role === "tool");
      if (!results.length) {
        send(
          response,
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "recurse",
                type: "function",
                function: {
                  name: "CronCreate",
                  arguments: JSON.stringify({ title: "duplicate", prompt: "重复", delayMinutes: 1 }),
                },
              },
            ],
          }),
        );
        done(response, "tool_calls");
      } else if (results.length === 1) {
        send(
          response,
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "writeReport",
                type: "function",
                function: { name: "write", arguments: JSON.stringify({ path: "report.txt", content: "ok" }) },
              },
            ],
          }),
        );
        done(response, "tool_calls");
      } else {
        send(response, chunk({ content: "完成" }));
        done(response);
      }
    });
    const project = await f.host.addProject(f.workspace);
    const task = f.host.automations.save({
      projectId: project.id,
      title: "测试",
      prompt: "汇总",
      cronExpr: "0 9 * * *",
      mode,
      modelSelection: { provider: "p", modelId: "plain", reasoning: "none" },
    });
    const id = task.automationId;
    const history = () => f.host.automations.request({ action: "list", history: id }).runs;
    f.host.automations.request({ action: "run", id });
    await expect.poll(() => history()[0]?.outcome).toBe("succeeded");
    expect(f.host.automations.list()).toHaveLength(1);
    expect(JSON.stringify(f.server.requests[1].messages)).toContain("Unknown tool: CronCreate");
    const tools = JSON.stringify(f.server.requests[0].tools);
    expect(tools).toContain("CronPauseSelf");
    expect(tools).toContain("CronList");
    expect(tools).not.toMatch(/Cron(Create|Update|Delete)/);
    expect(f.server.titleRequests).toHaveLength(0);
    expect(f.server.requests[0].model).toBe("plain");
    expect(f.settings.get().lastSelection?.modelId).toBe("vision");
    const file = readFile(join(f.workspace, "report.txt"), "utf-8");
    if (mode === "plan") await expect(file).rejects.toMatchObject({ code: "ENOENT" });
    else await expect(file).resolves.toBe("ok");
  },
);

test("CronPauseSelf only affects the triggering task and a normal follow-up recovers the editing tools", async () => {
  const f = await fixture((body, response) => {
    const messages = body.messages as { role: string }[];
    if (messages.some((m) => m.role === "tool")) {
      send(response, chunk({ content: "已完成" }));
      done(response);
    } else {
      send(
        response,
        chunk({
          tool_calls: [
            { index: 0, id: "pause", type: "function", function: { name: "CronPauseSelf", arguments: "{}" } },
          ],
        }),
      );
      done(response, "tool_calls");
    }
  });
  const project = await f.host.addProject(f.workspace);
  const input = {
    projectId: project.id,
    title: "测试暂停",
    prompt: "暂停本任务",
    cronExpr: "0 9 * * *",
    mode: "yolo" as const,
    modelSelection: { provider: "p", modelId: "plain", reasoning: "none" as const },
  };
  const task = f.host.automations.save(input);
  const other = f.host.automations.save({ ...input, title: "另一个任务" });
  const id = task.automationId;
  f.host.automations.request({ action: "run", id });
  const history = () => f.host.automations.request({ action: "list", history: id });
  await expect.poll(() => history().runs[0]?.outcome).toBe("succeeded");
  const { tasks, runs } = history();
  expect(tasks.find((t) => t.automationId === id)).toMatchObject({
    lifecycleStatus: "paused",
    nextRunAt: task.nextRunAt,
    enabled: false,
    runCount: 1,
  });
  expect(tasks.find((t) => t.automationId === other.automationId)?.enabled).toBe(true);
  const sessionId = runs[0].sessionId;
  if (!sessionId) throw new Error("Expected a session");
  await f.host.startRun({ sessionId, text: "查看项目状态" });
  await f.host.activeRuns.get(sessionId)?.done;
  const tools = JSON.stringify(f.server.requests.at(-1)?.tools);
  expect(tools).toContain("CronUpdate");
  expect(tools).not.toContain("CronPauseSelf");
});

test("a rejected schedule at the limit leaves normal tools available in the same turn", async () => {
  const f = await fixture((body, response) => {
    const calls = (body.messages as { role: string }[]).filter((m) => m.role === "tool").length;
    if (calls >= 2) {
      send(response, chunk({ content: "完成" }));
      return done(response);
    }
    const call =
      calls === 0
        ? {
            name: "CronCreate",
            arguments: JSON.stringify({ title: "超限", prompt: "检查", delayMinutes: 10 }),
          }
        : { name: "write", arguments: JSON.stringify({ path: "ordinary.txt", content: "ok" }) };
    send(
      response,
      chunk({ tool_calls: [{ index: 0, id: `tool${calls}`, type: "function", function: call }] }),
    );
    done(response, "tool_calls");
  });
  const project = await f.host.addProject(f.workspace);
  for (let i = 0; i < automationLimit; i++) {
    f.host.automations.save({
      projectId: project.id,
      title: "现有任务",
      prompt: "查看",
      cronExpr: "0 9 * * *",
      mode: "plan",
      modelSelection: { provider: "p", modelId: "plain", reasoning: "none" },
    });
  }
  await run(f, "设置定时任务并写文件");
  expect(JSON.stringify(f.server.requests[1].messages)).toContain(limitMessage);
  await expect(readFile(join(f.workspace, "ordinary.txt"), "utf8")).resolves.toBe("ok");
  expect(f.host.automations.list()).toHaveLength(automationLimit);
});
