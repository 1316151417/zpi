import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import sharp from "sharp";
import { chunk, deferred, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";
import { writeVisualizations } from "../helpers/visualizations.ts";

async function startConversation(page: Page) {
  await page.getByRole("button", { name: "添加项目", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "选择项目", exact: true })).toHaveText("project");
  await page.getByLabel("消息", { exact: true }).fill("展示交互式曲线");
  await page.getByLabel("发送", { exact: true }).click();
}

async function checkResize(app: ElectronApplication, page: Page, multiple: boolean) {
  const area = page.locator("main .conversation");
  const sample = () =>
    area.evaluate(async (el) => {
      // Include the ResizeObserver update that aligns the sibling composer before paint.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const text = el.querySelector(".assistant-message-row > .answer")?.getBoundingClientRect();
      const frame = el.querySelector(".visualization-card iframe")?.getBoundingClientRect();
      const column = el.querySelector(".conversation-inner")?.getBoundingClientRect();
      const dock = document.querySelector(".composer-container")?.getBoundingClientRect();
      if (!text || !frame || !column || !dock) throw new Error("Missing conversation layout");
      return {
        width: el.clientWidth,
        left: text.left,
        text: text.width,
        frame: frame.width,
        cardLeft: frame.left,
        inset: text.left - el.getBoundingClientRect().left,
        dockOffset: dock.left - column.left,
        dockWidthDelta: dock.width - column.width,
        scroll: el.scrollLeft,
      };
    });
  for (const classic of [false, true]) {
    const style = classic
      ? await page.addStyleTag({ content: "main .conversation { scrollbar-color: auto; }" })
      : undefined;
    const outside = await area.evaluate((el) => innerWidth - el.clientWidth);
    // Cross the rail and narrow turn padding in both directions.
    const widths = [897, 896, 865, 864, 863, 846, 817, 816, 815, 784, 783, 448, 447, 432, 431];
    let previous: Awaited<ReturnType<typeof sample>> | undefined;
    for (const width of [...widths, ...widths.toReversed().slice(1)]) {
      await app.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size, 800),
        outside + width,
      );
      await page.waitForFunction((size) => innerWidth === size, outside + width);
      const current = await sample();
      expect(current.width).toBe(width);
      expect(current.cardLeft + 5).toBe(current.left);
      expect(current.frame - 10).toBe(current.text);
      expect(current.dockOffset).toBe(0);
      expect(current.dockWidthDelta).toBe(0);
      expect(current.scroll).toBe(0);
      if (multiple && width >= 864) expect(current.inset).toBeGreaterThanOrEqual(48);
      if (previous) {
        // Neither the left edge nor the widths may jump or reverse direction.
        const delta = width - previous.width;
        for (const key of ["left", "text", "frame"] as const) {
          const change = current[key] - previous[key];
          const label = `${key} at ${previous.width} → ${width}, multiple=${multiple}, classic=${classic}`;
          expect(change, label).toBeGreaterThanOrEqual(Math.min(0, delta));
          expect(change, label).toBeLessThanOrEqual(Math.max(0, delta));
        }
      }
      previous = current;
    }
    await style?.evaluate((element) => element.parentNode?.removeChild(element));
  }
}

