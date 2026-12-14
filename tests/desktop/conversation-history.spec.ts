import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { chunk, deferred, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { select } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";
import { seedHistory } from "../history-fixture.ts";

test("windows long history while preserving streaming, find, selection and reading anchors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-history-window-"));
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  const seed = seedHistory(dir, cwd, 60);
  const release = deferred();
  const server = await fakeServer(async (_, response) => {
    send(response, chunk({ content: "运行中正文\n\n".repeat(40) }));
    await release.promise;
    send(response, chunk({ content: "后续正文\n\n".repeat(40) }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: server.url });
    let page = await app.firstWindow();
    await expect(page.locator('[data-run-id="run-59"]')).toBeAttached();
    await page.addInitScript(
      (id) =>
        localStorage.setItem(
          `zpi.reading.${id}`,
          JSON.stringify({
            following: false,
            cursor: 0,
            top: 0,
            runId: "run-0",
            offset: 0,
          }),
        ),
      seed.id,
    );
    await page.reload();
    const area = () => page.locator(".conversation");
    const turn = (id: string) => page.locator(`[data-run-id="${id}"]`);
    await expect(page.locator("[data-history-run]")).toHaveCount(60);
    await expect(turn("run-0")).toBeInViewport();
    await expect.poll(() => page.getByTestId("run").count()).toBeLessThan(30);
    await page.getByLabel("消息", { exact: true }).fill("继续长会话");
    await page.getByLabel("发送", { exact: true }).click();
    await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "running");
    await expect(page.getByTestId("run").last().locator(".answer")).toContainText("运行中正文");
    const jump = async (runId: string) => {
      await page.evaluate(
        ({ sessionId, runId }) =>
          window.dispatchEvent(
            new CustomEvent("zpi:scroll-to-run", {
              detail: { sessionId, runId },
            }),
          ),
        { sessionId: seed.id, runId },
      );
      await expect(turn(runId)).toBeInViewport();
    };
    await jump("run-30");
    const before = (await turn("run-30").boundingBox())?.y;
    release.resolve();
    await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "completed");
    await expect
      .poll(async () => Math.abs(((await turn("run-30").boundingBox())?.y ?? 0) - (before ?? 0)))
      .toBeLessThan(4);
    await jump("run-0");
    await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+f`);
    const find = page.getByRole("dialog", { name: "在任务中查找" }).getByRole("textbox");
    await find.fill("最终回复 17");
    await expect(page.getByRole("dialog", { name: "在任务中查找" }).getByRole("status")).toHaveText("1/1");
    await expect(turn("run-17").locator(".answer")).toBeInViewport();
    await find.press("Escape");
    await expect.poll(() => page.getByTestId("run").count()).toBeLessThan(30);
    const selected = await turn("run-17")
      .locator(".answer")
      .evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        document.getSelection()?.removeAllRanges();
        document.getSelection()?.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return document.getSelection()?.toString();
      });
    await jump("run-0");
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected);
    await expect(turn("run-17")).toHaveCount(1);
    await page.evaluate(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await expect(turn("run-17")).toHaveCount(0);
    await jump("run-30");
    await expect
      .poll(() =>
        page.evaluate(
          (id) => JSON.parse(localStorage.getItem(`zpi.reading.${id}`) ?? "null")?.runId,
          seed.id,
        ),
      )
      .toBe("run-30");
    const savedTop = ((await turn("run-30").boundingBox())?.y ?? 0) - ((await area().boundingBox())?.y ?? 0);
    await app.close();
    app = await launchDesktop({ dir, url: server.url });
    page = await app.firstWindow();
    await expect(turn("run-30")).toBeInViewport();
    await expect
      .poll(async () =>
        Math.abs(
          ((await turn("run-30").boundingBox())?.y ?? 0) - ((await area().boundingBox())?.y ?? 0) - savedTop,
        ),
      )
      .toBeLessThan(4);
    await expect.poll(() => page.getByTestId("run").count()).toBeLessThanOrEqual(40);
    await expect(page.locator('[data-history-run="run-0"]')).toHaveAttribute("data-history-mounted", "false");
  } finally {
    release.resolve();
    await runCleanup([server.close, () => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

test("prepending history preserves its anchor from the first page through sixty turns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-history-prepend-window-"));
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  seedHistory(dir, cwd, 60);
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, url: "" });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 700, height: 800 });
    await expect(page.locator("[data-history-run]")).toHaveCount(10);
    await expect(page.locator('[data-history-run="run-50"]')).toHaveAttribute(
      "data-history-mounted",
      "false",
    );
    for (let loaded = 10; loaded < 60; loaded += 10) {
      await page.locator(".conversation").evaluate((root) => {
        root.scrollTop = 260;
      });
      await expect(page.locator(`[data-run-id="run-${60 - loaded}"]`)).toBeAttached();
      const anchorId = `run-${60 - loaded + 1}`;
      const before = await page.locator(".conversation").evaluate((root, id) => {
        root.scrollTop = 80;
        const anchor = root.querySelector(`[data-history-run="${id}"]`);
        if (!anchor) throw new Error("Missing loaded history anchor");
        return anchor.getBoundingClientRect().y;
      }, anchorId);
      await expect(page.locator("[data-history-run]")).toHaveCount(loaded + 10);
      await expect
        .poll(
          () =>
            page
              .locator(`[data-history-run="${anchorId}"]`)
              .evaluate((node) => node.getBoundingClientRect().y),
          { message: `Anchor after loading ${loaded + 10} runs` },
        )
        .toBeCloseTo(before, 0);
    }
    await expect.poll(() => page.getByTestId("run").count()).toBeLessThan(30);
  } finally {
    await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
  }
});

for (const count of [40, 300]) {
  test(`rapid scrolling and task switches keep rich history visible (${count} turns)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "zpi-history-scroll-"));
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    const other = seedHistory(dir, cwd, 3, { updatedAt: Date.now() - 1000 });
    const session = seedHistory(dir, cwd, count, {
      answer: (i) =>
        `## 回复 ${i}\n\n` +
        `${"随宽度换行的内容。".repeat((i % 4) + 1)}\n\n| 测试列 | 数值 |\n|---|---|\n| 测试 | 100% |\n\n`.repeat(
          (i % 3) + 1,
        ),
    });
    let app: ElectronApplication | undefined;
    try {
      app = await launchDesktop({ dir, url: "", windowWidth: 1280 });
      const page = await app.firstWindow();
      const area = page.locator(`.main .conversation[data-reading-session="${session.id}"]`);
      await expect(page.getByRole("navigation", { name: "对话问题导航" })).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(area.locator(`[data-run-id="run-${count - 1}"]`)).toBeInViewport();
      await expect(area.locator('[data-history-run="run-0"] .answer')).toHaveCount(0);
      await area.dispatchEvent("wheel", { deltaY: -1 });
      const empty = await area.evaluate(async (root) => {
        const empty: number[] = [];
        const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        await frame();
        // Sample immediately on the next frame, before waiting for intersection callbacks to catch up.
        for (const delta of [
          -710, -710, -710, -710, 0.12, 0.8, 0.28, 0.92, 0.07, 0.55, 0.25, 0.78, 0.4, 0.64,
        ]) {
          root.scrollTop =
            delta < 0 ? root.scrollTop + delta : (root.scrollHeight - root.clientHeight) * delta;
          await frame();
          const viewport = root.getBoundingClientRect();
          const visible = Array.from(root.querySelectorAll("[data-run-id]")).some((node) => {
            const rect = node.getBoundingClientRect();
            return rect.bottom > viewport.top && rect.top < viewport.bottom;
          });
          if (!visible) empty.push(delta);
        }
        return empty;
      });
      expect(empty).toEqual([]);
      const anchor = await area.evaluate(async (root) => {
        for (let i = 0; i < 6; i++)
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const top = root.getBoundingClientRect().top;
        const row = Array.from(root.querySelectorAll<HTMLElement>('[data-history-mounted="true"]')).find(
          (node) => node.getBoundingClientRect().bottom > top,
        );
        if (!row?.dataset.historyRun) throw Error("Missing reading anchor");
        return { id: row.dataset.historyRun, y: row.getBoundingClientRect().top - top };
      });
      const open = async (id: string) => {
        await select(page, id);
        await expect(page.locator(`.main .conversation[data-reading-session="${id}"]`)).toBeVisible();
      };
      await open(other.id);
      await open(session.id);
      const offsets = await area.evaluate(async (root, id) => {
        const offsets: number[] = [];
        for (let i = 0; i < 10; i++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const row = root.querySelector(`[data-run-id="${id}"]`);
          if (!row) throw Error("Lost reading anchor");
          offsets.push(row.getBoundingClientRect().top - root.getBoundingClientRect().top);
        }
        return offsets;
      }, anchor.id);
      expect(Math.max(...offsets.map((offset) => Math.abs(offset - anchor.y)))).toBeLessThan(1);
    } finally {
      await runCleanup([() => rm(dir, { recursive: true, force: true }), () => app?.close()]);
    }
  });
}
