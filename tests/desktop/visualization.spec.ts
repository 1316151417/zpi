import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import sharp from "sharp";
import { chunk, deferred, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

function startWidget(response: ServerResponse, html: string) {
  send(
    response,
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "visualization-example",
          type: "function",
          function: {
            name: "show_widget",
            arguments: `{"title":"曲线示例","widget_code":"${JSON.stringify(html).slice(1, -1)}`,
          },
        },
      ],
    }),
  );
}
function addWidget(response: ServerResponse, source: string) {
  send(response, chunk({ tool_calls: [{ index: 0, function: { arguments: source } }] }));
}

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
    // Cross the rail, widget cap and narrow turn padding in both directions.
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
      expect(current.cardLeft).toBe(current.left);
      expect(current.frame).toBe(Math.min(current.text, 736));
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
  const server = await fakeServer((_, response, index) => {
    if (index === 0) {
      send(response, chunk({ content: "下面的交互卡片会跟随正文调整宽度。" }));
      startWidget(response, '<button>切换示例</button><div style="height:600px"></div>');
      addWidget(response, '"}');
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "检查正文换行和卡片位置。".repeat(10) }));
      done(response);
    }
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

test("streams an inert widget, folds progress and restores the interactive card from history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-"));
  const project = join(dir, "project");
  await mkdir(project);
  const sendStyle = deferred();
  const sendDiagram = deferred();
  const secondChunk = deferred();
  const finalize = deferred();
  const finishReply = deferred();
  const style =
    "<style>#layout [hidden]{display:none}#layout .details{display:grid;min-height:160px}</style>";
  const first =
    style +
    '<section id="layout"><svg width="160" height="36" aria-label="模块依赖">' +
    '<text x="4" y="22">web</text><path d="M38 18H90l-6 -4m6 4l-6 4" fill="none" stroke="currentColor"/>' +
    '<text x="96" y="22">service</text></svg>' +
    '<aside class="details" hidden>详情</aside><p id="first">第一段</p>' +
    '<form class="card viz-row" id="unit-form" action="/unused"><label>输入<input class="form-control" value="0"></label>' +
    '<button type="button" id="change" formaction="/unused">增加</button><output id="value">0</output></form>' +
    '<div id="source"></div><template id="snippet"><';
  const tail =
    "code>2 &lt; 3</code></template>" +
    '<p id="second">第二段</p></section><script src="zpi-widget://runtime/d3-7.9.0.min.js"></script>' +
    '<script>document.getElementById("change").onclick = () => {' +
    'document.getElementById("value").textContent = String(d3.sum([1, 2]));' +
    'document.getElementById("source").replaceChildren(document.getElementById("snippet").content.cloneNode(true));};</script>';
  const server = await fakeServer(async (_, response, index) => {
    if (index === 0) {
      send(response, chunk({ content: "先展示默认参数。" }));
      startWidget(response, "<");
      await sendStyle.promise;
      addWidget(response, style.slice(1));
      await sendDiagram.promise;
      addWidget(response, JSON.stringify(first.slice(style.length)).slice(1, -1));
      await secondChunk.promise;
      addWidget(response, JSON.stringify(tail).slice(1, -1));
      await finalize.promise;
      addWidget(response, '"}');
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "图表" }));
      await finishReply.promise;
      send(response, chunk({ content: "完成。" }));
      done(response);
    }
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    let page = await app.firstWindow();
    await startConversation(page);
    let card = page.getByTestId("visualization-card");
    let widget = card.frameLocator("iframe");
    const latestDraftHtml = async () => {
      const directory = join(dir, "visualizations");
      const files = await readdir(directory, { recursive: true }).catch(() => []);
      const file = files.find((name) => name.endsWith(".draft.json"));
      return file && JSON.parse(await readFile(join(directory, file), "utf8"))[0]?.html;
    };
    await expect.poll(latestDraftHtml).toBe("<");
    await expect(card).toHaveCount(0);
    sendStyle.resolve();
    await expect.poll(latestDraftHtml).toBe(style);
    await expect(card).toHaveCount(0);
    sendDiagram.resolve();
    await expect(widget.locator("#first")).toHaveText("第一段");
    await expect(card.getByRole("status")).toHaveCount(0);
    const diagram = widget.locator('svg[aria-label="模块依赖"]');
    await expect(diagram.getByText("web", { exact: true })).toBeVisible();
    await expect(diagram.locator("path")).toBeVisible();
    await expect(diagram.getByText("service", { exact: true })).toBeVisible();
    const form = widget.locator("#unit-form");
    await expect(form).toHaveCSS("display", "flex");
    await expect(form).not.toHaveAttribute("action");
    await expect(form.locator("button")).not.toHaveAttribute("formaction");
    const run = page.getByTestId("run");
    const details = widget.getByText("详情", { exact: true });
    await expect(details).toBeAttached();
    await expect(details).toBeHidden();
    await expect(widget.locator("html")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const row = run.locator(".assistant-message-row");
    for (const width of [1104, 320]) {
      await row.evaluate((element, width) => {
        element.style.width = `${width}px`;
      }, width);
      await expect(card.locator("iframe")).toHaveCSS("width", `${Math.min(width, 736)}px`);
    }
    await row.evaluate((element) => {
      element.style.removeProperty("width");
    });
    const orderedOutput = run.locator(".assistant-message-row > :is(.answer, .visualization-card)");
    const readOrder = () =>
      orderedOutput.evaluateAll((nodes) =>
        nodes.map((node) => (node.matches(".visualization-card") ? "卡片" : node.textContent?.trim())),
      );
    await expect.poll(readOrder).toEqual(["卡片"]);
    await expect(run.getByTestId("progress")).toHaveAttribute("aria-expanded", "false");
    const spinner = run.getByRole("status", { name: "加载中" }).locator(".chat-loading-spinner");
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveCSS("animation-duration", "1s");
    expect(JSON.stringify(server.requests[0].messages)).toContain("<name>zpi-visualize</name>");
    await page.reload();
    await expect(widget.locator("#first")).toHaveText("第一段");
    expect(server.requests.length).toBe(1);
    secondChunk.resolve();
    await expect(widget.locator("#second")).toHaveText("第二段");
    await expect(widget.locator("main")).toHaveJSProperty("inert", true);
    await widget.locator("#change").click({ force: true });
    await expect(widget.locator("#value")).toHaveText("0");
    const frame = card.locator("iframe");
    await frame.evaluate((element) => {
      element.setAttribute("data-stream-frame", "original");
    });
    // A script-only chunk has no visible changes. A redundant morph would remove this marker.
    const scriptChunk = "<script>/* same preview */</script>";
    await widget.locator("#second").evaluate((element, suffix) => {
      element.setAttribute("data-preview-marker", "kept");
      window.addEventListener("message", function received(event: MessageEvent) {
        if (event.data?.type !== "zpi:widget:update" || !event.data.html.endsWith(suffix)) return;
        document.documentElement.setAttribute("data-preview-received", "true");
        window.removeEventListener("message", received);
      });
    }, scriptChunk);
    await frame.evaluate(
      (element, html) => {
        const frameWindow = (element as HTMLIFrameElement).contentWindow;
        frameWindow?.postMessage({ type: "zpi:widget:update", html, final: false }, "*");
      },
      first + tail + scriptChunk,
    );
    await expect(widget.locator("html")).toHaveAttribute("data-preview-received", "true");
    await expect(widget.locator("#second")).toHaveAttribute("data-preview-marker", "kept");
    const cardOffset = () =>
      card.evaluate((element) => {
        const turn = element.closest(".assistant-turn");
        if (!turn) throw new Error("Missing assistant turn");
        return element.getBoundingClientRect().top - turn.getBoundingClientRect().top;
      });
    const beforeCompletion = await cardOffset();
    finalize.resolve();
    await expect.poll(readOrder).toEqual(["卡片", "图表"]);
    await expect(spinner).toBeVisible();
    finishReply.resolve();
    await expect(run).toHaveAttribute("data-status", "completed");
    await expect(spinner).toHaveCount(0);
    await expect(card.getByRole("status")).toHaveCount(0);
    await expect.poll(readOrder).toEqual(["卡片", "图表完成。"]);
    await expect(frame).toHaveAttribute("data-stream-frame", "original");
    await expect(widget.locator("#second")).not.toHaveAttribute("data-preview-marker", "kept");
    expect(Math.abs((await cardOffset()) - beforeCompletion)).toBeLessThan(2);
    await expect(run.getByText("先展示默认参数。")).toBeHidden();
    await run.getByTestId("progress").click();
    await expect(run.getByTestId("process")).toContainText("先展示默认参数。");
    await expect.poll(readOrder).toEqual(["卡片", "图表完成。"]);
    await run.getByTestId("progress").click();
    await expect
      .poll(async () => {
        await widget.getByRole("button", { name: "增加" }).click();
        return widget.locator("#value").textContent();
      })
      .toBe("3");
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
      (await readdir(join(dir, "visualizations"), { recursive: true })).filter(
        (file) => file.endsWith(".html") || file.endsWith(".draft.json"),
      );
    await expect.poll(storedCards).toEqual([]);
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
    await expect(page.locator(".assistant-message-row > .answer")).toHaveText("图表完成。");
    await page
      .getByLabel("消息", { exact: true })
      .press(`${process.platform === "darwin" ? "Meta" : "Control"}+f`);
    const search = page.getByRole("dialog", { name: "在任务中查找" }).getByRole("textbox");
    await search.fill("默认参数");
    await expect(page.getByTestId("process").locator(".process-text")).toHaveText("先展示默认参数。");
    await search.press("Escape");
    await expect(widget.locator("#value")).toHaveText("3");
    expect(await storedCards()).toEqual([]);
    expect(server.requests).toHaveLength(2);
    await page.getByRole("button", { name: "分叉", exact: true }).click();
    await expect(page.getByText("从对话中派生", { exact: true })).toBeVisible();
    await expect(page.getByTestId("visualization-card").frameLocator("iframe").locator("#value")).toHaveText(
      "0",
    );
    const fork = page.getByTestId("visualization-card").frameLocator("iframe");
    await fork.getByRole("button", { name: "增加" }).click();
    await expect(fork.locator("#value")).toHaveText("3");
    expect(await storedCards()).toEqual([]);
  } finally {
    sendStyle.resolve();
    sendDiagram.resolve();
    secondChunk.resolve();
    finalize.resolve();
    finishReply.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("streams two cards in one turn and opens saved sources on user activation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-links-"));
  const project = join(dir, "project");
  await mkdir(project);
  const finish = deferred();
  const sources =
    '<a href="https://example.com/first" target="_blank"><span>官方来源</span></a> ' +
    '<a href="https://example.com/second">第二来源</a> ' +
    '<a href="file:///tmp/example">本地文件</a>';
  const keypad =
    '<section class="viz-calculator"><div class="viz-calculator-display"><input class="form-control" aria-label="算式"><output>0</output></div>' +
    '<div class="viz-calculator-keys"><button class="btn btn-block">7</button><button class="btn btn-block">8</button>' +
    '<button class="btn btn-block">9</button><button class="btn btn-block btn-primary">=</button></div></section>';
  const server = await fakeServer(async (_, response, index) => {
    if (index === 0) {
      send(
        response,
        chunk({
          tool_calls: [
            { title: "新闻海报", widget_code: sources },
            { title: "计算器", widget_code: keypad },
          ].map((input, index) => ({
            index,
            id: `widget-${index}`,
            type: "function",
            function: { name: "show_widget", arguments: JSON.stringify(input) },
          })),
        }),
      );
      await finish.promise;
      done(response, "tool_calls");
    } else done(response);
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
    await expect(cards.getByRole("status")).toHaveCount(0);
    await expect(cards.nth(0)).toHaveAccessibleName("新闻海报");
    await expect(cards.nth(1)).toHaveAccessibleName("计算器");
    await expect(cards.nth(1)).toHaveCSS("border-top-width", "0px");
    await expect(calculator.locator(".viz-calculator")).toHaveCSS("border-top-width", "1px");
    await expect(calculator.locator("button").first()).toHaveText("7");
    const keypadLayout = await calculator.locator(".viz-calculator-keys").evaluate((keys) => {
      const grid = keys.getBoundingClientRect();
      const key = keys.children[0].getBoundingClientRect();
      return {
        columns: getComputedStyle(keys).gridTemplateColumns.split(" ").length,
        width: grid.width,
        keyHeight: key.height,
        keySize: Number.parseFloat(getComputedStyle(keys.children[0]).fontSize),
      };
    });
    expect(keypadLayout.columns).toBe(4);
    expect(keypadLayout.width).toBeLessThanOrEqual(288);
    expect(keypadLayout.keyHeight).toBeGreaterThanOrEqual(40);
    const resultSize = await calculator
      .locator("output")
      .evaluate((result) => getComputedStyle(result).fontSize);
    expect(Number.parseFloat(resultSize)).toBeGreaterThan(keypadLayout.keySize);
    await expect(news.locator("main")).toHaveJSProperty("inert", true);
    await news.getByText("官方来源").click({ force: true });
    expect(await readOpened()).toEqual([]);

    finish.resolve();
    await expect(run).toHaveAttribute("data-status", "completed");
    await expect(cards.getByRole("status")).toHaveCount(0);
    await expect(cards).toHaveCount(2);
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
    expect(artifacts.filter((path) => path.endsWith(".html"))).toEqual([]);
  } finally {
    finish.resolve();
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

for (const exit of ["quit", "crash"] as const) {
  test(`restores an inert draft after ${exit} mid-stream`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-draft-"));
    const project = join(dir, "project");
    await mkdir(project);
    const stop = deferred();
    const server = await fakeServer(async (_, response) => {
      startWidget(
        response,
        '<p id="draft">最后保存的画面</p><script>document.getElementById("draft").textContent = "脚本已执行";</script>',
      );
      await stop.promise;
      done(response);
    });
    let app: ElectronApplication | undefined;
    try {
      app = await launchDesktop({ dir, project, url: server.url });
      let page = await app.firstWindow();
      await startConversation(page);
      let card = page.getByTestId("visualization-card");
      await expect(card.frameLocator("iframe").locator("#draft")).toHaveText("最后保存的画面");
      await expect
        .poll(async () =>
          (await readdir(join(dir, "visualizations"), { recursive: true })).some((file) =>
            file.endsWith(".draft.json"),
          ),
        )
        .toBe(true);
      if (exit === "quit") {
        await app.close();
      } else {
        const closed = app.waitForEvent("close");
        app.process().kill("SIGKILL");
        await closed;
      }
      stop.resolve();
      app = await launchDesktop({ dir, project, url: server.url });
      page = await app.firstWindow();
      card = page.getByTestId("visualization-card");
      await expect(card.getByRole("status")).toHaveText("生成已中断 · 仅预览");
      await expect(card.frameLocator("iframe").locator("#draft")).toHaveText("最后保存的画面");
      await expect(card.getByRole("button", { name: "重新生成" })).toBeEnabled();
      expect(server.requests.length).toBe(1);
      expect(
        (await readdir(join(dir, "visualizations"), { recursive: true })).some((file) =>
          file.endsWith(".html"),
        ),
      ).toBe(false);
    } finally {
      stop.resolve();
      await runCleanup([
        () => rm(dir, { recursive: true, force: true }),
        () => server.close(),
        () => app?.close(),
      ]);
    }
  });
}

test("shows why each oversized widget failed and restores its last preview after reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-limit-"));
  const project = join(dir, "project");
  await mkdir(project);
  const finish = deferred();
  const server = await fakeServer(async (_, response, index) => {
    if (index > 0) {
      send(response, chunk({ content: "生成已结束" }));
      done(response);
      return;
    }
    startWidget(response, "<p>可恢复的预览</p>");
    await finish.promise;
    addWidget(response, `${"汉".repeat(90_000)}"}`);
    send(
      response,
      chunk({
        tool_calls: [
          {
            index: 1,
            id: "too-large-without-preview",
            type: "function",
            function: {
              name: "show_widget",
              arguments: JSON.stringify({ title: "无草稿", widget_code: "x".repeat(256 * 1024 + 1) }),
            },
          },
        ],
      }),
    );
    done(response, "tool_calls");
  });
  let app: ElectronApplication | undefined;
  async function checkFailure(page: Page) {
    const cards = page.getByTestId("visualization-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0).getByRole("status")).toHaveText("内容超过 256 KiB，已保留上一次预览");
    await expect(cards.nth(0).frameLocator("iframe").getByText("可恢复的预览")).toBeVisible();
    await expect(cards.nth(1).getByRole("status")).toHaveText("内容超过 256 KiB，无法显示预览");
    await expect(cards.nth(1).locator("iframe")).toHaveCount(0);
  }
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    const page = await app.firstWindow();
    await startConversation(page);
    const card = page.getByTestId("visualization-card");
    await expect(card.frameLocator("iframe").getByText("可恢复的预览")).toBeVisible();
    finish.resolve();
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    await checkFailure(page);
    await app.close();
    app = await launchDesktop({ dir, project, url: server.url });
    await checkFailure(await app.firstWindow());
    expect(server.requests).toHaveLength(2);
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
  const server = await fakeServer(async (_, response, index) => {
    if (index === 1) {
      startWidget(response, html);
      addWidget(response, '"}');
      done(response, "tool_calls");
      return;
    }
    if (index === 2) await finish.promise;
    send(response, chunk({ content: "完成" }));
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
