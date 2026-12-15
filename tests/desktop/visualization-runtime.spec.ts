import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import sharp from "sharp";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

async function withWidgets(
  widgets: string[],
  inspect: (page: Page, app: ElectronApplication) => Promise<void>,
  expectedRequests = 2,
) {
  const dir = await mkdtemp(join(tmpdir(), "zpi-widget-runtime-"));
  const project = join(dir, "project");
  await mkdir(project);
  const server = await fakeServer((_, response, index) => {
    if (index === 0) {
      send(
        response,
        chunk({
          tool_calls: widgets.map((html, i) => ({
            index: i,
            id: `widget-${i}`,
            type: "function",
            function: {
              name: "show_widget",
              arguments: JSON.stringify({ title: `组件 ${i + 1}`, widget_code: html }),
            },
          })),
        }),
      );
      done(response, "tool_calls");
    } else done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project, url: server.url });
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "添加项目", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "选择项目", exact: true })).toHaveText("project");
    await page.getByLabel("消息", { exact: true }).fill("显示组件");
    await page.getByLabel("发送", { exact: true }).click();
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    await inspect(page, app);
    expect(server.requests).toHaveLength(expectedRequests);
    return server.requests;
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
}

test("reports inline and asynchronous failures and reloads only the failed widget locally", async () => {
  await withWidgets(
    [
      '<h2>摘要</h2><script>throw new Error("示例初始化失败")</script>',
      '<button>更新</button><output>等待</output><script>document.querySelector("button").onclick=()=>{document.querySelector("output").value="已更新";Promise.reject(new Error("示例异步失败"))}</script>',
    ],
    async (page) => {
      const failed = page.getByRole("region", { name: "组件 1" });
      const sibling = page.getByRole("region", { name: "组件 2" });
      const frame = failed.locator("iframe");
      const siblingWidget = sibling.frameLocator("iframe");
      await expect(failed.getByRole("alert")).toHaveText("卡片交互运行失败");
      await expect(failed.frameLocator("iframe").locator("main")).toHaveJSProperty("inert", true);
      await expect(failed.frameLocator("iframe").getByText("摘要")).toBeVisible();
      await expect(sibling.getByRole("alert")).toHaveCount(0);
      await siblingWidget.getByRole("button", { name: "更新" }).click();
      await expect(sibling.getByRole("alert")).toHaveText("卡片交互运行失败");
      await expect(siblingWidget.locator("main")).toHaveJSProperty("inert", true);
      await frame.evaluate((element) => {
        element.dataset.previousFrame = "yes";
      });
      await failed.getByRole("button", { name: "重新加载" }).click();
      await expect(frame).toHaveCount(1);
      await expect(frame).not.toHaveAttribute("data-previous-frame", "yes");
      await expect(failed.getByRole("alert")).toHaveText("卡片交互运行失败");
      await expect(siblingWidget.locator("output")).toHaveText("已更新");
      await sibling.getByRole("button", { name: "重新加载" }).click();
      await expect(siblingWidget.locator("output")).toHaveText("等待");
      await expect(siblingWidget.getByRole("button", { name: "更新" })).toBeEnabled();
      await expect(siblingWidget.locator("main")).toHaveJSProperty("inert", false);
      await expect(sibling.getByRole("alert")).toHaveCount(0);
    },
  );
});

test("activates inline modules past skipped scripts and reports module load failures", async () => {
  await withWidgets(
    [
      "<button>更新</button><output>待更新</output>" +
        '<script nomodule src="/d3-7.9.0.min.js"></script>' +
        '<script>document.getElementById("optional").remove()</script>' +
        '<script id="optional" src="/optional.js"></script>' +
        '<script type="module">document.querySelector("button").onclick=()=>document.querySelector("output").value="已更新"</script>',
      '<p>模块加载失败</p><script type="module">import "./missing-module.js"</script>',
    ],
    async (page) => {
      const widget = page.getByRole("region", { name: "组件 1" }).frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      await widget.getByRole("button", { name: "更新" }).click();
      await expect(widget.locator("output")).toHaveText("已更新");
      const failed = page.getByRole("region", { name: "组件 2" });
      await expect(failed.getByRole("alert")).toHaveText("卡片交互运行失败");
      await expect(failed.frameLocator("iframe").locator("main")).toHaveJSProperty("inert", true);
    },
  );
});

