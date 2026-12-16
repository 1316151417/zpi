import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ElectronApplication, Page } from "@playwright/test";
import sharp from "sharp";
import type { PaneTab } from "../../packages/desktop/src/renderer/pane-store.ts";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { addProjectDraft, enableTestAssistant } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const toggle = (page: Page) => page.getByTestId("right-sidebar-toggle");
const editor = (page: Page) => page.locator("main").getByLabel("消息", { exact: true });
const primary = process.platform === "darwin" ? "Meta" : "Control";
const openLauncher = (page: Page) => button(page, "展开右侧栏").click();
const launcherItem = (name: string) => async (page: Page) => {
  await openLauncher(page);
  await button(page, name).click();
};

async function openTaskDirectory(page: Page) {
  await button(page, "展开状态").click();
  await button(page, "展开终端").click();
  await button(page, "已结束 1").click();
}

type Variant = "loaded file manager" | "loaded browser";
type PaneCase = { open: (page: Page, project: string) => Promise<void>; content: string };
const panes = {
  "new-tab": { open: openLauncher, content: ".pane-empty-launcher" },
  "file-manager": { open: launcherItem("文件"), content: ".file-manager-empty" },
  "loaded file manager": {
    async open(page) {
      await launcherItem("文件")(page);
      await page.getByRole("treeitem").filter({ hasText: "example.md" }).click();
    },
    content: ".file-markdown-preview",
  },
  file: {
    open: (page) =>
      page.locator("main .answer").getByRole("button", { name: "example.md", exact: true }).click(),
    content: ".file-markdown-preview",
  },
  browser: { open: launcherItem("浏览器"), content: ".browser-pane" },
  "loaded browser": {
    async open(page, project) {
      await launcherItem("浏览器")(page);
      const address = page.getByLabel("浏览器地址");
      await address.fill(pathToFileURL(join(project, "page.html")).href);
      await address.press("Enter");
      await expect(page.getByRole("tab", { name: "Paint fixture", exact: true })).toBeVisible();
    },
    content: ".browser-webview",
  },
  terminal: { open: launcherItem("终端"), content: ".xterm-screen" },
  "side-chat": { open: launcherItem("辅助对话"), content: ".side-chat-pane" },
  "side-chat-loading": { open: launcherItem("辅助对话"), content: ".side-chat-loading" },
  review: { open: launcherItem("审查"), content: ".review-pane" },
  "file-diff": {
    async open(page) {
      await page.locator(".changed-files-summary").click();
      await button(page, "查看修改 changed.txt").click();
    },
    content: ".file-manager .file-diff-pane",
  },
  "task-directory": { open: openTaskDirectory, content: ".task-directory" },
  "assistant-automation": {
    async open(page) {
      await enableTestAssistant(page);
      await button(page, "助理").click();
      await expect(page.locator(".assistant-trigger")).toBeVisible();
      await editor(page).fill("Second paint check");
      await editor(page).press("Enter");
      await expect(page.locator("main")).toContainText("This answer should remain visible.");
      await editor(page).fill("Keep this draft visible");
      await page.locator(".assistant-trigger").click();
      await page.locator(".assistant-menu").getByRole("button", { name: "定时任务" }).click();
      await page
        .locator(".assistant-menu")
        .getByRole("button", { name: /Paint schedule/ })
        .click();
    },
    content: ".assistant-schedule",
  },
  "background-task": {
    async open(page) {
      await openTaskDirectory(page);
      await button(page, "查看后台任务 Paint job").click();
      const tab = page.getByRole("tab", { selected: true });
      await tab.click({ button: "right" });
      await page.getByRole("menuitem", { name: "关闭其他标签", exact: true }).click();
    },
    content: ".background-task-pane pre",
  },
  subagent: {
    async open(page) {
      await page.locator("main").getByTestId("progress").first().click();
      await button(page, "在侧栏查看 Paint agent").click();
    },
    content: ".subagent-pane",
  },
} satisfies Record<PaneTab["type"] | Variant, PaneCase>;

