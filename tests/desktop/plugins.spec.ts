import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

test("plugin settings list only switchable capabilities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-plugins-"));
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "ready" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: server.url });
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "插件", exact: true }).click();
    await expect(page.locator(".capability-settings .settings-row strong")).toHaveText([
      "交互方式",
      "多工具调用",
      "文件链接格式",
      "文件内容复用",
      "主动推进",
      "向用户提问",
      "子智能体协作",
      "后台命令",
      "会话标题",
      "任务通知",
    ]);
    await expect(page.getByRole("checkbox", { name: "向用户提问", exact: true })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "后台命令", exact: true })).toBeChecked();
    await expect(page.getByRole("button", { name: "扩展能力", exact: true })).toHaveCount(0);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("plugin settings and feature tabs share notification and collaboration state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-plugin-settings-sync-"));
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    const tab = (name: string) => page.getByRole("button", { name, exact: true }).click();
    const plugin = (name: string) => page.getByRole("checkbox", { name, exact: true });
    await tab("设置");
    await tab("插件");
    await plugin("任务通知").uncheck();
    await expect(plugin("任务通知")).toBeEnabled();
    await tab("常规");
    const notifications = page.getByRole("switch", { name: "任务通知", exact: true });
    await expect(notifications).not.toBeChecked();
    await expect(page.getByRole("switch", { name: "通知声音", exact: true })).toBeDisabled();
    await notifications.check();
    await tab("插件");
    await expect(plugin("任务通知")).toBeChecked();

    await plugin("子智能体协作").uncheck();
    await expect(plugin("子智能体协作")).toBeEnabled();
    await tab("子智能体");
    const collaboration = page.getByRole("switch", { name: "启用子智能体", exact: true });
    await expect(collaboration).not.toBeChecked();
    await collaboration.check();
    await expect(page.getByRole("switch", { name: "Codex 子智能体提示", exact: true })).toHaveCount(0);
    await tab("插件");
    await expect(plugin("子智能体协作")).toBeChecked();
    await expect(page.getByRole("combobox", { name: "协作提示预设", exact: true })).toHaveCount(0);

    await page.reload();
    await tab("设置");
    await tab("插件");
    await expect(plugin("任务通知")).toBeChecked();
    await expect(plugin("子智能体协作")).toBeChecked();
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`plugin installation toolbar and local folder import work in ${colorScheme} mode`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "zpi-plugin-toolbar-"));
    const source = join(dir, "sample-plugin");
    await mkdir(join(source, ".claude-plugin"), { recursive: true });
    await mkdir(join(source, "skills", "guide"), { recursive: true });
    await writeFile(
      join(source, "skills", "guide", "SKILL.md"),
      "---\ndescription: Guide\n---\nPlugin guide",
    );
    await writeFile(
      join(source, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "sample-plugin", version: "1.0.0", description: "本地插件示例" }),
    );
    let app: ElectronApplication | undefined;
    try {
      app = await launchDesktop({ dir, url: "" });
      const page = await app.firstWindow();
      await page.emulateMedia({ colorScheme });
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await page.getByRole("button", { name: "插件", exact: true }).click();
      const installed = page.getByRole("region", { name: "已安装插件", exact: true });
      await expect(installed.getByRole("heading")).toHaveText("已安装 0");
      await expect(installed).toHaveCSS("row-gap", "16px");
      await expect(page.locator(".capability-settings .settings-row").first()).toHaveCSS(
        "padding-top",
        "12px",
      );
      await expect(installed.getByText("尚未安装插件", { exact: true })).toBeVisible();
      await expect(page.getByText("插件市场", { exact: false })).toHaveCount(0);
      for (const width of [1280, 800, 640]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await installed.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
        await expect(installed.getByRole("button", { name: "添加插件", exact: true })).toBeVisible();
        const alignment = await installed.evaluate((element) => {
          const title = element.querySelector("h2")?.getBoundingClientRect();
          const add = element.querySelector(".plugin-add")?.getBoundingClientRect();
          if (!title || !add) throw new Error("Missing plugin toolbar");
          return Math.abs((title.top + title.bottom - add.top - add.bottom) / 2);
        });
        expect(alignment).toBeLessThan(1);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({
        path: test.info().outputPath(`plugins-${colorScheme}.png`),
        animations: "disabled",
      });
      await app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
      });
      await installed.getByRole("button", { name: "添加本地插件", exact: true }).click();
      await expect(installed.getByRole("button", { name: "添加插件", exact: true })).toBeEnabled();
      await expect(installed.getByRole("heading")).toHaveText("已安装 0");
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, source);
      await installed.getByRole("button", { name: "添加插件", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "从本地文件夹添加", exact: true })).toBeVisible();
      expect(
        await page.locator(".plugin-add-menu").evaluate((menu) => Number(getComputedStyle(menu).zIndex)),
      ).toBeGreaterThan(
        await page.locator(".settings-screen").evaluate((screen) => Number(getComputedStyle(screen).zIndex)),
      );
      await page.screenshot({
        path: test.info().outputPath(`plugins-add-${colorScheme}.png`),
        animations: "disabled",
      });
      await page.getByRole("menuitem", { name: "从本地文件夹添加", exact: true }).click();
      await expect(installed.getByRole("heading")).toHaveText("已安装 1");
      await expect(installed.getByRole("checkbox", { name: "sample-plugin", exact: true })).toBeChecked();
      await expect(installed.locator(".plugin-empty")).toHaveCount(0);
      await installed.getByRole("button", { name: "刷新插件", exact: true }).click();
      await expect(installed.getByRole("checkbox", { name: "sample-plugin", exact: true })).toBeChecked();
      const skillsTab = page.getByRole("button", { name: "技能", exact: true });
      const local = page.getByRole("region", { name: "sample-plugin插件技能" });
      await skillsTab.click();
      await expect(local.getByRole("heading")).toHaveText("sample-plugin 1");
      await expect(local.getByRole("checkbox")).toHaveCount(0);
      await local.getByRole("button", { name: /^sample-plugin:guide / }).click();
      await expect(page.getByRole("dialog").locator("pre")).toContainText("Plugin guide");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "插件", exact: true }).click();
      await installed.getByRole("checkbox", { name: "sample-plugin", exact: true }).uncheck();
      await expect(installed.getByRole("checkbox", { name: "sample-plugin", exact: true })).toBeEnabled();
      await skillsTab.click();
      await expect(local).toHaveCount(0);
    } finally {
      await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
    }
  });
}
