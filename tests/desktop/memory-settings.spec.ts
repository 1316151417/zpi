import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

async function openMemorySettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await expect(page.getByRole("region", { name: "记忆设置", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "短记忆", exact: true })).toBeEnabled();
}

test("memory settings default to short memory, preview absent files safely and persist across restart", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "zpi-memory-settings-desktop-")));
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "No model request is needed by this settings test." }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: server.url });
    let page = await app.firstWindow();
    await openMemorySettings(page);
    const panel = page.getByRole("region", { name: "记忆设置", exact: true });
    const short = page.getByRole("switch", { name: "短记忆", exact: true });
    const long = page.getByRole("switch", { name: "长期记忆", exact: true });
    await expect(short).toBeChecked();
    await expect(long).toHaveCount(0);
    await expect(panel).not.toContainText("/MEMORY.md");
    await expect(panel).not.toContainText("2,000");
    await expect(panel.locator(".memory-file")).toHaveCount(1);
    await page.getByRole("button", { name: "短记忆说明", exact: true }).hover();
    await expect(page.getByRole("tooltip")).toContainText("2,000");
    await expect(page.getByRole("tooltip")).toContainText("新对话首次发送时生效");
    await short.hover();

    const initial = await page.evaluate(async () => {
      const result = await window.zpi.getMemoryStatus(null);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    });
    expect(initial.shortFiles).toMatchObject([
      { scope: "user", path: join(dir, ".zpi", "MEMORY.md"), exists: false, count: 0, characters: 0 },
    ]);
    const userFile = initial.shortFiles[0].path;
    const view = panel.locator(".memory-file").getByRole("button", { name: "查看", exact: true });
    const viewStyle = await view.evaluate((button) => {
      const css = getComputedStyle(button);
      return {
        border: css.borderTopWidth,
        style: css.borderTopStyle,
        height: button.getBoundingClientRect().height,
      };
    });
    expect(viewStyle).toEqual({ border: "1px", style: "solid", height: 32 });
    await expect(stat(userFile)).rejects.toMatchObject({ code: "ENOENT" });
    await panel.locator(".memory-file").getByRole("button", { name: "查看", exact: true }).click();
    await expect(panel.locator(".memory-notice")).toHaveText("记忆文件尚未创建，可点击编辑添加内容。");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stat(userFile)).rejects.toMatchObject({ code: "ENOENT" });
    await short.uncheck();
    await expect(short).toBeEnabled();
    await app.close();

    app = await launchDesktop({ dir, url: server.url });
    page = await app.firstWindow();
    await openMemorySettings(page);
    await expect(page.getByRole("switch", { name: "短记忆", exact: true })).not.toBeChecked();
    await expect(page.getByRole("switch", { name: "长期记忆", exact: true })).toHaveCount(0);
    await expect(stat(userFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(server.requests).toHaveLength(0);
    expect(server.titleRequests).toHaveLength(0);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("project memory capacity diagnostics are visible and malformed memory IPC preserves saved settings", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "zpi-memory-diagnostics-desktop-")));
  const project = join(dir, "project");
  await mkdir(project);
  await mkdir(join(project, ".zpi"));
  await mkdir(join(dir, ".zpi"));
  const userContent = "# Memory\n- [language] 使用中文。\n";
  const projectContent = `# Memory\n${Array.from({ length: 21 }, (_, index) => `- [fact-${index}] ${index === 0 ? "😀".repeat(2001) : "事实"}`).join("\n")}\n`;
  await writeFile(join(dir, ".zpi", "MEMORY.md"), userContent);
  await writeFile(join(project, ".zpi", "MEMORY.md"), projectContent);
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "unused" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "添加项目", exact: true }).first().click();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const sessionId = localStorage.getItem("zpi.selectedSession");
          if (!sessionId) return false;
          const result = await window.zpi.getWorkspaceInfo(sessionId);
          return result.ok && result.value.projectId !== null;
        }),
      )
      .toBe(true);
    const id = await page.evaluate(() => localStorage.getItem("zpi.selectedSession"));
    if (!id) throw new Error("Missing selected project session");
    await openMemorySettings(page);
    const projectRow = page.locator(".memory-file").filter({ hasText: "当前项目记忆" });
    await expect(projectRow).toContainText("文件异常，未自动加载");
    await expect(projectRow).not.toContainText("21 / 20 条");
    await expect(projectRow).not.toContainText(join(project, ".zpi", "MEMORY.md"));
    await projectRow.getByRole("button", { name: "查看", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "记忆文件", exact: true });
    await expect(preview).toContainText("21 / 20 条");
    await expect(preview).toContainText("2,041 / 2,000 字符");
    await expect(preview).toContainText("记忆条数 21 超过上限 20");
    await expect(preview).toContainText(join(project, ".zpi", "MEMORY.md"));
    await page.getByRole("button", { name: "关闭记忆文件", exact: true }).click();
    const status = await page.evaluate(async (sessionId) => {
      const result = await window.zpi.getMemoryStatus(sessionId);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    }, id);
    expect(status.shortFiles.map(({ scope }) => scope)).toEqual(["user", "project"]);
    expect(status.shortFiles[1]).toMatchObject({
      path: join(project, ".zpi", "MEMORY.md"),
      count: 21,
      characters: 2041,
    });
    expect(await readFile(join(project, ".zpi", "MEMORY.md"), "utf8")).toBe(projectContent);
    expect(await readFile(join(dir, ".zpi", "MEMORY.md"), "utf8")).toBe(userContent);

    const rejected = await page.evaluate(async () => {
      return [
        await window.zpi.getMemoryStatus(42 as never),
        await window.zpi.openMemoryFile(null, "unsupported" as never, "view"),
        await window.zpi.openMemoryFile(null, "project", "view"),
      ];
    });
    for (const result of rejected)
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(server.requests).toHaveLength(0);
    expect(server.titleRequests).toHaveLength(0);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