test("resizing keeps prose, widgets and the composer aligned across the navigator threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-widget-resize-"));
  const project = join(dir, "project");
  await mkdir(project);
  let marker = "";
  const server = await fakeServer((body, response, index) => {
    if (index === 0) {
      marker = writeVisualizations(body, response, [
        '<button>切换示例</button><div style="height:600px"></div>',
      ])[0].marker;
      return;
    }
    send(
      response,
      chunk({ content: "检查正文换行和卡片位置。".repeat(10) + (index === 1 ? `\n${marker}` : "") }),
    );
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    const page = await app.firstWindow();
    await page.evaluate(() => window.zpi.updatePreferences({ sidebarWidth: 344 }));
    await page.reload();
    await startConversation(page);
    const runs = page.getByTestId("run");
    await expect(runs.first()).toHaveAttribute("data-status", "completed");
    const card = page.getByTestId("visualization-card");
    await expect(card.frameLocator("iframe").getByRole("button")).toBeEnabled();
    await checkResize(app, page, false);
    const input = page.getByLabel("消息", { exact: true });
    await input.fill("再来一段正文，启用多轮导航。");
    await input.press("Enter");
    await expect(runs).toHaveCount(2);
    await expect(runs.last()).toHaveAttribute("data-status", "completed");
    await checkResize(app, page, true);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("keeps a streamed card interactive through later prose and completion, then restores it on restart and fork", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-"));
  const project = join(dir, "project");
  await mkdir(project);
  const finishMarker = deferred();
  const continueReply = deferred();
  const finishReply = deferred();
  const html =
    "<style>#layout [hidden]{display:none}#layout .details{display:grid;min-height:160px}</style>" +
    '<section id="layout"><svg width="160" height="36" aria-label="模块依赖">' +
    '<text x="4" y="22">web</text><path d="M38 18H90l-6 -4m6 4l-6 4" fill="none" stroke="currentColor"/>' +
    '<text x="96" y="22">service</text></svg>' +
    '<aside class="details" hidden>详情</aside><p id="first">第一段</p>' +
    '<form class="card viz-row" id="unit-form" action="/unused"><label>输入<input class="form-control" value="0"></label>' +
    '<button type="button" id="change" formaction="/unused">增加</button><output id="value">0</output></form>' +
    '<div id="source"></div><template id="snippet"><code>2 &lt; 3</code></template>' +
    '<p id="second">第二段</p></section><script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>' +
    '<script>document.getElementById("change").onclick = () => {' +
    'document.getElementById("value").textContent = String(d3.sum([1, 2]));' +
    'document.getElementById("source").replaceChildren(document.getElementById("snippet").content.cloneNode(true));};</script>';
  let file: ReturnType<typeof writeVisualizations>[number] = { path: "", marker: "" };
  const server = await fakeServer(async (body, response, index) => {
    if (index === 0) {
      send(response, chunk({ content: "先展示默认参数。" }));
      [file] = writeVisualizations(body, response, [html]);
      return;
    }
    send(response, chunk({ content: `图表引言。\n\n${file.marker.slice(0, -5)}` }));
    await finishMarker.promise;
    send(response, chunk({ content: file.marker.slice(-5) }));
    await continueReply.promise;
    send(response, chunk({ content: "\n\n图表完成。" }));
    await finishReply.promise;
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    let page = await app.firstWindow();
    await startConversation(page);
    let card = page.getByTestId("visualization-card");
    let widget = card.frameLocator("iframe");
    const run = page.getByTestId("run");
    const answers = run.locator(".assistant-message-row > .answer");
    await expect(answers).toHaveText("图表引言。");
    await expect(card).toHaveCount(0);
    expect(await readFile(file.path, "utf8")).toBe(html);
    finishMarker.resolve();
    const frame = card.locator("iframe");
    await expect(widget.locator("#value")).toHaveText("0");
    await expect(widget.locator("main")).toHaveJSProperty("inert", false);
    await widget.getByRole("button", { name: "增加" }).click();
    await expect(widget.locator("#value")).toHaveText("3");
    continueReply.resolve();
    await expect(answers).toHaveText(["图表引言。", "图表完成。"]);
    await expect(run).toHaveAttribute("data-status", "running");
    await expect(widget.locator("#value")).toHaveText("3");
    const readOrder = () =>
      run
        .locator(".assistant-message-row > :is(.answer,.visualization-card)")
        .evaluateAll((nodes) =>
          nodes.map((node) => (node.classList.contains("answer") ? node.textContent : "卡片")),
        );
    finishReply.resolve();
    await expect(run).toHaveAttribute("data-status", "completed");
    await expect(widget.locator("#value")).toHaveText("3");
    await expect(widget.locator("#first")).toHaveText("第一段");
    await expect(widget.locator("#second")).toHaveText("第二段");
    await expect(widget.locator('svg[aria-label="模块依赖"] path')).toBeVisible();
    const details = widget.getByText("详情", { exact: true });
    await expect(details).toBeAttached();
    await expect(widget.locator("html")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(run.locator(".changed-files")).toHaveCount(0);
    await expect(run.getByText("先展示默认参数。")).toBeHidden();
    await run.getByTestId("progress").click();
    await expect(run.getByTestId("process")).toContainText("先展示默认参数。");
    await expect.poll(readOrder).toEqual(["图表引言。", "卡片", "图表完成。"]);
    await run.getByTestId("progress").click();
    await expect(widget.locator("#source code")).toHaveText("2 < 3");
    await expect(details).toBeHidden();
    await expect(card).toHaveCSS("border-top-width", "0px");
    await expect(card).toHaveText("");
    const collapsedHeight = (await frame.boundingBox())?.height;
    if (collapsedHeight === undefined) throw new Error("Expected a visible widget frame");
    await details.evaluate((element) => {
      element.removeAttribute("hidden");
    });
    await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeGreaterThan(collapsedHeight);
    await details.evaluate((element) => {
      element.setAttribute("hidden", "");
    });
    await expect.poll(async () => (await frame.boundingBox())?.height).toBe(collapsedHeight);
    const storedCards = async () =>
      (await readdir(join(dir, "visualizations"), { recursive: true })).filter((file) =>
        file.endsWith(".html"),
      );
    await expect.poll(storedCards).toHaveLength(1);
    expect(await readdir(project)).toEqual([]);
    await app.close();
    app = await launchDesktop({ dir, project, url: server.url });
    page = await app.firstWindow();
    card = page.getByTestId("visualization-card");
    widget = card.frameLocator("iframe");
    await expect(widget.locator("#value")).toHaveText("0");
    await expect
      .poll(async () => {
        await widget.getByRole("button", { name: "增加" }).click();
        return widget.locator("#value").textContent();
      })
      .toBe("3");
    await expect(page.locator(".assistant-message-row > .answer")).toHaveText(["图表引言。", "图表完成。"]);
    await page
      .getByLabel("消息", { exact: true })
      .press(`${process.platform === "darwin" ? "Meta" : "Control"}+f`);
    const search = page.getByRole("dialog", { name: "在任务中查找" }).getByRole("textbox");
    await search.fill("默认参数");
    await expect(page.getByTestId("process").locator(".process-text")).toHaveText("先展示默认参数。");
    await search.press("Escape");
    await expect(widget.locator("#value")).toHaveText("3");
    expect(await storedCards()).toHaveLength(1);
    expect(server.requests).toHaveLength(2);
    await page.getByRole("button", { name: "分叉", exact: true }).click();
    await expect(page.getByText("从对话中派生", { exact: true })).toBeVisible();
    await expect(page.getByTestId("visualization-card").frameLocator("iframe").locator("#value")).toHaveText(
      "0",
    );
    const fork = page.getByTestId("visualization-card").frameLocator("iframe");
    await fork.getByRole("button", { name: "增加" }).click();
    await expect(fork.locator("#value")).toHaveText("3");
    expect(await storedCards()).toHaveLength(1);
  } finally {
    finishMarker.resolve();
    continueReply.resolve();
    finishReply.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("renders two files in reference order and opens saved sources on user activation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-links-"));
  const project = join(dir, "project");
  await mkdir(project);
  const finish = deferred();
  const sources =
    '<a href="https://example.com/first" target="_blank"><span>官方来源</span></a> ' +
    '<a href="https://example.com/second">第二来源</a> ' +
    '<a href="file:///tmp/example">本地文件</a>';
  const keypad =
    '<section class="card"><input class="form-control" aria-label="算式"><output class="viz-stat-value">0</output>' +
    '<div class="viz-row"><button class="btn">7</button><button class="btn">8</button>' +
    '<button class="btn">9</button><button class="btn btn-primary">=</button></div></section>';
  let markers = "";
  const server = await fakeServer(async (body, response, index) => {
    if (index === 0) {
      markers = writeVisualizations(body, response, [keypad, sources], ["计算器", "新闻海报"])
        .reverse()
        .map(({ marker }) => marker)
        .join("\n");
      return;
    }
    send(response, chunk({ content: markers }));
    await finish.promise;
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      Object.assign(globalThis, { widgetExternalUrls: opened });
      shell.openExternal = async (url) => {
        opened.push(url);
      };
    });
    const readOpened = () =>
      app?.evaluate(
        () => (globalThis as typeof globalThis & { widgetExternalUrls: string[] }).widgetExternalUrls,
      );
    const page = await app.firstWindow();
    await startConversation(page);
    const run = page.getByTestId("run");
    const cards = run.getByTestId("visualization-card");
    const news = cards.nth(0).frameLocator("iframe");
    const calculator = cards.nth(1).frameLocator("iframe");
    await expect(cards).toHaveCount(2);
    await expect(run.locator(".chat-loading-spinner")).toHaveCount(1);
    await expect(cards.locator("iframe")).toHaveCount(2);
    await expect(news.locator("main")).toHaveJSProperty("inert", false);
    await expect(calculator.locator("main")).toHaveJSProperty("inert", false);
    finish.resolve();
    await expect(run).toHaveAttribute("data-status", "completed");
    await expect(cards.getByRole("status")).toHaveCount(0);
    await expect(cards.nth(0)).toHaveAccessibleName("新闻海报");
    await expect(cards.nth(1)).toHaveAccessibleName("计算器");
    await expect(cards.nth(1)).toHaveCSS("border-top-width", "0px");
    await expect(calculator.locator(".card")).toHaveCSS("border-top-width", "1px");
    await expect(calculator.locator("button").first()).toHaveText("7");
    await expect(calculator.locator(".viz-row")).toHaveCSS("display", "flex");
    await expect(calculator.getByRole("button", { includeHidden: true })).toHaveCount(4);
    expect(await readOpened()).toEqual([]);
    const result = calculator.locator("output");
    await result.evaluate((element) => {
      element.textContent = "2.666666666666667";
    });
    await expect
      .poll(() =>
        result.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getClientRects().length === 1 && element.scrollWidth <= element.clientWidth;
        }),
      )
      .toBe(true);
    await news.getByRole("link", { name: "官方来源" }).evaluate((link: HTMLAnchorElement) => link.click());
    await news.getByRole("link", { name: "本地文件" }).click();
    await news.getByText("官方来源").click();
    await news.getByRole("link", { name: "第二来源" }).press("Enter");
    await expect.poll(readOpened).toEqual(["https://example.com/first", "https://example.com/second"]);
    await expect(news.getByText("官方来源")).toBeVisible();
    const artifacts = await readdir(join(dir, "visualizations"), { recursive: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    expect(artifacts.filter((path) => path.endsWith(".html"))).toHaveLength(2);
  } finally {
    finish.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("a side chat widget clears its unread dot on real input and offers image copy at either size", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-widget-image-"));
  const project = join(dir, "project");
  await mkdir(project);
  const webp = await sharp({ create: { width: 76, height: 94, channels: 3, background: "blue" } })
    .webp()
    .toBuffer();
  const html = `<button type="button" class="btn viz-tile"><span><img width="76" alt="原图" src="data:image/webp;base64,${webp.toString("base64")}"></span></button>
    <p>说明</p><script>const image = document.querySelector('img');
    image.closest('button').onclick = () => { image.width = image.width === 76 ? 152 : 76; };</script>`;
  const finish = deferred();
  let marker = "";
  const server = await fakeServer(async (body, response, index) => {
    if (index === 1) {
      marker = writeVisualizations(body, response, [html])[0].marker;
      return;
    }
    if (index === 2) {
      send(response, chunk({ content: marker }));
      await finish.promise;
    } else send(response, chunk({ content: "完成" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    const desktop = await launchDesktop({ dir, project, url: server.url });
    app = desktop;
    const page = await desktop.firstWindow();
    await startConversation(page);
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    // The isolated window starts unfocused. Acknowledge the parent's own reply first.
    await page.locator("main .answer").click();
    const dot = '[data-unread-indicator="true"]';
    const parentDot = page.locator(".sidebar").locator(dot);
    await expect(parentDot).toHaveCount(0);
    await page.getByLabel("展开右侧栏", { exact: true }).click();
    await page
      .locator(".pane-empty-launcher:visible")
      .getByRole("button", { name: "辅助对话", exact: true })
      .click();
    const side = page.getByRole("region", { name: "辅助对话", exact: true });
    const editor = side.getByLabel("消息", { exact: true });
    await editor.fill("展示图片");
    await editor.press("Enter");
    const frame = side.getByTestId("visualization-card").frameLocator("iframe");
    const image = frame.getByRole("img", { name: "原图" });
    await expect(image).toBeVisible();
    await page.evaluate(() => window.zpi.setVisibleSideChat(null));
    finish.resolve();
    const tabDot = page.getByRole("tab", { name: "辅助对话 1", exact: true }).locator(dot);
    await expect(tabDot).toBeVisible();
    await expect(parentDot).toBeVisible();
    await image.evaluate((el) => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      window.parent.postMessage({ type: "zpi:widget:interaction" }, "*");
    });
    await expect(tabDot).toBeVisible();
    await image.click();
    await expect(image).toHaveJSProperty("width", 152);
    await expect(tabDot).toHaveCount(0);
    await expect(parentDot).toHaveCount(0);
    const childId = await side.getAttribute("data-side-chat-session");
    if (!childId) throw new Error("Missing side chat ID");
    const snapshot = await page.evaluate((id) => window.zpi.getSessionSnapshot(id), childId);
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    expect(snapshot.value.session.unreadAt).toBeUndefined();

    // Stop at the OS clipboard, after decoding the actual WebP and creating the native bitmap.
    type CopyLog = { copied: { width: number; height: number }[] };
    await desktop.evaluate(({ BrowserWindow, Menu, clipboard }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const contents = window.webContents;
      const copied: CopyLog["copied"] = [];
      Object.assign(globalThis, { copied });
      clipboard.writeImage = (image) => {
        copied.push(image.getSize());
      };
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function (options) {
        const [item] = this.items;
        if (options?.window !== window || this.items.length !== 1 || item.label !== "复制图片")
          return popup.call(this, options);
        item.click({}, window, contents);
      };
    });
    const copied = () => desktop.evaluate(() => (globalThis as typeof globalThis & CopyLog).copied);
    await frame.getByText("说明").click({ button: "right" });
    for (const [index, width] of [152, 76].entries()) {
      await expect(image).toHaveJSProperty("width", width);
      await image.click({ button: "right" });
      await expect.poll(copied).toEqual(Array(index + 1).fill({ width: 76, height: 94 }));
      await image.click();
    }
  } finally {
    finish.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
