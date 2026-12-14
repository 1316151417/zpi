import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { testStorageDirectory } from "../helpers/storage.ts";
import { expect, test } from "../helpers/test.ts";

async function configureModels(page: Page) {
  await page.evaluate(async () => {
    const result = await window.zpi.getSettings();
    if (!result.ok) throw Error(result.error.message);
    const p = result.value.providers[0];
    const saved = await window.zpi.saveProvider({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      apiKey: "",
      models: [
        { id: "fake", input: ["text", "image"], reasoning: true, compat: { supportsReasoningEffort: true } },
        { id: "plain", input: ["text"], reasoning: false },
      ],
    });
    if (!saved.ok) throw Error(saved.error.message);
  });
}
test("read-only resource settings, skill defaults, file changes and compaction use the live runtime", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-resource-settings-")),
    project = join(dir, "project");
  await mkdir(project);
  const agentDir = join(testStorageDirectory(dir), "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 0 } }));
  await mkdir(join(dir, ".agents", "skills", "review"), { recursive: true });
  await writeFile(
    join(dir, ".agents", "skills", "review", "SKILL.md"),
    "---\nname: React Review\ndescription: code review\n---\nSECRET BODY",
  );
  await writeFile(join(project, "AGENTS.md"), "PROJECT POLICY");
  await writeFile(join(project, "existing.txt"), "external old\n");
  let recovered = false;
  const server = await fakeServer((body, r) => {
    const messages = body.messages as unknown as { role: string; content: unknown }[];
    if (JSON.stringify(messages).includes("CRITICAL: Respond with TEXT ONLY")) {
      recovered = true;
      send(r, chunk({ content: "## Goal\nContinue file work\n## Progress\nUpdated existing.txt" }));
      done(r);
      return;
    }
    if (messages.findLast((message) => message.role === "user")?.content === "compact check" && !recovered) {
      r.writeHead(400, { "content-type": "application/json" });
      r.end(JSON.stringify({ error: { message: "context_length_exceeded" } }));
      return;
    }
    if (!messages.some((m) => m.role === "tool")) {
      send(
        r,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "edit",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ path: "existing.txt", content: "new result\n" }),
              },
            },
          ],
        }),
      );
      done(r, "tool_calls");
    } else {
      send(r, chunk({ content: "Finished" }));
      done(r);
    }
  });
  let app: ElectronApplication | undefined;
  try {
    const imageFile = join(dir, "selected.png");
    await writeFile(
      imageFile,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWN415H2riONAUIBADY+B3G73tFAAAAAAElFTkSuQmCC",
        "base64",
      ),
    );
    app = await launchDesktop({ dir, project, url: server.url, images: [imageFile] });
    const page = await app.firstWindow();
    await configureModels(page);
    await page.reload();
    await page.getByRole("button", { name: "添加项目", exact: true }).first().click();
    await expect(page.locator(".draft-project-trigger")).toHaveText("project");
    await page.getByLabel("消息", { exact: true }).fill("initial task");
    await page.getByLabel("消息", { exact: true }).press("Enter");
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    await expect(page.locator(".resource-diagnostics")).toHaveCount(0);
    server.requests.splice(0);
    await page.getByRole("button", { name: "设置", exact: true }).click();

    await expect(page.locator(".settings-tabs button")).toHaveText([
      "常规",
      "界面设置",
      "快捷键",
      "系统提示词",
      "工具",
      "技能",
      "命令",
      "模型",
      "插件",
      "钩子",
      "联网搜索",
      "子智能体",
      "记忆",
      "已归档任务",
    ]);
    await expect(page.getByRole("button", { name: "常规", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "插件", exact: true }).click();
    const capabilitySwitches = page.locator(".capability-settings input[type=checkbox]");
    await expect(capabilitySwitches).toHaveCount(14);
    await expect(page.getByRole("checkbox", { name: "交互式可视化", exact: true })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "工具-提问自动继续", exact: true })).toHaveCount(0);
    for (const toggle of await capabilitySwitches.all()) await expect(toggle).toBeChecked();
    await page.screenshot({ path: "test-results/desktop-settings-capabilities.png" });
    await page.getByRole("button", { name: "系统提示词", exact: true }).click();
    await expect(
      page.locator(".resource-settings input, .resource-settings textarea, .resource-settings select"),
    ).toHaveCount(0);
    await expect(page.locator(".resource-settings button")).toHaveCount(2);
    await expect(page.locator(".prompt-preview")).toContainText("Be concise in your responses");
    await expect(page.locator(".prompt-preview")).toContainText("Use bash for file operations");
    await expect(page.locator(".prompt-preview")).not.toContainText("PROJECT POLICY");
    await expect(page.locator(".prompt-preview")).toContainText("available_skills");
    await expect(page.locator(".prompt-preview")).not.toContainText("<system_rules>");
    await expect(page.getByRole("heading", { name: "基础系统提示词 只读", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "追加指令 只读", exact: true })).toBeVisible();
    const rules = page.locator(".custom-instructions-preview");
    await expect(rules).toContainText("all answers, conclusions, and deliverables");
    await expect(rules).toContainText("Return web URLs as Markdown links");
    await expect(rules).toContainText("return local file references as Markdown links");
    const customInstructions = await rules.innerText();
    await expect(page.locator(".resource-settings")).not.toContainText("按启用的插件追加规则");
    await page.getByRole("button", { name: "追加指令说明", exact: true }).hover();
    await expect(page.getByRole("tooltip")).toContainText("按启用的插件追加规则");
    expect(
      await page.locator(".prompt-preview").evaluate((base) => {
        const rules = document.querySelector(".custom-instructions-preview");
        return !!rules && !!(base.compareDocumentPosition(rules) & Node.DOCUMENT_POSITION_FOLLOWING);
      }),
    ).toBe(true);
    await page.getByRole("button", { name: "技能", exact: true }).click();
    const visualization = page.getByRole("region", { name: "交互式可视化插件技能" });
    await expect(visualization.getByRole("heading")).toHaveText("交互式可视化 1");
    await expect(visualization.getByRole("checkbox")).toHaveCount(0);
    await expect(page.locator(".resource-group-heading h2").first()).toHaveText("已安装 1");
    await expect(page.locator(".skill-resource-list").first()).toHaveCSS("border-top-width", "0px");
    await expect(page.locator(".skill-resource-row").first()).toHaveCSS("padding-top", "12px");
    await visualization.getByRole("button", { name: /^visualize plugin/ }).click();
    const detail = page.getByRole("dialog", { name: "visualize", exact: true });
    await expect(detail).toContainText("插件 · 交互式可视化");
    await expect(detail.locator("pre")).toContainText("name: visualize");
    await detail.getByLabel("关闭技能详情").click();
    await expect(detail).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: "启用技能 review user" })).toBeChecked();
    await page.getByRole("checkbox", { name: "启用技能 review user" }).click();
    await expect(page.getByRole("checkbox", { name: "启用技能 review user" })).not.toBeChecked();
    await page.getByRole("button", { name: /review.*user.*code review/ }).click();
    await expect(page.getByRole("dialog").locator("pre")).toContainText("SECRET BODY");
    await page.screenshot({ path: "test-results/desktop-skill-detail.png" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "设置", exact: true })).toBeVisible();
    await page.screenshot({ path: "test-results/desktop-settings-skills.png" });
    await page.getByRole("button", { name: "工具", exact: true }).click();
    await expect(page.locator(".tool-resource-detail")).toHaveCount(0);
    await expect(page.locator(".tool-resource-row")).toHaveCount(14);
    await expect(page.getByRole("button", { name: /show_widget 已启用/ })).toBeVisible();
    await page.screenshot({ path: "test-results/desktop-settings-tools-list.png" });
    await page.getByRole("button", { name: /read 已启用/ }).click();
    await expect(page.locator(".tool-resource-detail")).toContainText(
      "Image sources up to 20 MiB are processed under separate inline budgets",
    );
    await page.screenshot({ path: "test-results/desktop-settings-tool-detail.png" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: "test-results/desktop-settings-tools-dark.png" });
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("button", { name: /read 已启用/ }).click();
    await expect(page.locator(".tool-resource-detail")).toHaveCount(0);
    await page.getByRole("button", { name: "系统提示词", exact: true }).click();
    await expect(page.locator(".prompt-preview")).not.toContainText("available_skills");
    await expect(rules).toContainText("Return web URLs as Markdown links");

    await page.screenshot({ path: "test-results/desktop-resource-settings-prompt.png" });
    await page.getByLabel("关闭设置").click();
    await page.getByLabel("消息", { exact: true }).fill("$");
    await expect(page.getByRole("option", { name: /^review/ })).toHaveCount(0);
    await expect(page.getByRole("listbox", { name: "技能", exact: true }).getByRole("option")).toHaveCount(1);
    await expect(page.getByRole("option", { name: /^visualize 插件 · / })).toBeVisible();
    await page.getByLabel("消息", { exact: true }).press("Escape");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "技能", exact: true }).click();
    await page.getByRole("checkbox", { name: "启用技能 review user" }).click();
    await expect(page.getByRole("checkbox", { name: "启用技能 review user" })).toBeChecked();
    await page.getByLabel("关闭设置").click();
    await page.getByLabel("消息", { exact: true }).fill("$review");
    await page.getByRole("option", { name: /^review/ }).click();
    await expect(page.getByLabel("消息", { exact: true }).locator(".inline-mention.skill")).toHaveText(
      "review",
    );
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "技能", exact: true }).click();
    await page.getByRole("checkbox", { name: "启用技能 review user" }).click();
    await expect(page.getByRole("checkbox", { name: "启用技能 review user" })).not.toBeChecked();
    await page.getByLabel("关闭设置").click();
    await page.locator(".project-title").hover();
    await page.getByRole("button", { name: "新建任务 project", exact: true }).click();
    await page.getByLabel("消息", { exact: true }).fill("$");
    await expect(page.getByRole("option", { name: /\$review/ })).toHaveCount(0);
    await page.getByLabel("消息", { exact: true }).press("Escape");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.getByRole("button", { name: "设置", exact: true }).focus();
      await page.mouse.move(0, 0);
      const composer = page.locator(".composer");
      const rgb = colorScheme === "dark" ? "255, 255, 255" : "13, 13, 13";
      await expect(composer).toHaveCSS("border-color", `rgba(${rgb}, 0.1)`);
      await composer.hover();
      await expect(composer).toHaveCSS("border-color", `rgba(${rgb}, 0.15)`);
      await page.getByLabel("消息", { exact: true }).focus();
      await page.mouse.move(0, 0);
      await expect(composer).toHaveCSS("border-color", `rgba(${rgb}, 0.15)`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await writeFile(join(project, "existing.txt"), "external old\n");
    await page.getByLabel("添加上下文", { exact: true }).click();
    await page.getByRole("option", { name: "附件", exact: true }).click();
    await expect(page.locator(".composer .image-chip img")).toHaveCount(1);
    await page.getByRole("button", { name: "预览 selected.png" }).click();
    await expect(page.getByRole("dialog", { name: "图片预览" })).toBeVisible();
    await page.getByRole("dialog", { name: "图片预览" }).press("Escape");
    await page.getByLabel("消息", { exact: true }).fill("update file");
    await page.getByLabel("消息", { exact: true }).press("Enter");
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    const wire = (server.requests[0].messages as unknown as { role: string; content: string }[])
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    expect(wire).toContain("Be concise in your responses");
    expect(wire).toContain("PROJECT POLICY");
    for (const line of customInstructions.split("\n").filter(Boolean)) expect(wire).toContain(line);
    expect(wire).toContain("<name>visualize</name>");
    expect(wire).not.toContain("<name>review</name>");
    expect(JSON.stringify(server.requests[0].messages)).toContain("image_url");
    await expect(page.locator(".composer .image-chip")).toHaveCount(0);
    await expect(page.locator(".user-message-row .message-images .image-chip img")).toHaveCount(1);
    await expect(page.locator(".changed-files")).not.toHaveAttribute("open");
    await page.locator(".changed-files-summary").click();
    await expect(page.locator(".changed-file-card")).toContainText("existing.txt");
    await expect(page.locator(".changed-file-counts")).toHaveText("+1-1");
    const cardBox = await page.locator(".changed-file-card").boundingBox();
    const answerBox = await page.locator(".answer").boundingBox();
    expect(cardBox?.y).toBeGreaterThan(answerBox?.y ?? 0);
    await page.screenshot({ path: "test-results/desktop-resource-settings-file-cards.png" });
    await page.getByRole("button", { name: "查看修改 existing.txt" }).click();
    await expect(page.locator(".right-pane")).toBeVisible();
    await expect(page.locator("diffs-container")).toContainText("external old");
    await expect(page.locator("diffs-container")).toContainText("new result");
    await page.emulateMedia({ colorScheme: "light" });
    const diffColor = () =>
      page.locator("diffs-container").evaluate((el) => {
        const code = el.shadowRoot?.querySelector("pre");
        return code ? getComputedStyle(code).backgroundColor : "";
      });
    await expect.poll(diffColor).not.toBe("");
    const lightDiff = await diffColor();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "界面设置", exact: true }).click();
    await page.getByRole("combobox", { name: "界面主题", exact: true }).click();
    await page.getByRole("option", { name: "深色", exact: true }).click();
    await page.getByLabel("关闭设置").click();
    await expect.poll(diffColor).not.toBe(lightDiff);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "界面设置", exact: true }).click();
    await page.getByRole("combobox", { name: "界面主题", exact: true }).click();
    await page.getByRole("option", { name: "浅色", exact: true }).click();
    await page.getByLabel("关闭设置").click();
    await expect.poll(diffColor).toBe(lightDiff);
    await page.screenshot({ path: "test-results/desktop-resource-settings-diff.png" });
    await page.getByLabel("收起右侧栏", { exact: true }).click();
    await page.locator(".topbar-title").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByLabel("展开右侧栏", { exact: true }).click();
    await expect(page.locator(".right-pane")).toBeVisible();
    await expect(
      page.locator(".right-pane").getByRole("tab", { name: "existing.txt", exact: true }),
    ).toBeVisible();
    await expect(page.locator("diffs-container")).toContainText("external old");
    await expect(page.locator("diffs-container")).toContainText("new result");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await readFile(join(project, "existing.txt"), "utf8")).toBe("new result\n");
    await page.getByLabel("消息", { exact: true }).fill("compact check");
    await page.getByLabel("消息", { exact: true }).press("Enter");
    await expect(page.getByTestId("run")).toHaveCount(2);
    await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "completed");
    await expect(page.getByTestId("compaction-divider")).toHaveText("上下文已自动压缩");
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
