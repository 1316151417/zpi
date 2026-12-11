import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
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
  await page.getByLabel("消息", { exact: true }).fill("展示交互式曲线");
  await page.getByLabel("发送", { exact: true }).click();
}

test("streams an inert widget, activates saved HTML and restores the same artifact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-visualization-"));
  const project = join(dir, "project");
  await mkdir(project);
  const secondChunk = deferred();
  const finalize = deferred();
  const first =
    '<section><p id="first">第一段</p><button id="change">增加</button><output id="value">0</output>';
  const tail =
    '<p id="second">第二段</p></section><script src="zpi-widget://runtime/d3-7.9.0.min.js"></script>' +
    '<script>document.getElementById("change").onclick = () => document.getElementById("value").textContent = String(d3.sum([1, 2]));</script>';
  const server = await fakeServer(async (_, response, index) => {
    if (index === 0) {
      startWidget(response, first);
      await secondChunk.promise;
      addWidget(response, JSON.stringify(tail).slice(1, -1));
      await finalize.promise;
      addWidget(response, '"}');
      done(response, "tool_calls");
    } else {
      send(response, chunk({ content: "图表完成。" }));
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
    await expect(widget.locator("#first")).toHaveText("第一段");
    await expect(card.getByRole("status")).toHaveText("正在生成");
    expect(JSON.stringify(server.requests[0].messages)).toContain("<name>zpi-visualize</name>");
    await page.reload();
    await expect(widget.locator("#first")).toHaveText("第一段");
    expect(server.requests.length).toBe(1);
    secondChunk.resolve();
    await expect(widget.locator("#second")).toHaveText("第二段");
    await widget.getByRole("button", { name: "增加" }).click();
    await expect(widget.locator("#value")).toHaveText("0");
    finalize.resolve();
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    await expect(card.getByRole("status")).toHaveCount(0);
    await expect
      .poll(async () => {
        await widget.getByRole("button", { name: "增加" }).click();
        return widget.locator("#value").textContent();
      })
      .toBe("3");
    const files = await readdir(join(dir, "visualizations"), { recursive: true });
    const htmlPath = files.find((file) => /^[a-f0-9]{64}\/[a-f0-9-]{36}\.html$/u.test(file));
    if (!htmlPath) throw new Error("Expected a saved widget in the hashed session directory");
    expect(await readFile(join(dir, "visualizations", htmlPath), "utf8")).toBe(first + tail);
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
    await page.getByRole("button", { name: "分叉", exact: true }).click();
    await expect(page.getByText("从对话中派生", { exact: true })).toBeVisible();
    await expect(page.getByTestId("visualization-card").frameLocator("iframe").locator("#value")).toHaveText(
      "0",
    );
    const forked = await readdir(join(dir, "visualizations"), { recursive: true });
    expect(forked.filter((path) => path.endsWith(".html"))).toHaveLength(2);
  } finally {
    secondChunk.resolve();
    finalize.resolve();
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
