import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { chunk, deferred, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { enableTestAssistant } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

test("local assistant uses the task composer, tracks private work and shows schedules in its own pane", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-local-assistant-"));
  const project = join(dir, "ZCode");
  await mkdir(project);
  const worker = deferred();
  let reports = 0;
  const server = await fakeServer(async (body, res) => {
    const messages = body.messages as { role: string; content: string }[];
    const last = messages.at(-1);
    const text = last?.content ?? "";
    const reply = (content: string) => {
      send(res, chunk({ content }));
      done(res);
    };
    if (last?.role === "tool")
      return reply(
        text.includes("automationId")
          ? "每周五下午五点，我会把本周的改动整理好发给你。"
          : "我会对比主进程启动和首屏渲染，把耗时增加最多的步骤找出来。",
      );
    if (text === "排查启动耗时") {
      await worker.promise;
      return reply("耗时主要来自恢复会话时的索引检查。");
    }
    if (text === "整理本周改动") return reply("本周合并了 8 项改动。");
    if (text?.includes("task-notification")) {
      if (++reports === 1) send(res, chunk({ reasoning_content: "整理任务结果。" }));
      return reply("任务已完成，结果保存在任务详情里。");
    }
    if (text === "帮我看看 ZPI 最近启动为什么慢了。" || text === "以后每周五下午五点整理本周的改动。") {
      const task = text.startsWith("帮我");
      send(
        res,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: task ? "task" : "schedule",
              type: "function",
              function: {
                name: task ? "TaskCreate" : "CronCreate",
                arguments: JSON.stringify(
                  task
                    ? { title: "分析启动耗时", message: "排查启动耗时" }
                    : { title: "每周改动摘要", prompt: "整理本周改动", cron: "0 17 * * 5" },
                ),
              },
            },
          ],
        }),
      );
      return done(res, "tool_calls");
    }
    return reply("好的。");
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({
      dir,
      url: server.url,
      project,
      windowWidth: 1180,
      packaged: Boolean(process.env.ZPI_TEST_PACKAGED_APP),
    });
    const page = await app.firstWindow();
    const errors: Error[] = [];
    page.on("pageerror", (e) => errors.push(e));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const editor = page.locator("main").getByLabel("消息", { exact: true });
    const assistant = button("助理");
    const menu = button("助理任务与定时任务");
    const list = page.locator(".assistant-menu");
    const capture = async (name: string) =>
      page.screenshot({
        scale: "css",
        path: `test-results/assistant-${name}.png`,
        animations: "disabled",
      });
    const prompt = async (text: string) => {
      await editor.fill(text);
      await editor.press("Enter");
    };
    await expect(editor).toBeVisible();
    await enableTestAssistant(page);
    await editor.fill("普通任务草稿");
    await assistant.click();
    await expect(menu).toBeVisible();
    await expect(editor).toHaveText("");
    await expect(page.locator(".draft-project-picker")).toHaveCount(0);
    await expect(page.locator(".topbar-title")).toHaveText("助理");
    const capsule = page.locator("main .task-body .task-activity");
    const anchor = await capsule.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const body = node.closest(".task-body")?.getBoundingClientRect();
      if (!body) throw new Error("Missing task body");
      return { right: body.right - box.right, top: box.top - body.top, x: box.right, y: box.top };
    });
    expect(anchor).toMatchObject({ right: 16, top: 16 });
    await capture("empty");
    await menu.click();
    await expect(list).toContainText("暂无任务");
    await expect
      .poll(() =>
        list.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return Math.round(box.right);
        }),
      )
      .toBe(Math.round(anchor.x));
    await list.getByRole("button", { name: "收起为胶囊" }).click();
    await expect(list).toHaveCount(0);
    await menu.click();
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await prompt("帮我看看 ZPI 最近启动为什么慢了。");
    await expect(page.locator("main")).toContainText("我会对比主进程启动");
    await expect(menu).toContainText("1 项运行中");
    await prompt("以后每周五下午五点整理本周的改动。");
    await expect(page.locator("main")).toContainText("每周五下午五点，我会");
    await expect(page.locator("main .assistant-link")).toHaveCount(0);
    await capture("main");
    await menu.click();
    await expect(list).toContainText("分析启动耗时");
    await capture("tasks");
    await list.getByRole("button", { name: /分析启动耗时/ }).click();
    const detail = page.getByRole("region", { name: "助理任务详情" });
    await expect(detail).toContainText("排查启动耗时");
    await expect(button("停止任务")).toBeVisible();
    const offset = await detail.evaluate((pane) => {
      const r = pane.getBoundingClientRect();
      const b = pane.querySelector(".assistant-controls button")?.getBoundingClientRect();
      if (!b) throw new Error("Missing stop button");
      return Math.abs(b.x + b.width / 2 - r.x - r.width / 2);
    });
    expect(offset).toBeLessThan(2);
    await capture("running");
    worker.resolve();
    await expect(detail).toContainText("索引检查");
    await expect(page.locator("main")).toContainText("任务已完成");
    await expect(menu).not.toContainText("运行中");
    const report = page.locator("main .run-group").filter({ hasText: "任务已完成" }).last();
    const progress = report.getByTestId("progress");
    await expect(progress).toHaveAttribute("aria-expanded", "false");
    const heading = report.getByTestId("background-result-heading");
    await expect(heading.locator(".progress-heading")).toHaveCSS("border-bottom-width", "0px");
    const alignment = await heading.evaluate((node) => {
      const centers = Array.from(node.querySelectorAll("button"), (button) => {
        const box = button.getBoundingClientRect();
        return box.y + box.height / 2;
      });
      return Math.abs(centers[0] - centers[1]);
    });
    expect(alignment).toBeLessThan(1);
    const gap = await heading.evaluate((node) => {
      const [duration, link] = node.querySelectorAll("button");
      return link.getBoundingClientRect().left - duration.getBoundingClientRect().right;
    });
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(40);
    await progress.click();
    await expect(report.getByTestId("thinking-block")).toBeVisible();
    await capture("expanded");
    await progress.click();
    await expect(report.getByTestId("thinking-block")).toHaveCount(0);
    const chat = await page.locator("main .conversation").boundingBox();
    expect(chat?.y).toBeGreaterThanOrEqual(anchor.y + 34);
    await capture("detail");
    await menu.click();
    await list.getByRole("button", { name: "定时任务" }).click();
    await expect(list).toContainText("已启用");
    await list.getByRole("button", { name: /每周改动摘要/ }).click();
    const job = page.getByRole("region", { name: "助理定时任务详情" });
    await job.getByRole("button", { name: "暂停" }).click();
    await expect(job).toContainText("已暂停");
    await job.getByRole("button", { name: "恢复" }).click();
    await expect(job).toContainText("下次执行");
    await job.getByRole("button", { name: "立即运行" }).click();
    await expect(job).toContainText("已完成");
    await capture("schedule");
    await job.getByRole("button", { name: /手动/ }).click();
    await expect(detail).toContainText("本周合并了 8 项改动。");
    const direct = page.getByTestId("background-result-heading").filter({ hasText: "每周改动摘要" });
    await expect(direct.getByTestId("progress")).toContainText("已工作");
    await expect(direct.getByRole("button")).toHaveCount(1);
    await expect(direct.getByRole("button")).toHaveText("每周改动摘要");
    await capture("direct");
    await page.locator("main .notification-link").filter({ hasText: "分析启动耗时" }).click();
    await expect(detail).toContainText("索引检查");
    await page.locator("main .notification-link").filter({ hasText: "每周改动摘要" }).click();
    await expect(detail).toContainText("本周合并了 8 项改动。");
    await expect(page.getByTestId("session-row")).toHaveCount(0);
    await page.getByTestId("automations-open").click();
    await expect(page.getByText("还没有定时任务")).toBeVisible();
    await page.locator(".sidebar-global").getByRole("button", { name: "新建任务" }).click();
    await expect(editor).toHaveText("普通任务草稿");
    await button("设置").click();
    const tabs = page.getByRole("navigation", { name: "设置分类" });
    await expect(tabs.getByRole("button").last()).toHaveAccessibleName("助理");
    await expect(page.locator(".settings-page")).not.toContainText("默认模型");
    await tabs.getByRole("button", { name: "助理", exact: true }).click();
    await expect(page.getByRole("heading", { name: "助理", exact: true })).toBeVisible();
    await expect(page.locator(".settings-page")).toContainText("默认模型");
    const model = page.locator(".settings-page").getByLabel("模型选择", { exact: true });
    await expect(model).toContainText("fake");
    await model.click();
    await page.getByRole("menuitem", { name: "fake", exact: true }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await capture("settings");
    await button("关闭设置").click();
    await assistant.click();
    await expect(menu).toBeVisible();
    await editor.fill("助理的草稿");
    await button("添加项目").click();
    await expect(page.locator(".project-title")).toContainText("ZCode");
    await expect(menu).toBeVisible();
    await expect(editor).toHaveText("助理的草稿");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const snapshot = await window.zpi.assistantSnapshot();
          if (!snapshot.ok || !snapshot.value.root) return;
          const draft = await window.zpi.getDraft(snapshot.value.root.id);
          return draft.ok && draft.value.text;
        }),
      )
      .toBe("助理的草稿");
    await page.reload();
    await expect(menu).toBeVisible();
    await expect(editor).toHaveText("助理的草稿");
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 580));
    await page.evaluate(() => window.zpi.updatePreferences({ theme: "dark" }));
    await menu.click();
    await list.getByRole("button", { name: "定时任务" }).click();
    await expect(list).toContainText("每周改动摘要");
    await capture("compact");
    expect(await list.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    worker.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("a delegated question can be resolved in its pane without switching the assistant conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-assistant-questions-"));
  const pending = deferred();
  const server = await fakeServer(async (body, response) => {
    const messages = body.messages as { role: string; content: string }[];
    const last = messages.at(-1);
    const call = (name: string, params: unknown) => {
      send(
        response,
        chunk({
          tool_calls: [
            { index: 0, id: name, type: "function", function: { name, arguments: JSON.stringify(params) } },
          ],
        }),
      );
      done(response, "tool_calls");
    };
    if (last?.content === "创建一个任务帮我做选择") {
      return call("TaskCreate", { title: "选择方案", message: "询问执行方案" });
    }
    if (last?.content === "询问执行方案") {
      return call("AskUserQuestion", {
        questions: [
          {
            header: "方案",
            question: "你想使用哪种方案？",
            multiSelect: false,
            options: [
              { label: "A", description: "第一种方案" },
              { label: "B", description: "第二种方案" },
            ],
          },
        ],
      });
    }
    const assistant = JSON.stringify(body.tools).includes("TaskCreate");
    if (assistant && last?.role === "tool") await pending.promise;
    send(
      response,
      chunk({
        content: assistant ? (last?.role === "tool" ? "任务已创建。" : "方案已确认。") : "已收到你的选择。",
      }),
    );
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({
      dir,
      url: server.url,
      windowWidth: 1120,
      packaged: Boolean(process.env.ZPI_TEST_PACKAGED_APP),
    });
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("设置").click();
    await button("插件").click();
    await page.getByRole("checkbox", { name: "向用户提问", exact: true }).check();
    await button("关闭设置").click();
    await enableTestAssistant(page);
    await button("助理").click();
    const menu = button("助理任务与定时任务");
    await expect(menu).toBeVisible();
    const editor = page.locator("main").getByLabel("消息", { exact: true });
    await editor.fill("创建一个任务帮我做选择");
    await editor.press("Enter");
    await expect(menu).toContainText("1 项等待回答");
    await menu.click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".assistant-menu")).toHaveCount(0);
    await expect(page.locator('main [data-testid="run"]')).toHaveAttribute("data-status", "running");
    pending.resolve();
    await expect(page.locator("main")).toContainText("任务已创建");
    await menu.click();
    await page
      .locator(".assistant-menu")
      .getByRole("button", { name: /选择方案/ })
      .click();
    const detail = page.getByRole("region", { name: "助理任务详情" });
    const question = detail.getByRole("dialog", { name: "回答助手问题" });
    await expect(question).toBeVisible();
    await page.screenshot({
      scale: "css",
      path: "test-results/assistant-question.png",
      animations: "disabled",
    });
    await question.getByRole("option", { name: "A 第一种方案" }).click();
    await expect(question).toHaveCount(0);
    await expect(detail).toContainText("已收到你的选择");
    await expect(page.locator("main")).toContainText("方案已确认");
    await expect(menu).not.toContainText("等待回答");
    await expect(page.getByTestId("session-row")).toHaveCount(0);
  } finally {
    pending.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("assistant gets its model only from settings, including on a fresh profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-assistant-model-"));
  const server = await fakeServer((_, res) => {
    send(res, chunk({ content: "已使用助理模型。" }));
    done(res);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const picker = page.locator(".settings-page").getByLabel("模型选择", { exact: true });
    const editor = page.locator("main").getByLabel("消息", { exact: true });
    const toggle = page.getByRole("switch", { name: "启用助理" });
    const settings = async () => {
      await button("设置").click();
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "助理", exact: true })
        .click();
    };
    await expect(editor).toBeVisible();
    await expect(button("助理")).toHaveCount(0);
    expect(await page.evaluate(async () => (await window.zpi.setAssistantEnabled(true)).ok)).toBe(false);
    await settings();
    await expect(toggle).toBeDisabled();
    await expect(page.getByRole("heading", { name: "助理", exact: true })).toBeVisible();
    await button("去配置模型").click();
    await expect(page.getByRole("heading", { name: "模型设置", exact: true })).toBeVisible();
    await page.evaluate(async (baseUrl) => {
      const saved = await window.zpi.saveProvider({
        id: "assistant-test",
        name: "测试提供商",
        baseUrl,
        apiKey: "isolated-key",
        models: ["first-model", "second-model"].map((id) => ({
          id,
          name: id,
          input: ["text"],
          reasoning: false,
          contextWindow: 32768,
          maxTokens: 4096,
        })),
      });
      if (!saved.ok) throw new Error(saved.error.message);
    }, server.url);
    await page.reload();
    await settings();
    await expect(toggle).toBeDisabled();
    await picker.click();
    await page.getByRole("menuitem", { name: "second-model", exact: true }).click();
    await expect(picker).toContainText("second-model");
    await toggle.check();
    await expect(toggle).toBeChecked();
    await button("关闭设置").click();
    await button("助理").click();
    await expect(button("助理任务与定时任务")).toBeVisible();
    await expect(page.getByText("请先设置助理的默认模型。")).toHaveCount(0);
    await editor.press("ControlOrMeta+l");
    await expect(page.locator(".model-menu")).toHaveCount(0);
    await editor.fill("检查设置");
    await editor.press("Enter");
    await expect(page.locator(".answer")).toContainText("已使用助理模型。");
    expect(server.requests[0]?.model).toBe("second-model");
    await page.reload();
    await expect(button("助理任务与定时任务")).toBeVisible();
    await expect(page.locator("main .model-trigger")).toHaveCount(0);
    const state = await page.evaluate(async () => {
      const result = await window.zpi.assistantSnapshot();
      return result.ok && result.value.selection;
    });
    expect(state).toMatchObject({ modelId: "second-model" });
    await settings();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await button("关闭设置").click();
    await expect(button("助理")).toHaveCount(0);
    await expect(page.locator("main .model-trigger")).toBeVisible();
    await expect(page.locator("main .model-trigger")).not.toContainText("second-model");
    await settings();
    await expect(picker).toContainText("second-model");
    await toggle.check();
    await expect(toggle).toBeChecked();
    await button("关闭设置").click();
    await button("助理").click();
    await expect(page.locator(".answer")).toContainText("已使用助理模型。");
    await page.evaluate(async () => {
      const deleted = await window.zpi.deleteProvider("assistant-test");
      if (!deleted.ok) throw new Error(deleted.error.message);
    });
    await expect(button("助理")).toHaveCount(0);
    await settings();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeDisabled();
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
