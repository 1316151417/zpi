import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
export async function addProjectDraft(page: Page, name = "project") {
  await page.getByRole("button", { name: "添加项目", exact: true }).click();
  // The previous draft stays editable while Electron creates and selects the project's first task.
  await expect(page.getByRole("button", { name: "选择项目", exact: true })).toHaveText(name);
}
export async function create(page: Page) {
  await page.locator(".sidebar-global").getByRole("button", { name: "新建任务", exact: true }).click();
  await expect(page.locator("main .draft-greeting")).toBeVisible();
  await expect(page.getByLabel("消息", { exact: true })).toBeVisible();
}
export async function select(page: Page, id: string) {
  await page.locator(`.recent-sessions .session-row[data-session-id="${id}"] .session-name`).click();
}
export async function clipboardText(page: Page, cut = false) {
  return page.getByLabel("消息", { exact: true }).evaluate((el, cut) => {
    const data = new DataTransfer();
    el.dispatchEvent(
      new ClipboardEvent(cut ? "cut" : "copy", { clipboardData: data, bubbles: true, cancelable: true }),
    );
    return data.getData("text/plain");
  }, cut);
}

export async function enableTestAssistant(page: Page) {
  await page.evaluate(async () => {
    const settings = await window.zpi.getSettings();
    if (!settings.ok || !settings.value.lastSelection) throw new Error("Missing test model");
    const selected = await window.zpi.setAssistantModel(settings.value.lastSelection);
    if (!selected.ok) throw new Error(selected.error.message);
    const enabled = await window.zpi.setAssistantEnabled(true);
    if (!enabled.ok) throw new Error(enabled.error.message);
  });
  await expect(
    page.locator(".sidebar-global").getByRole("button", { name: "助理", exact: true }),
  ).toBeVisible();
}