test("keeps viewport-based sizing bounded, author animations intact, and appearance live", async () => {
  await withWidgets(
    [
      '<style>@keyframes pulse{to{opacity:.8}}#graph{animation:pulse 4s infinite}</style><header style="height:40px">曲线</header><div id="graph" style="height:100vh">图表</div>',
    ],
    async (page) => {
      const frame = page.getByTestId("visualization-card").locator("iframe");
      const widget = page.getByTestId("visualization-card").frameLocator("iframe");
      const graph = widget.locator("#graph");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      await expect(graph).toHaveCSS("animation-name", "pulse");
      // Allow more animation frames than a 100vh feedback loop needs to reach the host limit.
      const heights = await frame.evaluate(async (element) => {
        const sizes: number[] = [];
        for (let i = 0; i < 48; i++) {
          await new Promise(requestAnimationFrame);
          sizes.push(element.clientHeight);
        }
        return sizes;
      });
      expect(Math.max(...heights)).toBeLessThan(500);
      expect(new Set(heights.slice(-8)).size).toBe(1);
      await graph.evaluate((element) => {
        element.style.height = "380px";
      });
      // Header, 12px host gap, chart and two 5px paint gutters.
      await expect(frame).toHaveCSS("height", "442px");
      await graph.evaluate((element) => {
        element.style.height = "30px";
      });
      await expect(frame).toHaveCSS("height", "92px");
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
        document.documentElement.style.setProperty("--ui-font-size", "19px");
      });
      await expect(widget.locator("html")).toHaveAttribute("data-theme", "dark");
      await expect(graph).toHaveCSS("font-size", "19px");
    },
  );
});

