import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";
import { seedHistory } from "../history-fixture.ts";

const search = (page: Page) => page.getByRole("dialog", { name: "搜索任务", exact: true });
const input = (page: Page) => search(page).getByRole("combobox");
const searchShortcut = `${process.platform === "darwin" ? "Meta" : "Control"}+k`;

test("sidebar task search supports keyboard navigation, history and old-message jumps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-task-search-")),
    cwd = join(dir, "workspace");
  await mkdir(cwd);
  const older = seedHistory(dir, cwd, 30);
  const recent = seedHistory(dir, cwd, 1);
  const otherDraft = join(dir, "another-draft");
  await mkdir(otherDraft);
  const unassigned = seedHistory(dir, otherDraft, 0, { createdAt: 1, updatedAt: 1 });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    await expect(page.locator(".sidebar")).toBeVisible();
    await page.evaluate(
      async ({ older, recent, unassigned }) => {
        await window.zpi.renameSession(older, "Old searchable task");
        await window.zpi.renameSession(recent, "Recent task");
        await window.zpi.renameSession(unassigned, "Other draft directory");
      },
      { older: older.id, recent: recent.id, unassigned: unassigned.id },
    );
    const editor = page.getByLabel("消息", { exact: true });
    await editor.press(searchShortcut);
    await expect(input(page)).toBeFocused();
    await expect(input(page)).toHaveAttribute("placeholder", "搜索任务");
    await expect(search(page).getByRole("tablist")).toHaveCount(0);
    const geometry = () =>
      search(page).evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const input = element.querySelector(".task-search-input-wrap")?.getBoundingClientRect();
        return {
          width: rect.width,
          top: rect.top,
          radius: getComputedStyle(element).borderRadius,
          input: input?.height,
        };
      });
    await expect.poll(geometry).toEqual({ width: 512, top: 80, radius: "16px", input: 32 });
    await input(page).fill("SEARCHABLE");
    await expect(search(page).getByRole("option")).toHaveCount(1);
    await expect(search(page).locator("mark").first()).toHaveText("searchable");
    await input(page).press("Escape");
    await expect(search(page)).toHaveCount(0);
    await expect(editor).toBeFocused();
    await page.keyboard.press(searchShortcut);
    await input(page).fill("最终回复 0");
    await expect(search(page).getByRole("option")).toHaveCount(2);
    await page.screenshot({ path: "test-results/task-search-light.png" });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(search(page).locator(".task-search-input-wrap")).toHaveCSS(
      "background-color",
      "rgb(10, 10, 10)",
    );
    await page.screenshot({ path: "test-results/task-search-dark.png" });
    await page.emulateMedia({ colorScheme: "light" });
    await search(page).getByRole("option").filter({ hasText: "Old searchable task" }).click();
    await expect(search(page)).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "在任务中查找" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "在任务中查找" }).getByRole("textbox")).toBeFocused();
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("zpi-conversation-find-active") ?? [])].map((range) => range.toString()),
        ),
      )
      .toEqual(["最终回复 0"]);
    await expect(page.getByTestId("run").first()).toHaveAttribute("data-run-id", "run-0");
    await page.keyboard.press("Escape");
    await page.keyboard.press(searchShortcut);
    await expect(input(page)).toHaveValue("");
    await expect(search(page).getByRole("option").filter({ hasText: "Other draft directory" })).toBeVisible();
    await expect(search(page).getByRole("option").filter({ hasText: "Old searchable task" })).toHaveCount(0);
    await expect(search(page).getByText("搜索历史", { exact: true })).toBeVisible();
    await search(page)
      .getByRole("button", { name: /最终回复 0/ })
      .click();
    await expect(input(page)).toHaveValue("最终回复 0");
    await input(page).fill("missing result");
    await expect(search(page).getByText("暂无相关结果")).toBeVisible();
    await input(page).fill("");
    await search(page).getByRole("button", { name: "清除搜索历史" }).click();
    await expect(search(page).getByText("搜索历史", { exact: true })).toHaveCount(0);
    await input(page).fill("设置");
    await expect(search(page).getByText("暂无相关结果")).toBeVisible();
    await input(page).press(searchShortcut);
    await expect(input(page)).toBeFocused();
    await input(page).press("Escape");
    await expect(search(page)).toHaveCount(0);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

test("task search shows all matching tasks, handles literal prefixes and dismisses safely during IME", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-task-search-files-")),
    cwd = join(dir, "workspace");
  await mkdir(cwd);
  const seeds = Array.from({ length: 6 }, () => seedHistory(dir, cwd, 1));
  await writeFile(join(cwd, "example-24.ts"), "");
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    await page.getByLabel("消息", { exact: true }).press(searchShortcut);
    await input(page).fill("历史标题");
    await expect(search(page).getByRole("option")).toHaveCount(6);
    await page.evaluate((id) => window.zpi.renameSession(id, "#实时任务"), seeds[0].id);
    await expect(search(page).getByRole("option")).toHaveCount(5);
    await input(page).fill("#实时任务");
    await expect(search(page).getByRole("option")).toHaveText(/#实时任务/);
    await input(page).fill("example-24.ts");
    await expect(search(page).getByText("暂无相关结果")).toBeVisible();
    await input(page).fill("@example-24");
    await expect(search(page).getByText("暂无相关结果")).toBeVisible();
    await input(page).fill("历史标题");
    await expect(search(page).getByRole("option")).toHaveCount(5);
    const chosen = await search(page).locator('[data-selected="true"]').getAttribute("data-value");
    await input(page).press("ArrowUp");
    expect(await search(page).locator('[data-selected="true"]').getAttribute("data-value")).not.toBe(chosen);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(840, 720));
    await expect
      .poll(() => search(page).evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBe(0);
    await input(page).dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(search(page)).toBeVisible();
    await input(page).press("Escape");
    await expect(search(page)).toHaveCount(0);
    await page.keyboard.press(searchShortcut);
    await input(page).fill("#实时任务");
    await expect(search(page).getByRole("option")).toHaveCount(1);
    await input(page).press("Enter");
    await expect(search(page)).toHaveCount(0);
    await expect(page.getByRole("main").getByText("#实时任务", { exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

test("searching beyond a long task's index prefix opens and highlights the matching turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-long-task-search-"));
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  const marker = "晚于索引上限的独立段落";
  seedHistory(dir, cwd, 64, {
    answer: (i) => (i === 63 ? marker : "Earlier paragraph. ".repeat(180)),
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    await page.getByLabel("消息", { exact: true }).press(searchShortcut);
    await input(page).fill(marker);
    const result = search(page).getByRole("option");
    await expect(result).toHaveCount(1);
    await expect(result.locator("mark")).toHaveText(marker);
    await result.click();
    await expect(page.locator('[data-run-id="run-63"]').getByText(marker, { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("zpi-conversation-find-active") ?? [])].map((range) => range.toString()),
        ),
      )
      .toEqual([marker]);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});
