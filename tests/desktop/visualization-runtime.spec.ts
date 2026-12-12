import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

async function withWidgets(widgets: string[], inspect: (page: Page) => Promise<void>) {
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
    await inspect(page);
    expect(server.requests).toHaveLength(2);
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
      await expect(frame).toHaveCSS("height", "424px");
      await graph.evaluate((element) => {
        element.style.height = "30px";
      });
      await expect(frame).toHaveCSS("height", "74px");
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
        const fill = await primary.evaluate((element) => getComputedStyle(element).backgroundColor);
        await expect(selected).toHaveCSS("background-color", fill);
        await expect(selected).toHaveCSS(
          "color",
          await primary.evaluate((element) => getComputedStyle(element).color),
        );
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
      await expect(card.locator("iframe")).toHaveCSS("width", "320px");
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
