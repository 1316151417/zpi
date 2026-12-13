import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { addProjectDraft } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

test("scheduled tasks share keep-awake, execute in a project, and link history to the resulting session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-automations-"));
  const project = join(dir, "project");
  await mkdir(project);
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "定时任务执行完毕" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url, windowWidth: 1490 });
    const page = await app.firstWindow();
    const byId = (id: string) => page.getByTestId(id);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await addProjectDraft(page);
    await byId("automations-open").click();
    await expect(page.getByText("还没有定时任务")).toBeVisible();
    await page.screenshot({ scale: "css", path: "test-results/automations-list.png" });
    await byId("automation-switch-toggle").click();
    await expect(byId("automation-switch-toggle")).toBeChecked();
    await button("设置").click();
    const awake = page.getByRole("switch", { name: "运行会话时保持电脑唤醒" });
    await expect(awake).toBeChecked();
    await page.screenshot({ scale: "css", path: "test-results/automations-awake.png" });
    await awake.click();
    await button("关闭设置").click();
    await expect(byId("automation-switch-toggle")).not.toBeChecked();
    await byId("automation-create-manually").click();
    await expect(byId("automation-form-submit")).toBeDisabled();
    await expect(button("切换模式")).toContainText("完全访问");
    await page.screenshot({ scale: "css", path: "test-results/automations-editor.png" });
    await button("切换模式").click();
    await page.getByRole("menuitem", { name: /计划模式/ }).click();
    await expect(button("切换模式")).toContainText("计划模式");
    await button("切换模式").click();
    await page.getByRole("menuitem", { name: /完全访问/ }).click();
    await expect(button("切换模式")).toContainText("完全访问");
    await expect(byId("automation-form-title")).toHaveCSS("height", "36px");
    await expect(byId("automation-form-prompt")).toHaveCSS("height", "116px");
    await byId("automation-form-title").fill("定时检查");
    await byId("automation-form-prompt").fill("长指令\n".repeat(20));
    await expect(byId("automation-form-prompt")).toHaveCSS("height", "156px");
    await byId("automation-form-prompt").fill("测试请求");
    await expect(byId("automation-form-prompt")).toHaveCSS("height", "116px");
    await byId("automation-edit-back").click();
    await expect(page.getByRole("dialog")).toContainText("丢弃定时任务的草稿");
    await button("取消").click();
    await expect(byId("automation-form-prompt")).toHaveValue("测试请求");
    await byId("automation-schedule-add").click();
    await byId("automation-frequency-option-weekdays").click();
    await expect(byId("automation-frequency-select")).toContainText("每工作日");
    const timePicker = page.getByRole("button", { name: "调度", exact: true });
    await timePicker.click();
    const time = page.getByRole("dialog");
    await expect(time).toHaveCSS("display", "flex");
    await time.getByRole("button", { name: "23", exact: true }).first().click();
    await time.getByRole("button", { name: "59", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(timePicker).toContainText("23:59");
    await byId("automation-schedule-delete").click();
    await expect(byId("automation-form-submit")).toBeDisabled();
    await byId("automation-schedule-add").click();
    await byId("automation-frequency-option-custom").click();
    await byId("automation-custom-interval-select").fill("0");
    await expect(byId("automation-custom-confirm")).toBeDisabled();
    await byId("automation-custom-interval-select").fill("29");
    await byId("automation-custom-unit-select").click();
    await byId("automation-custom-unit-option-monthly").click();
    await page.screenshot({ scale: "css", path: "test-results/automations-dialog.png" });
    await byId("automation-custom-confirm").click();
    await expect(byId("automation-schedule-preview")).toContainText("每 29 个月");
    await byId("automation-custom-repeat-edit").click();
    await byId("automation-custom-interval-select").fill("2");
    await byId("automation-custom-unit-select").click();
    await byId("automation-custom-unit-option-weekly").click();
    await page.getByRole("dialog").getByRole("button", { name: "三", exact: true }).click();
    await byId("automation-custom-unit-select").click();
    await byId("automation-custom-unit-option-monthly").click();
    await page.getByRole("combobox").filter({ hasText: "按日期" }).click();
    await page.getByRole("option", { name: "按星期" }).click();
    await expect(page.getByRole("dialog").locator("button[aria-pressed=true]")).toHaveCount(1);
    await button("取消").click();
    await byId("automation-custom-repeat-edit").click();
    await expect(byId("automation-custom-interval-select")).toHaveValue("29");
    await expect(page.getByRole("combobox").filter({ hasText: "按日期" })).toBeVisible();
    await button("取消").click();
    await byId("automation-form-submit").click();
    await expect(byId("automation-card")).toContainText("定时检查");
    await page.screenshot({ scale: "css", path: "test-results/automations-card.png" });
    await byId("automation-card").hover();
    await byId("automation-card-menu").click();
    await byId("automation-action-toggle").click();
    await expect(byId("automation-card")).toContainText("已暂停");
    await button("已完成").click();
    await expect(page.getByText("没有符合条件的任务")).toBeVisible();
    await button("进行中").click();
    await byId("automation-card").click();
    await expect(byId("automation-schedule-preview")).toContainText("每 29 个月");
    await byId("automation-run-now").click();
    await page.getByRole("tab", { name: "历史" }).click();
    await expect(page.getByRole("table")).toContainText("成功", { timeout: 10000 });
    await page.screenshot({ scale: "css", path: "test-results/automations-runs.png" });
    await page.getByRole("table").getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: "跳到会话" }).click();
    await expect(page.locator(".main")).toContainText("定时任务执行完毕");
    await byId("automations-open").click();
    await expect(byId("automation-card")).toContainText("已运行 1 次");
    await expect(byId("automation-card")).toContainText("已暂停");
    await byId("automation-card").hover();
    await byId("automation-card-menu").click();
    await byId("automation-action-delete").click();
    await byId("confirm-dialog-confirm").click();
    await expect(byId("automation-card")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("create from chat, open the schedule card, and run in the original session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-automation-chat-"));
  const project = join(dir, "project");
  await mkdir(project);
  const server = await fakeServer((body, response) => {
    if (!JSON.stringify(body.messages).includes("call_cron")) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_cron",
              type: "function",
              function: {
                name: "CronCreate",
                arguments: JSON.stringify({ title: "项目日报", cron: "0 9 * * 1-5", prompt: "汇总项目变更" }),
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
          content: JSON.stringify(body.messages).includes("已设置日报") ? "已汇总项目变更" : "已设置日报",
        }),
      );
      done(response);
    }
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    const page = await app.firstWindow();
    const byId = (id: string) => page.getByTestId(id);
    await addProjectDraft(page);
    await byId("automations-open").click();
    await byId("automation-create-menu").click();
    await page.getByRole("menuitem", { name: "去会话中创建" }).click();
    const composer = page.getByLabel("消息", { exact: true });
    await expect(composer).toContainText("每个工作日 9 点");
    await composer.press("Enter");
    await expect(page.locator(".main")).toContainText("已设置日报");
    await expect(byId("cron-create-card")).toContainText("项目日报");
    await page.screenshot({ scale: "css", path: "test-results/automations-chat.png" });
    await byId("cron-create-open").click();
    await expect(byId("automation-form-title")).toHaveValue("项目日报");
    await byId("automation-run-now").click();
    await page.getByRole("tab", { name: "历史" }).click();
    await expect(page.getByRole("table")).toContainText("成功", { timeout: 10000 });
    await page.getByRole("table").getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: "跳到会话" }).click();
    await expect(page.locator(".main")).toContainText("已汇总项目变更");
    await expect(byId("cron-create-card")).toBeVisible();
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
