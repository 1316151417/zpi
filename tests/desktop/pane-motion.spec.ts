import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";
import { seedHistory } from "../history-fixture.ts";

test("a split conversation and its title move in one direction when toggling the left sidebar", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-split-motion-"));
  let app: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    seedHistory(dir, cwd, 8, {
      answer: (i) =>
        `## 回复 ${i}\n\n${"会随可用宽度换行的正文。".repeat(12)}\n\n| 项目 | 进度 |\n|---|---|\n| 测试 | 100% |`,
    });
    app = await launchDesktop({ dir, url: "", windowWidth: 1280 });
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const tables = page.locator(".main .markdown-table");
    await expect(page.locator(".main [data-history-run]")).toHaveCount(8);
    await expect(tables.last()).toBeVisible();
    const table = await tables.last().elementHandle();
    const right = page.locator(".right-pane");
    await page.getByTestId("right-sidebar-toggle").click();
    await expect(right).not.toHaveAttribute("data-animating");
    for (const collapsed of [true, false]) {
      const frames = await page.evaluate(async () => {
        const toggle = document.querySelector<HTMLButtonElement>('[data-testid="left-sidebar-toggle"]');
        const panel = document.querySelector(".right-pane");
        const sidebar = document.querySelector(".sidebar");
        const main = document.querySelector("main.main");
        const title = document.querySelector(".topbar-title");
        if (!toggle || !panel || !sidebar || !main || !title) throw Error("Missing split workspace");
        const measure = () => ({
          left: sidebar.getBoundingClientRect().width,
          right: panel.getBoundingClientRect().width,
          chat: main.getBoundingClientRect().width,
          title: title.getBoundingClientRect().left,
        });
        const frames = [measure()];
        const expanded = toggle.ariaExpanded;
        toggle.click();
        do {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          frames.push(measure());
        } while (
          toggle.ariaExpanded === expanded ||
          sidebar.getAnimations().length ||
          panel.getAnimations().length
        );
        return frames;
      });
      const start = frames[0];
      const end = frames.at(-1);
      if (!start || !end) throw Error("Missing animation frames");
      expect(end.left === 0).toBe(collapsed);
      expect(new Set(frames.map((frame) => frame.left)).size).toBeGreaterThan(2);
      for (const frame of frames) {
        const progress = (frame.left - start.left) / (end.left - start.left);
        for (const key of ["right", "chat", "title"] as const) {
          const expected = start[key] + progress * (end[key] - start[key]);
          expect(Math.abs(frame[key] - expected), key).toBeLessThan(1);
        }
      }
      await expect(right).not.toHaveAttribute("data-animating");
      expect(await tables.last().evaluate((node, original) => node === original, table)).toBe(true);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const scroller = document.querySelector(".main .conversation");
            const column = document.querySelector(".main .conversation-inner");
            const dock = document.querySelector(".main .composer-container");
            if (!scroller || !column || !dock) throw Error("Missing conversation layout");
            return Math.max(
              scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
              Math.abs(column.getBoundingClientRect().width - dock.getBoundingClientRect().width),
            );
          }),
        )
        .toBeLessThan(1);
    }
    // Reverse mid-transition while reading an earlier turn. The old transition must not
    // clear the new one or snap the reader back to the latest message.
    const row = page.locator('[data-history-run="run-2"]');
    const anchor = row.locator(".markdown-table");
    await page.locator(".main .conversation").dispatchEvent("wheel", { deltaY: -1 });
    await row.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await anchor.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(anchor).toBeInViewport();
    const top = await anchor.evaluate((node) => node.getBoundingClientRect().top);
    const left = page.getByTestId("left-sidebar-toggle");
    await left.evaluate(async (toggle) => {
      const sidebar = document.querySelector(".sidebar");
      if (!sidebar || !(toggle instanceof HTMLButtonElement)) throw Error("Missing sidebar");
      const width = sidebar.getBoundingClientRect().width;
      toggle.click();
      while (sidebar.getBoundingClientRect().width === width)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      toggle.click();
    });
    await expect(left).toHaveAttribute("aria-expanded", "true");
    await expect(right).not.toHaveAttribute("data-animating");
    await expect.poll(() => anchor.evaluate((node) => node.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

test("switching sidebar tasks restores full-view geometry without pane opening transitions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-pane-switch-"));
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "Done." }));
    done(response);
  });
  let app: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    app = await launchDesktop({ dir, url: server.url });
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const title of ["Full view task", "Other task"]) {
      await page.getByLabel("新建任务", { exact: true }).first().click();
      // newSession 在导航准备完成后才聚焦输入框，避免发送与迟到的草稿快照竞争。
      await expect(page.getByLabel("消息", { exact: true })).toBeFocused();
      await page.getByLabel("消息", { exact: true }).fill(title);
      await page.getByLabel("消息", { exact: true }).press("Enter");
      await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
      if (title === "Full view task") {
        await page.getByTestId("right-sidebar-toggle").click();
        await page.getByLabel("进入完整视图", { exact: true }).click();
        await page.getByRole("tab", { name: title, exact: true }).click();
        await page.getByLabel("消息", { exact: true }).fill("Keep this draft");
      }
    }
    const fullTask = page.getByTestId("session-row").filter({ hasText: "Full view task" });
    const otherTask = page.getByTestId("session-row").filter({ hasText: "Other task" });
    const fullId = await fullTask.getAttribute("data-session-id");
    const otherId = await otherTask.getAttribute("data-session-id");
    if (!fullId || !otherId) throw Error("Missing task rows");
    const taskIds: string[] = [fullId, otherId];
    for (const otherLayout of ["closed", "split", "full"]) {
      if (otherLayout === "split") await page.getByTestId("right-sidebar-toggle").click();
      if (otherLayout === "full") await page.getByLabel("进入完整视图", { exact: true }).click();
      for (const id of taskIds) {
        const frames = await page.evaluate(async (targetId: string) => {
          const row = document.querySelector<HTMLElement>(`[data-session-id="${targetId}"]`);
          const panel = document.querySelector<HTMLElement>(".right-pane");
          const content = document.querySelector<HTMLElement>(".right-pane-content");
          const main = document.querySelector<HTMLElement>(".main");
          const shell = document.querySelector(".shell");
          if (!row || !panel || !content || !main || !shell) throw Error("Missing workspace");
          row.click();
          const frames = [];
          for (let frame = 0; frame < 20; frame++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            if (!row.classList.contains("active")) continue;
            const paneRect = panel.getBoundingClientRect();
            const contentRect = content.getBoundingClientRect();
            const mainRect = main.getBoundingClientRect();
            frames.push({
              full: shell.classList.contains("pane-full-view"),
              hidden: getComputedStyle(panel).display === "none",
              animations: panel.getAnimations().length,
              contentGap: paneRect.width - contentRect.width,
              mainVisible: mainRect.width > 0,
              rightGap: contentRect.right - mainRect.right,
            });
          }
          return frames;
        }, id);
        expect(frames.length).toBeGreaterThan(0);
        for (const frame of frames) {
          expect(frame.animations).toBe(0);
          expect(frame.full).toBe(id === fullId || otherLayout === "full");
          expect(frame.hidden).toBe(id === otherId && otherLayout === "closed");
          if (frame.full) {
            expect(frame.contentGap).toBeCloseTo(2, 1);
            expect(frame.mainVisible).toBe(id === fullId);
            if (id === fullId) expect(frame.rightGap).toBeCloseTo(0, 1);
          }
        }
        if (id === fullId)
          await expect(page.getByLabel("消息", { exact: true })).toHaveText("Keep this draft");
      }
    }
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("right pane slides with stable content in both layouts and resizes without lag", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-pane-motion-"));
  let app: Awaited<ReturnType<typeof launchDesktop>>;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const panel = page.locator(".right-pane");
    await expect(page.getByTestId("right-sidebar-toggle")).toBeVisible();
    await expect(page.locator(".right-pane-content")).toBeAttached();
    for (const width of [1200, 900]) {
      await app.evaluate(
        ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 800),
        width,
      );
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
      // Let Chromium deliver the native resize event before starting a transition it would cancel.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      for (const opening of [true, false]) {
        const middle = await page.evaluate(async () => {
          const toggle = document.querySelector<HTMLButtonElement>('[data-testid="right-sidebar-toggle"]');
          const panel = document.querySelector<HTMLElement>(".right-pane");
          const content = document.querySelector<HTMLElement>(".right-pane-content");
          const header = document.querySelector(".topbar");
          if (!toggle || !panel || !content || !header) throw Error("Missing pane controls");
          toggle.click();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const animations = [...panel.getAnimations(), ...header.getAnimations()];
          const layoutTransitions = panel
            .getAnimations()
            .filter(
              (animation) =>
                animation instanceof CSSTransition &&
                ["width", "margin-right"].includes(animation.transitionProperty),
            );
          for (const animation of animations) {
            animation.pause();
            animation.currentTime = 100;
          }
          const measured = {
            layoutTransitions: layoutTransitions.length,
            width: panel.getBoundingClientRect().width,
            headerMargin: Number.parseFloat(getComputedStyle(header).marginRight),
            target: Number.parseFloat(getComputedStyle(panel).getPropertyValue("--right-pane-width")),
            contentWidth: content.getBoundingClientRect().width,
            inert: panel.inert,
          };
          for (const animation of animations) animation.play();
          await Promise.allSettled(animations.map((animation) => animation.finished));
          return measured;
        });
        expect(middle.layoutTransitions).toBe(2);
        expect(middle.width).toBeGreaterThan(0);
        expect(middle.width).toBeLessThan(middle.target);
        expect(middle.headerMargin).toBeCloseTo(width === 900 ? middle.width : 0, 1);
        expect(middle.contentWidth).toBeCloseTo(middle.target - 2, 1);
        expect(middle.inert).toBe(!opening);
      }
      await expect(panel).toBeHidden();
    }
    await page.getByLabel("展开右侧栏", { exact: true }).click();
    // The resize handle moves during opening; measure it only after the transition finishes.
    await expect(panel).not.toHaveAttribute("data-animating", "true");
    const handle = page.getByRole("separator", { name: "右侧栏宽度", exact: true });
    const box = await handle.boundingBox();
    if (!box) throw Error("Missing pane resize handle");
    await page.mouse.move(box.x + 2, box.y + 100);
    await page.mouse.down();
    await expect(panel).toHaveAttribute("data-resizing", "true");
    await expect(panel).not.toHaveAttribute("data-animating", "true");
    await page.mouse.move(box.x - 60, box.y + 100);
    await expect(panel).toHaveCSS("transition-duration", "0s");
    await expect
      .poll(() =>
        panel.evaluate(
          (el) =>
            el.getBoundingClientRect().width -
            Number.parseFloat(getComputedStyle(el).getPropertyValue("--right-pane-width")),
        ),
      )
      .toBeCloseTo(0, 1);
    await page.mouse.up();
    await expect(panel).not.toHaveAttribute("data-resizing", "true");
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 800));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1200);
    expect(
      await panel.evaluate((el) =>
        el
          .getAnimations()
          .some(
            (animation) => animation instanceof CSSTransition && animation.transitionProperty === "width",
          ),
      ),
    ).toBe(false);
    // A fast reversal must finish open and keep its launcher mounted.
    await page.evaluate(async () => {
      const toggle = document.querySelector<HTMLButtonElement>('[data-testid="right-sidebar-toggle"]');
      toggle?.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
      toggle?.click();
    });
    await expect(page.locator(".pane-empty-launcher")).toBeVisible();
    await expect(panel).not.toHaveAttribute("data-animating", "true");
    await expect(panel).not.toHaveAttribute("hidden");
    await expect(panel).not.toHaveAttribute("inert");
    // Keyboard resizing during an opening transition must immediately cancel the tween.
    await page.getByLabel("收起右侧栏", { exact: true }).click();
    await expect(panel).toBeHidden();
    const keyboardResize = await page.evaluate(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="right-sidebar-toggle"]')?.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      document
        .querySelector(".right-resizer")
        ?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const panel = document.querySelector<HTMLElement>(".right-pane");
      if (!panel) throw Error("Missing pane");
      return {
        animating: panel.hasAttribute("data-animating"),
        width: panel.getBoundingClientRect().width,
        target: Number.parseFloat(getComputedStyle(panel).getPropertyValue("--right-pane-width")),
      };
    });
    expect(keyboardResize.animating).toBe(false);
    expect(keyboardResize.width).toBeCloseTo(keyboardResize.target, 1);
    // A native resize also cancels an in-flight opening rather than chasing the viewport.
    await page.getByLabel("收起右侧栏", { exact: true }).click();
    await expect(panel).toBeHidden();
    await page.evaluate(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="right-sidebar-toggle"]')?.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      window.dispatchEvent(new Event("resize"));
    });
    await expect(panel).not.toHaveAttribute("data-animating", "true");
    expect(
      await panel.evaluate((el) =>
        el
          .getAnimations()
          .some(
            (animation) => animation instanceof CSSTransition && animation.transitionProperty === "width",
          ),
      ),
    ).toBe(false);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByLabel("收起右侧栏", { exact: true }).click();
    await expect(panel).toBeHidden();
    await page.getByLabel("展开右侧栏", { exact: true }).click();
    await expect(panel).toHaveCSS("transition-duration", "0s");
    await expect(panel).toBeVisible();
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});
