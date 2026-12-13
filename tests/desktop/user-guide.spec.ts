import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { buildSelectionPrompt } from "@zpi-dev/ui/selections";
import { chunk, deferred, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { select } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";
import { seedHistory } from "../history-fixture.ts";

test("guides interrupt streaming in one turn and keep quoted messages spaced after reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-guide-"));
  const release = deferred();
  const server = await fakeServer(async (_body, response, index) => {
    if (index === 0) {
      send(response, chunk({ content: "Reading the file." }));
      send(
        response,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "read-guide",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ path: "guide.txt" }),
              },
            },
          ],
        }),
      );
      done(response, "tool_calls");
    } else if (index <= 3) {
      // Only steering can advance this stream. Leave it open after the first delta.
      send(response, chunk({ content: `Unfinished reply ${index}` }));
    } else {
      if (index === 4) await release.promise;
      send(response, chunk({ content: index === 4 ? "Applied the guide." : "Finished the queued task." }));
      done(response);
    }
  });
  let app: ElectronApplication | undefined;
  try {
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await writeFile(join(cwd, "guide.txt"), "tool result before guide");
    const id = seedHistory(dir, cwd, 1).id;
    app = await launchDesktop({ dir, url: server.url });
    const page = await app.firstWindow();
    await select(page, id);
    const editor = page.getByLabel("消息", { exact: true });
    await editor.fill("Read guide.txt");
    await editor.press("Enter");
    await expect.poll(() => server.requests.length).toBe(2);
    const runId = await page.getByTestId("run").last().getAttribute("data-run-id");
    const run = page.locator(`[data-run-id="${runId}"]`);
    const primary = process.platform === "darwin" ? "Meta" : "Control";
    await expect(run.getByText("Unfinished reply 1")).toBeVisible();
    const prompt = buildSelectionPrompt("explain the file", [
      { text: "tool result before guide", path: join(cwd, "guide.txt") },
    ]);
    const queued = await page.evaluate(
      ({ id, prompt }) => window.zpi.submitInput({ sessionId: id, text: prompt }),
      { id, prompt },
    );
    expect(queued.ok).toBe(true);
    await expect(page.getByTestId("queue-item")).toHaveText(/explain the file/);
    await editor.press(`${primary}+Shift+Enter`);
    await expect(page.getByTestId("queue-item")).toHaveCount(0);
    const pending = page.getByText("等待引导当前任务…", { exact: true });
    await expect(run.getByText("Unfinished reply 2")).toBeVisible();

    await editor.fill("work for next turn");
    await editor.press("Enter");
    await expect(page.getByTestId("queue-item")).toHaveText(/work for next turn/);
    await editor.fill("summarize the result");
    await editor.press("Enter");
    const selectedRow = page.getByTestId("queue-item").filter({ hasText: "summarize the result" });
    await expect(selectedRow.getByRole("button", { name: "立即", exact: true })).toBeEnabled();

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置", exact: true });
    const categories = settings.getByRole("navigation", { name: "设置分类" });
    await expect(categories.getByRole("button", { name: "行为", exact: true })).toHaveCount(0);
    await categories.getByRole("button", { name: "常规", exact: true }).click();
    await expect(settings.getByRole("heading", { level: 2 })).toHaveText(["通知", "行为"]);
    await settings.getByRole("button", { name: "交互行为说明", exact: true }).focus();
    await expect(page.getByRole("tooltip")).toContainText(
      `${primary === "Meta" ? "⇧⌘ Enter" : "Ctrl + ⇧ + Enter"} 执行另一种行为`,
    );
    const behavior = settings.getByRole("combobox", { name: "交互行为", exact: true });
    await expect(behavior).toHaveText("立即发送");
    await behavior.click();
    await page.getByRole("option", { name: "引导", exact: true }).click();
    await expect(behavior).toHaveText("引导");
    await settings.getByLabel("关闭设置").click();

    await selectedRow.getByRole("button", { name: "引导", exact: true }).click();
    await expect(run.getByText("Unfinished reply 3")).toBeVisible();
    await expect(page.getByTestId("queue-item")).toHaveText(/work for next turn/);
    await editor.fill("use Chinese");
    await editor.press(`${primary}+Enter`);
    await expect.poll(() => server.requests.length).toBe(5);
    await expect(pending).toHaveCount(0);
    await expect(page.getByTestId("queue-item")).toHaveCount(1);
    await expect(run).toHaveAttribute("data-status", "running");

    release.resolve();
    await expect(run).toHaveAttribute("data-status", "completed");
    await expect(page.getByTestId("run").last()).toContainText("Finished the queued task.");
    const progress = run.getByTestId("progress");
    const visibleGuides = run.locator(".guide-message:visible .user-message-text");
    const guideTexts = ["explain the file", "summarize the result", "use Chinese"];
    const readStep = run.getByText("Reading the file.", { exact: true });
    const finalAnswer = run.getByText("Applied the guide.", { exact: true });
    await expect(progress).toHaveAttribute("aria-expanded", "false");
    await expect(readStep).toBeHidden();
    await expect(visibleGuides).toHaveText(guideTexts);
    await expect(finalAnswer).toBeVisible();
    const checkReferenceGap = async () => {
      const quoted = run.locator(".guide-message").first();
      await expect(quoted.locator(".selection-reference-chip")).toBeVisible();
      await expect
        .poll(() =>
          quoted.evaluate((row) => {
            const chip = row.querySelector(".selection-reference-chip")?.getBoundingClientRect();
            const bubble = row.querySelector(".user-message")?.getBoundingClientRect();
            return chip && bubble && bubble.top - chip.bottom;
          }),
        )
        .toBe(8);
    };
    await checkReferenceGap();
    const guideGaps = await run.evaluate((element) => {
      const rows = element.querySelectorAll(".progress-heading, .guide-message");
      const boxes = Array.from(rows, (row) => row.getBoundingClientRect());
      return boxes.slice(1).map((box, index) => box.top - boxes[index].bottom);
    });
    expect(guideGaps).toEqual([20, 20, 20]);
    await progress.click();
    await expect(readStep).toBeVisible();
    await expect(run.getByTestId("interrupted-reply")).toHaveCount(3);
    await run.getByTestId("interrupted-reply").first().getByRole("button").click();
    await expect(run.getByText("Unfinished reply 1")).toBeVisible();
    await checkReferenceGap();
    await expect(visibleGuides).toHaveText(guideTexts);
    await expect(run.getByText("已引导对话", { exact: true })).toHaveCount(0);
    await progress.click();
    await expect(readStep).toBeHidden();
    await expect(visibleGuides).toHaveText(guideTexts);
    await expect(finalAnswer).toBeVisible();
    expect(server.requests).toHaveLength(6);
    const continuation = server.requests[4].messages as unknown as { role: string; content: string }[];
    const resultIndex = continuation.findIndex(
      (message) =>
        message.role === "tool" && JSON.stringify(message.content).includes("tool result before guide"),
    );
    expect(resultIndex).toBeGreaterThan(-1);
    const afterTool = JSON.stringify(continuation.slice(resultIndex + 1));
    expect(afterTool).toMatch(/explain the file.*summarize the result.*use Chinese/s);
    expect(afterTool).not.toContain("work for next turn");
    expect(afterTool).not.toContain("Unfinished reply");
    await page.reload();
    await expect(progress).toHaveAttribute("aria-expanded", "false");
    await expect(visibleGuides).toHaveText(guideTexts);
    await checkReferenceGap();
    await progress.click();
    await expect(run.getByTestId("interrupted-reply")).toHaveCount(3);
    await expect(run.getByText("已引导对话", { exact: true })).toHaveCount(0);
    await expect(pending).toHaveCount(0);
  } finally {
    release.resolve();
    await runCleanup([() => rm(dir, { recursive: true, force: true }), server.close, () => app?.close()]);
  }
});