type Scenario = keyof typeof panes;
function modelFor(scenario: Scenario) {
  const background = {
    name: "bash",
    args: { command: "echo ready", description: "Paint job", run_in_background: true },
  };
  const calls: Partial<Record<Scenario, { name: string; args: object }>> = {
    "assistant-automation": {
      name: "CronCreate",
      args: { title: "Paint schedule", prompt: "Review project", cron: "0 9 * * *" },
    },
    "background-task": background,
    "task-directory": background,
    subagent: {
      name: "Agent",
      args: { description: "Paint agent", subagent_type: "Explore", prompt: "Inspect fixture" },
    },
    "file-diff": { name: "write", args: { path: "changed.txt", content: "Changed text" } },
  };
  return fakeServer((body, response) => {
    const messages = body.messages as { role: string; content: string }[];
    const tools = body.tools as { function: { name: string } }[] | undefined;
    const call = calls[scenario];
    if (
      call &&
      (scenario !== "assistant-automation" || tools?.some((t) => t.function.name === "TaskCreate")) &&
      messages.some((m) => m.role === "user" && m.content === "Second paint check") &&
      !messages.some((m) => m.role === "tool") &&
      tools?.some((t) => t.function.name === call.name)
    ) {
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "paint-task",
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else {
      const link = scenario === "file" ? "[example.md](example.md) " : "";
      send(
        response,
        chunk({
          content: `${"A scrollable conversation before opening the pane.\n\n".repeat(50)}${link}This answer should remain visible.`,
        }),
      );
      done(response);
    }
  });
}

// Hold the real create reply until after the loading tab closes. Its eventual completion must keep the pane closed.
async function holdSideChatCreation(app: ElectronApplication) {
  await app.evaluate(({ ipcMain }) => {
    const handlers = (
      ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> }
    )._invokeHandlers;
    const original = handlers.get("zpi:call");
    if (!original) throw Error("Missing desktop IPC handler");
    const gate = globalThis as typeof globalThis & {
      resumeSideChat?: () => void;
      sideChatReleased?: boolean;
    };
    ipcMain.removeHandler("zpi:call");
    ipcMain.handle("zpi:call", async (event, method, args) => {
      const result = await original(event, method, args);
      if (method === "createSideChat")
        await new Promise<void>((resolve) => {
          gate.resumeSideChat = resolve;
        });
      if (method === "closeSideChat") gate.sideChatReleased = true;
      return result;
    });
  });
}

// Sample actual text pixels in a single composited frame. Scrolling an element into view or focusing it could mask the bug.
async function expectPainted(page: Page) {
  const clips = await page.locator("main").evaluate(async (main) => {
    // The conversation's ResizeObserver sets the composer column after a panel resize.
    // Measure after that layout has painted so the crop and screenshot use the same coordinates.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const view = main.querySelector(".conversation")?.getBoundingClientRect();
    const draft = main.querySelector('[contenteditable="true"][aria-label="消息"]');
    if (!view || !draft?.firstChild) throw Error("Missing conversation or draft");
    const textRect = (el: Element) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].find((r) => r.width > 20 && r.height > 8);
    };
    const answer = [...main.querySelectorAll(".answer p")]
      .map(textRect)
      .find((r) => r && r.top >= view.top + 4 && r.bottom <= view.bottom - 4);
    return [answer, textRect(draft)].map((rect) => {
      if (!rect) throw Error("No visible conversation text to sample");
      return {
        left: Math.ceil(rect.left),
        top: Math.ceil(rect.top),
        width: Math.min(120, Math.floor(rect.width) - 1),
        height: Math.floor(rect.height) - 1,
      };
    });
  });
  const screenshot = await page.screenshot({ scale: "css" });
  for (const [i, clip] of clips.entries()) {
    const pixels = await sharp(screenshot).extract(clip).removeAlpha().greyscale().raw().toBuffer();
    // A lone caret or border is insufficient evidence that the text was painted.
    const ink = pixels.filter((value) => value < 160).length;
    if (ink <= 40)
      await test.info().attach("workspace-at-paint-failure", { body: screenshot, contentType: "image/png" });
    expect(ink, `${i === 0 ? "painted answer" : "painted draft"} at ${JSON.stringify(clip)}`).toBeGreaterThan(
      40,
    );
  }
}

async function withWorkspace(
  scenario: Scenario,
  check: (app: ElectronApplication, page: Page, project: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "zpi-pane-close-"));
  const project = join(dir, "files");
  const server = await modelFor(scenario);
  let app: ElectronApplication | undefined;
  try {
    await mkdir(project);
    await writeFile(join(project, "example.md"), "# Preview text");
    await writeFile(join(project, "page.html"), "<title>Paint fixture</title><p>Browser page</p>");
    app = await launchDesktop({ dir, project, url: server.url, windowWidth: 1512 });
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1512, 894));
    // Dragging the sidebar can leave a fractional width on a Retina display.
    await page.evaluate(() => window.zpi.updatePreferences({ sidebarWidth: 342.328125 }));
    await page.reload();
    await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" });
    if (scenario === "side-chat-loading") await holdSideChatCreation(app);
    await addProjectDraft(page, "files");
    for (const title of ["First paint check", "Second paint check"]) {
      await button(page, "新建任务").first().click();
      await expect(editor(page)).toBeFocused();
      await editor(page).fill(title);
      await editor(page).press("Enter");
      // A background notification can virtualize the original turn before the next DOM poll.
      const id = await page
        .getByTestId("session-row")
        .filter({ hasText: title })
        .getAttribute("data-session-id");
      if (!id) throw new Error(`Missing session for ${title}`);
      await expect
        .poll(() =>
          page.evaluate(
            async ({ id, title }) => {
              const snapshot = await window.zpi.getSessionSnapshot(id);
              return snapshot.ok && snapshot.value.view.runs.find((run) => run.userMessage === title)?.status;
            },
            { id, title },
          ),
        )
        .toBe("completed");
      await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "completed");
      await editor(page).fill("Keep this draft visible");
    }
    await expectPainted(page);
    await check(app, page, project);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
}