test("keeps widget notes, callouts and pressed controls legible in both themes", async () => {
  await withWidgets(
    [
      '<section><p class="text-small text-muted">副说明</p>' +
        '<p style="background:var(--accent);color:var(--accent-foreground)">部署建议</p>' +
        '<button class="btn" aria-pressed="false">Queue</button>' +
        '<button class="btn" aria-pressed="true">Worker</button>' +
        '<button class="btn btn-primary">提交</button></section>',
    ],
    async (page) => {
      const widget = page.getByTestId("visualization-card").frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((mode) => {
          document.documentElement.dataset.theme = mode;
        }, theme);
        await expect(widget.locator("html")).toHaveAttribute("data-theme", theme);
        const surface = await page
          .locator("html")
          .evaluate((element) => getComputedStyle(element).getPropertyValue("--color-bg").trim());
        const contrast = await widget.locator("p").evaluateAll((notes, surface) => {
          const painter = document.createElement("canvas").getContext("2d");
          if (!painter) throw new Error("Could not sample text contrast");
          const paint = (color: string) => {
            painter.fillStyle = color;
            painter.fillRect(0, 0, 1, 1);
          };
          const luminance = () => {
            const [r, g, b] = Array.from(painter.getImageData(0, 0, 1, 1).data, (channel) => {
              const value = channel / 255;
              return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          return notes.map((note) => {
            const style = getComputedStyle(note);
            paint(surface);
            paint(style.backgroundColor);
            const background = luminance();
            paint(style.color);
            const foreground = luminance();
            return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
          });
        }, surface);
        expect(contrast).toHaveLength(2);
        expect(Math.min(...contrast)).toBeGreaterThanOrEqual(4.5);
        const primary = widget.getByRole("button", { name: "提交" });
        const selected = widget.getByRole("button", { pressed: true });
        const fill = await selected.evaluate((element) => getComputedStyle(element).backgroundColor);
        await expect(primary).not.toHaveCSS("background-color", fill);
        await expect(widget.getByRole("button", { name: "Queue", pressed: false })).not.toHaveCSS(
          "background-color",
          fill,
        );
      }
    },
  );
});

test("wrapped inline source paths stay within a narrow widget at large font sizes", async () => {
  await withWidgets(
    [
      '<section><dl style="display:grid;margin:0" class="text-small">' +
        '<div><dt>桌面投影</dt><dd style="margin:0;overflow-wrap:anywhere">' +
        "<code>packages/desktop/src/main/projection.ts:60–89</code></dd></div></dl></section>",
    ],
    async (page) => {
      const card = page.getByTestId("visualization-card");
      const widget = card.frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      await card.evaluate((element) => {
        element.style.width = "320px";
        document.documentElement.style.setProperty("--ui-font-size", "19px");
      });
      await expect(card.locator("iframe")).toHaveCSS("width", "330px");
      await expect(widget.locator("code")).toHaveCSS("font-size", "17px");
      const bounds = await widget.locator("code").evaluate((code) => ({
        lineEnds: Array.from(code.getClientRects(), (line) => line.right),
        viewport: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(bounds.lineEnds.length).toBeGreaterThan(1);
      expect(Math.max(...bounds.lineEnds)).toBeLessThanOrEqual(bounds.viewport);
      expect(bounds.scrollWidth).toBe(bounds.viewport);
    },
  );
});

test("interactive panels reflow without clipping controls or losing the selected state", async () => {
  await withWidgets(
    [
      `<section class="card">
        <header class="viz-row">
          <h2>批处理耗时估算</h2>
          <div class="nav nav-pills" role="group" aria-label="方式">
            <button class="btn" aria-pressed="true">并发执行</button>
            <button class="btn" aria-pressed="false">串行执行</button>
          </div>
        </header>
        <output class="viz-stat-value">144 秒</output>
        <div class="viz-controls">
          <label class="form-label">并发数<span class="tabular-nums">4</span>
            <input class="form-range" type="range" min="1" max="12" value="4">
          </label>
          <label class="form-label">单项耗时<input class="form-control" type="number" value="12"></label>
        </div>
      </section>`,
    ],
    async (page) => {
      const card = page.getByTestId("visualization-card");
      const widget = card.frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      const value = widget.locator("output");
      const slider = widget.getByRole("slider");
      await slider.press("ArrowRight");
      await expect(slider).toHaveValue("5");
      await expect(slider).toBeFocused();
      for (const [width, size] of [
        [736, 14],
        [320, 19],
      ]) {
        await card.evaluate(
          (el, [width, size]) => {
            el.style.width = `${width}px`;
            document.documentElement.style.setProperty("--ui-font-size", `${size}px`);
          },
          [width, size],
        );
        await expect(widget.locator("main")).toHaveCSS("font-size", `${size}px`);
        await expect(card.locator("iframe")).toHaveCSS("width", `${width + 10}px`);
        const layout = await widget.locator(".card").evaluate((panel) => {
          const labels = panel.querySelectorAll("label");
          return {
            overflow: Array.from([document.documentElement, panel, ...panel.querySelectorAll("*")])
              .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth)
              .map((el) => el.tagName),
            stacked: labels[1].getBoundingClientRect().top >= labels[0].getBoundingClientRect().bottom,
          };
        });
        expect(layout.overflow).toEqual([]);
        expect(layout.stacked).toBe(width === 320);
        const resultSize = await value.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
        expect(resultSize).toBe(size + 2);
        const pressed = widget.getByRole("button", { pressed: true });
        const selected = await pressed.evaluate((el) => getComputedStyle(el).backgroundColor);
        await expect(widget.getByRole("button", { pressed: false })).not.toHaveCSS(
          "background-color",
          selected,
        );
        await expect(slider).toHaveValue("5");
      }
    },
  );
});

test("a responsive SVG can update its own container height during resize and stay interactive", async () => {
  await withWidgets(
    [
      `<button class="btn" type="button">更新</button>
      <div><svg width="100%" height="80"></svg></div>
      <script>
        const plot = document.querySelector("svg");
        new ResizeObserver(([entry]) => {
          plot.setAttribute("viewBox", "0 0 " + entry.contentRect.width + " 120");
        }).observe(plot.parentElement);
        document.querySelector("button").onclick = e => e.target.textContent = "已更新";
      </script>`,
    ],
    async (page) => {
      const card = page.getByTestId("visualization-card");
      const widget = card.frameLocator("iframe");
      const chart = widget.locator("#widget");
      await expect(chart).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(chart).toHaveCSS("padding", "0px");
      await expect(chart).toHaveCSS("row-gap", "12px");
      await expect(widget.locator("svg")).toHaveCSS("height", "120px");
      await card.evaluate((el) => {
        el.style.width = "320px";
      });
      await expect(card.locator("iframe")).toHaveCSS("width", "330px");
      await expect(widget.locator("svg")).toHaveCSS("height", "120px");
      await expect(card.getByRole("alert")).toHaveCount(0);
      await widget.getByRole("button", { name: "更新" }).click();
      await expect(widget.getByRole("button")).toHaveText("已更新");
    },
  );
});

test("dragging a widget image to the composer attaches only that image and preserves clicks", async () => {
  const png = await sharp({ create: { width: 48, height: 24, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const src = `data:image/png;base64,${png.toString("base64")}`;
  const webp = await sharp({ create: { width: 72, height: 48, channels: 3, background: "blue" } })
    .webp()
    .toBuffer();
  const secondSrc = `data:image/webp;base64,${webp.toString("base64")}`;
  const requests = await withWidgets(
    [
      `<button><img width="96" alt="原图" src="${src}"></button>` +
        `<button><img width="72" alt="第二张" src="${secondSrc}"></button><output>0</output>` +
        '<script>document.querySelector("button").onclick=()=>document.querySelector("output").value++</script>',
    ],
    async (page) => {
      const widget = page.getByTestId("visualization-card").frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      const image = widget.getByRole("img", { name: "原图" });
      const editor = page.getByLabel("消息", { exact: true });
      const attachment = page.locator(".composer .image-chip img");
      const overlay = page.locator(".composer-drop-overlay");
      await page.evaluate(async () => {
        const settings = await window.zpi.getSettings();
        if (!settings.ok) throw Error(settings.error.message);
        const { id, name, baseUrl, models } = settings.value.providers[0];
        const result = await window.zpi.saveProvider({
          id,
          name,
          baseUrl,
          apiKey: "local-test-key",
          models: models.map((model) => ({ ...model, input: ["text", "image"] })),
        });
        if (!result.ok) throw Error(result.error.message);
      });
      await editor.fill("保留草稿");
      await image.evaluate((el) => {
        const dataTransfer = new DataTransfer();
        const file = new File(["ignored"], "ignored.png", { type: "image/png" });
        dataTransfer.items.add(file);
        el.dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true }));
        window.parent.postMessage(file, "*");
      });
      await image.click();
      await expect(widget.locator("output")).toHaveText("1");
      await expect(page.locator(".widget-image-drag")).toHaveCount(0);
      const drag = async (source = image) => {
        const from = await source.boundingBox();
        const to = await editor.boundingBox();
        if (!from || !to) throw new Error("Expected a visible widget and composer");
        await page.mouse.move(from.x + 12, from.y + 12);
        await page.mouse.down();
        await page.mouse.move(from.x + 24, from.y + 24, { steps: 2 });
        await page.mouse.move(to.x + 40, to.y + 12, { steps: 8 });
        await expect(overlay).toBeVisible();
      };
      await drag();
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(overlay).toHaveCount(0);
      await expect(attachment).toHaveCount(0);
      await drag();
      await page.mouse.move(50, 200);
      await page.mouse.up();
      await expect(overlay).toHaveCount(0);
      await expect(attachment).toHaveCount(0);
      await drag();
      await page.mouse.up();
      await expect(attachment).toHaveAttribute("src", src);
      await expect(overlay).toHaveCount(0);
      await expect(editor.locator("img")).toHaveCount(0);
      await expect(editor).toHaveText("保留草稿");
      await expect(widget.locator("output")).toHaveText("1");
      await page.locator(".composer .image-chip .chip-remove").click();
      await expect(attachment).toHaveCount(0);
      await image.click();
      await expect(widget.locator("output")).toHaveText("2");
      await drag(widget.getByRole("img", { name: "第二张" }));
      await page.mouse.up();
      await expect(attachment).toHaveAttribute("src", secondSrc);
      await editor.press("Enter");
      await expect(page.getByTestId("run")).toHaveCount(2);
      await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "completed");
      await expect(attachment).toHaveCount(0);
    },
    3,
  );
  const messages = requests[2].messages;
  expect(Array.isArray(messages) && messages.at(-1)).toMatchObject({
    role: "user",
    content: expect.arrayContaining([expect.objectContaining({ type: "image_url" })]),
  });
});

test("a restored zoom button can drag an image even when the iframe retains the mouse", async () => {
  const webp = await sharp({ create: { width: 76, height: 94, channels: 3, background: "blue" } })
    .webp()
    .toBuffer();
  const src = `data:image/webp;base64,${webp.toString("base64")}`;
  await withWidgets(
    [
      `<button style="cursor:zoom-in;padding:16px 60px" aria-pressed="false"><span><img alt="照片" src="${src}"></span>放大</button>` +
        '<script>document.querySelector("button").onclick = function(){this.ariaPressed = "true"}</script>',
    ],
    async (page) => {
      await page.reload();
      const card = page.getByTestId("visualization-card");
      const widget = card.frameLocator("iframe");
      const button = widget.getByRole("button");
      const image = widget.getByRole("img");
      await expect(button).toHaveCSS("cursor", "zoom-in");
      await expect(image).toHaveCSS("cursor", "grab");
      const preview = page.locator(".widget-image-drag img");
      const attachment = page.locator(".composer .image-chip img");
      const bounds = await card.locator("iframe").boundingBox();
      const from = await image.boundingBox();
      const to = await page.getByLabel("消息", { exact: true }).boundingBox();
      const frame = page.frames().find((item) => item.url().startsWith("zpi-widget://"));
      if (!frame || !bounds || !from || !to) throw new Error("Expected a visible card and composer");

      // page.mouse would switch to the host overlay after dragstart. Route the
      // full gesture to the pressed frame, including points outside its bounds.
      const cdp = await page.context().newCDPSession(frame);
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp.send("Input.dispatchMouseEvent", {
          type,
          x: x - bounds.x,
          y: y - bounds.y,
          buttons: type === "mouseReleased" ? 0 : 1,
          button: "left",
          clickCount: 1,
        });
      const start = async () => {
        await mouse("mousePressed", from.x + 12, from.y + 12);
        await mouse("mouseMoved", from.x + 24, from.y + 24);
        await expect(preview).toBeVisible();
        const position = await preview.boundingBox();
        if (!position) throw new Error("Missing drag preview");
        expect(position.x).toBeGreaterThanOrEqual(from.x + 24);
        expect(position.x).toBeLessThan(from.x + from.width);
        expect(position.y).toBeGreaterThanOrEqual(from.y + 24);
        expect(position.y).toBeLessThan(from.y + from.height);
        await expect(image).toHaveCSS("cursor", "grabbing");
      };
      try {
        await start();
        await mouse("mouseReleased", from.x + 24, from.y + 24);
        await expect(preview).toHaveCount(0);
        await expect(button).toHaveAttribute("aria-pressed", "false");
        await expect(attachment).toHaveCount(0);
        await start();
        await mouse("mouseMoved", to.x + 40, to.y + 12);
        await expect(page.locator(".composer-drop-overlay")).toBeVisible();
        await expect(attachment).toHaveCount(0);
        await mouse("mouseReleased", to.x + 40, to.y + 12);
        await expect(attachment).toHaveAttribute("src", src);
        await expect(preview).toHaveCount(0);
      } finally {
        await cdp.detach();
      }
      await image.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
    },
  );
});

test("copies the current widget image, canvas or styled SVG only through the image menu", async () => {
  const red = await sharp({ create: { width: 24, height: 12, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  await withWidgets(
    [
      `<img src="data:image/png;base64,${red.toString("base64")}" alt="原图" width="48" height="24">` +
        '<canvas width="60" height="30"></canvas>' +
        '<style>svg rect { fill: var(--sample) }</style><svg viewBox="0 0 100 50" width="100" height="50" style="--sample:red"><rect width="100" height="50"/></svg>' +
        '<button>改变颜色</button><script>document.querySelector("button").onclick=()=>{' +
        'const ctx=document.querySelector("canvas").getContext("2d");ctx.fillStyle="blue";ctx.fillRect(0,0,60,30);' +
        'document.querySelector("svg").style.setProperty("--sample","lime")}</script>',
    ],
    async (page, app) => {
      type MenuState = { select?: () => void; copied?: string };
      await app.evaluate(({ BrowserWindow, Menu, clipboard }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const widgetMenu: MenuState = {};
        Object.assign(globalThis, { widgetMenu });
        clipboard.writeImage = (image) => {
          widgetMenu.copied = image.toPNG().toString("base64");
        };
        const original = Menu.prototype.popup;
        Menu.prototype.popup = function (options) {
          const [item] = this.items;
          if (options?.window !== window || this.items.length !== 1 || item.label !== "复制图片") {
            original.call(this, options);
            return;
          }
          widgetMenu.select = () => item.click({}, window, window.webContents);
        };
      });
      const card = page.getByTestId("visualization-card");
      const widget = card.frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      const menuReady = () =>
        app.evaluate(() =>
          Boolean((globalThis as typeof globalThis & { widgetMenu: MenuState }).widgetMenu.select),
        );
      await widget.locator("img").dispatchEvent("contextmenu");
      await widget.getByRole("button").click();
      expect(await menuReady()).toBe(false);
      for (const [selector, color, width] of [
        ["img", [255, 0, 0], 24],
        ["canvas", [0, 0, 255], 60],
        ["svg rect", [0, 255, 0], 100],
      ] as const) {
        await widget.locator(selector).click({ button: "right" });
        await expect.poll(menuReady, { message: selector }).toBe(true);
        const image = await app.evaluate(() => {
          const { widgetMenu } = globalThis as typeof globalThis & { widgetMenu: MenuState };
          if (widgetMenu.copied) throw new Error("Wrote to the clipboard before selection");
          widgetMenu.select?.();
          const image = widgetMenu.copied;
          delete widgetMenu.select;
          delete widgetMenu.copied;
          return image;
        });
        if (!image) throw new Error("Missing image");
        const { data, info } = await sharp(Buffer.from(image, "base64"))
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        expect(info.width).toBeGreaterThanOrEqual(width);
        expect(info.width).toBe(2 * info.height);
        const center =
          (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
        expect([...data.subarray(center, center + 3)]).toEqual(color);
        await expect(card.getByRole("alert")).toHaveCount(0);
      }
    },
  );
});

test("initializes bundled controls and icons after a streamed fragment completes", async () => {
  await withWidgets(
    [
      `<div class="nav nav-pills" role="tablist" aria-label="视图">
        <button role="tab" class="nav-link" aria-controls="first" aria-selected="true">日程</button>
        <button role="tab" class="nav-link" aria-controls="second">方案</button>
      </div>
      <section id="first" role="tabpanel">
        <button class="btn" data-tooltip="查找日程"><i data-lucide="search"></i>搜索</button>
        <viz-calendar date="2026-07-14" start="11:00" end="14:00"></viz-calendar>
      </section>
      <section id="second" role="tabpanel" hidden>
        <div class="viz-carousel" aria-label="方案预览">
          <div data-variant="A">方案一</div><div data-variant="B" hidden>方案二</div>
        </div>
      </section>
      <script>document.querySelector("viz-calendar").events = [{title:"周会",start:"12:00",end:"13:00"}]</script>`,
    ],
    async (page) => {
      const widget = page.getByTestId("visualization-card").frameLocator("iframe");
      await expect(widget.locator("main")).toHaveJSProperty("inert", false);
      await expect(widget.getByText("周会")).toBeVisible();
      const search = widget.getByRole("button", { name: "搜索" });
      await expect(search.locator("svg.lucide")).toBeVisible();
      await search.hover();
      await expect(widget.getByRole("tooltip")).toHaveText("查找日程");
      await widget.getByRole("tab", { name: "日程" }).press("ArrowRight");
      await expect(widget.getByText("方案一")).toBeVisible();
      await widget.locator(".viz-carousel-next").click();
      await expect(widget.getByText("方案二")).toBeVisible();
      await expect(widget.getByText("方案一")).toBeHidden();
    },
  );
});
