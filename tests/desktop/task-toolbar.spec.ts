import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { toggleSetting } from "../helpers/settings-toggle.ts";
import { expect, test } from "../helpers/test.ts";
import { seedHistory } from "../history-fixture.ts";

test("uses the project sidebar and preserves searchable history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-task-toolbar-"));
  const session = seedHistory(dir, dir, 1);
  seedHistory(dir, dir, 1);
  let app: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    const toolbar = page.getByTestId("sidebar-search-toolbar");
    const search = toolbar.getByRole("button", { name: "搜索", exact: true });
    const row = page.locator(`.recent-sessions [data-session-id="${session.id}"]`);
    await expect(row).toBeVisible();
    await expect(search).toHaveCount(0);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "界面设置", exact: true }).click();
    const toggle = page.getByRole("checkbox", { name: "显示搜索按钮", exact: true });
    await expect(toggle).not.toBeChecked();
    await toggleSetting(toggle, true);
    await page.getByLabel("关闭设置").click();
    await expect(search).toBeVisible();
    for (const organizeBy of ["grouped", "chronological"]) {
      await page.evaluate((value) => {
        localStorage.setItem("zpi.sidebarTaskPreferences", JSON.stringify({ organizeBy: value }));
        localStorage.setItem("zpi.collapsedTaskGroups", JSON.stringify(["old-group"]));
      }, organizeBy);
      await page.reload();
      await expect(toolbar.getByTestId("sidebar-list-title")).toHaveText("任务列表");
      await expect(toolbar.getByRole("button")).toHaveCount(1);
      await expect(page.locator('[data-sidebar-section="projects"]')).toBeVisible();
      await expect(row).toBeVisible();
      expect(
        await page.evaluate(() => [
          localStorage.getItem("zpi.sidebarTaskPreferences"),
          localStorage.getItem("zpi.collapsedTaskGroups"),
        ]),
      ).toEqual([null, null]);
    }
    await search.click();
    const dialog = page.getByRole("dialog", { name: "搜索任务", exact: true });
    await expect(dialog.getByRole("combobox")).toBeFocused();
    await expect(dialog.getByRole("group", { name: "最近任务" }).getByRole("option").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "界面设置", exact: true }).click();
    await toggleSetting(toggle, false);
    await page.getByLabel("关闭设置").click();
    await expect(search).toHaveCount(0);
    await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+k`);
    await expect(dialog.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await row.locator(".session-name").click();
    await expect(page.getByTestId("run")).toHaveCount(1);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});