for (const [scenario, pane] of Object.entries(panes) as [Scenario, PaneCase][]) {
  for (const fullView of [false, true]) {
    test(`${scenario} paints the conversation after collapse and last-tab close (full view: ${fullView})`, async () => {
      await withWorkspace(scenario, async (app, page, project) => {
        const panel = page.locator(".right-pane");
        if (fullView && scenario === "file-manager") {
          await openLauncher(page);
          await button(page, "进入完整视图").click();
          await button(page, "文件").click();
        } else {
          await pane.open(page, project);
          if (fullView) await button(page, "进入完整视图").click();
        }
        await expect(panel.locator(pane.content)).toBeVisible();
        if (fullView) await expect(editor(page)).toBeHidden();
        else await expectPainted(page);
        await toggle(page).click();
        await expect(panel).toBeHidden();
        await expectPainted(page);
        await editor(page).hover();
        await expectPainted(page);

        await openLauncher(page);
        if (fullView) await button(page, "进入完整视图").click();
        await expect(panel.locator(pane.content)).toBeVisible();
        const tab = panel.getByRole("tab", { selected: true });
        await tab.hover();
        await tab.getByRole("button", { name: /关闭标签/ }).click();
        await expect(panel).toBeHidden();
        if (scenario === "side-chat-loading") {
          await app.evaluate(() =>
            (globalThis as typeof globalThis & { resumeSideChat: () => void }).resumeSideChat(),
          );
          await expect
            .poll(() =>
              app.evaluate(
                () => (globalThis as typeof globalThis & { sideChatReleased?: boolean }).sideChatReleased,
              ),
            )
            .toBe(true);
          await expect(panel).toBeHidden();
        }
        await expectPainted(page);
        await editor(page).hover();
        await expectPainted(page);
        const row = page.getByTestId("session-row").filter({ hasText: "First paint check" });
        await row.hover();
        await expectPainted(page);
        await row.getByRole("button", { name: "First paint check", exact: true }).click();
        await expect(page.locator(".topbar-title")).toHaveText("First paint check");
        await expect(editor(page)).toHaveText("Keep this draft visible");
        await editor(page).hover();
        await expectPainted(page);
      });
    });
  }
}

test("keyboard, middle click, menus and tab overview restore the conversation from full view", async () => {
  await withWorkspace("new-tab", async (_app, page) => {
    const panel = page.locator(".right-pane");
    const tabs = panel.getByRole("tablist");
    const selected = tabs.getByRole("tab", { selected: true });
    for (const method of ["Delete", "middle", "context", "overview", "close all", "shortcut"]) {
      await openLauncher(page);
      await button(page, "进入完整视图").click();
      await button(page, "文件").click();
      await expect(panel.locator(".file-manager-empty")).toBeVisible();
      if (method === "close all") {
        await button(page, "新增侧栏标签").click();
        await button(page, "终端").click();
        await expect(panel.locator(".xterm-screen")).toBeVisible();
        await button(page, "新增侧栏标签").click();
        await button(page, "浏览器").click();
        await selected.click({ button: "right" });
        await page.getByRole("menuitem", { name: "关闭所有标签", exact: true }).click();
      } else if (method === "shortcut") {
        await tabs.getByRole("tab", { name: "Second paint check", exact: true }).click();
        await expectPainted(page);
        await page.keyboard.press(`${primary}+]`);
      } else if (method === "overview") {
        await button(page, "搜索标签页").click();
        await page.getByRole("option").getByRole("button", { name: "关闭标签 文件", exact: true }).click();
        await expect(page.locator(".pane-tab-overview")).toBeHidden();
      } else if (method === "middle") {
        await selected.click({ button: "middle" });
      } else if (method === "context") {
        await selected.click({ button: "right" });
        await page.getByRole("menuitem", { name: "关闭标签", exact: true }).click();
      } else {
        await selected.press("Delete");
      }
      await expect(panel).toBeHidden();
      await expectPainted(page);
      await editor(page).hover();
      await expectPainted(page);
    }
  });
});
