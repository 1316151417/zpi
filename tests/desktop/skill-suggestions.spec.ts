import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { chunk, done, fakeServer, send } from "../fake-server.ts";
import { runCleanup } from "../helpers/cleanup.ts";
import { addProjectDraft } from "../helpers/composer.ts";
import { launchDesktop } from "../helpers/desktop.ts";
import { expect, test } from "../helpers/test.ts";

test("existing conversation skill suggestions follow live switches and files without replacing context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-live-skill-suggestions-"));
  const cwd = join(dir, "workspace");
  const root = join(dir, ".agents", "skills");
  await mkdir(cwd);
  await mkdir(join(root, "review-local"), { recursive: true });
  await writeFile(
    join(root, "review-local", "SKILL.md"),
    "---\ndescription: Original review\n---\nReview body",
  );
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "Ready" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project: cwd, url: server.url });
    const page = await app.firstWindow();
    const editor = page.getByLabel("消息", { exact: true });
    const panel = page.getByRole("listbox", { name: "技能", exact: true });
    await editor.fill("Capture initial context");
    await editor.press("Enter");
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();
    await expect(page.getByTestId("run")).toHaveAttribute("data-status", "completed");
    await editor.fill("$review-local");
    await expect(panel.locator("strong")).toHaveText("review-local");
    await editor.press("Escape");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "技能", exact: true }).click();
    const toggle = page.getByRole("checkbox", { name: "启用技能 review-local user" });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeEnabled();
    await page.getByLabel("关闭设置").click();
    await editor.fill("$review-local");
    await expect(panel).toHaveText("暂无匹配技能");
    await editor.press("Escape");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "技能", exact: true }).click();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeEnabled();
    await page.getByLabel("关闭设置").click();
    await editor.fill("$review-local");
    await expect(panel.locator("strong")).toHaveText("review-local");
    await mkdir(join(root, "late-local"));
    await writeFile(
      join(root, "late-local", "SKILL.md"),
      "---\ndescription: Newly installed\n---\nLate body",
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await editor.fill("$late-local");
    await expect(panel.locator("strong")).toHaveText("late-local");
    await rm(join(root, "late-local"), { recursive: true });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(panel).toHaveText("暂无匹配技能");
    await editor.fill("Continue with captured context");
    await editor.press("Enter");
    await expect(page.getByTestId("run")).toHaveCount(2);
    await expect(page.getByTestId("run").last()).toHaveAttribute("data-status", "completed");
    expect(server.requests).toHaveLength(2);
    const systems = server.requests.map((request) =>
      (request.messages as unknown as { role: string; content: unknown }[]).filter(
        (message) => message.role === "system",
      ),
    );
    expect(systems[1]).toEqual(systems[0]);
    expect(JSON.stringify(systems[1])).toContain("Original review");
    expect(JSON.stringify(systems[1])).not.toContain("Newly installed");
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});

test("skills preserve names beside long descriptions and match ZCode icons, search and insertion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-skill-suggestions-"));
  const cwd = join(dir, "workspace");
  const root = join(cwd, ".agents", "skills");
  const names = ["grill-with-docs", "ke-db", ...Array.from({ length: 12 }, (_, i) => `review-${i}`)];
  for (const name of names) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(
      join(root, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name === "ke-db" ? "线上 MySQL 只读查库。" : "Review sources. "}${"Long skill description. ".repeat(30)}\n---\nSkill body`,
    );
  }
  // Project skills already override same-name user skills in the catalog.
  await mkdir(join(dir, ".zpi", "skills", "ke-db"), { recursive: true });
  await writeFile(
    join(dir, ".zpi", "skills", "ke-db", "SKILL.md"),
    "---\ndescription: User version\n---\nUser body",
  );
  const server = await fakeServer((_, response) => {
    send(response, chunk({ content: "Directory initialized" }));
    done(response);
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launchDesktop({ dir, project: cwd, url: server.url });
    let page = await app.firstWindow();
    await addProjectDraft(page, "workspace");
    await page.getByRole("button", { name: "收起项目 workspace", exact: true }).hover();
    await page.getByRole("button", { name: "新建任务 workspace", exact: true }).click();
    const sessionId = () =>
      page.evaluate(async () => {
        const projects = await window.zpi.listProjects();
        if (!projects.ok) throw new Error(projects.error.message);
        const project = projects.value[0];
        if (!project) return "";
        const sessions = await window.zpi.listSessions(project.id);
        if (!sessions.ok) throw new Error(sessions.error.message);
        return sessions.value[0]?.id ?? "";
      });
    await expect.poll(sessionId).not.toBe("");
    const id = await sessionId();
    let editor = page.getByLabel("消息", { exact: true });
    // Capture the model context before exercising the independently refreshed picker.
    await editor.fill("Initialize the resource directory");
    await editor.press("Enter");
    await expect(page.getByText("Directory initialized", { exact: true })).toBeVisible();
    expect(server.requests).toHaveLength(1);
    await editor.fill("$");
    let panel = page.getByRole("listbox", { name: "技能", exact: true });
    const expectedSkills = [...names, "visualize"].sort();
    await expect(panel.getByRole("option")).toHaveCount(expectedSkills.length);
    expect((await panel.locator("strong").allTextContents()).sort()).toEqual(expectedSkills);
    await expect(page.locator(".command-hint")).toHaveText("输入内容以搜索技能");
    const option = panel.getByRole("option", { name: /^ke-db 工作区 · 线上 MySQL/ });
    await expect(option.locator("svg")).toHaveClass(/lucide-wand-sparkles/);
    await expect(option.locator("svg")).toHaveAttribute("width", "14");
    await expect(option.locator("svg")).toHaveAttribute("stroke-width", "1.5");
    for (const width of [1200, 820]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        BrowserWindow.getAllWindows()[0].setBounds({ width, height: 850 });
      }, width);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        const layout = await option.evaluate((el) => {
          const name = el.querySelector("strong") as HTMLElement;
          const description = el.querySelector("span") as HTMLElement;
          const icon = el.querySelector("svg") as SVGElement;
          return {
            nameWidth: name.clientWidth,
            nameContent: name.scrollWidth,
            descriptionWidth: description.clientWidth,
            descriptionContent: description.scrollWidth,
            color: getComputedStyle(icon).color,
            nameColor: getComputedStyle(name).color,
            iconHeight: icon.getBoundingClientRect().height,
          };
        });
        expect(layout.nameWidth).toBeGreaterThanOrEqual(layout.nameContent);
        expect(layout.descriptionContent).toBeGreaterThan(layout.descriptionWidth);
        expect(layout.descriptionWidth).toBeGreaterThan(0);
        expect(layout.color).toBe(layout.nameColor);
        expect(layout.iconHeight).toBe(14);
        await page.screenshot({
          animations: "disabled",
          path: `test-results/skill-suggestions-${width}-${theme}.png`,
        });
      }
    }
    const dock = await page.locator(".composer").boundingBox();
    await editor.press("ArrowUp");
    await expect(panel.getByRole("option").last()).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByRole("option").last()).toBeInViewport();
    expect(await panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await page.locator(".composer").boundingBox()).toEqual(dock);
    await editor.press("ArrowDown");
    await expect(panel.getByRole("option").first()).toBeInViewport();
    // Include the hyphen so the bundled visualize description cannot also match the subsequence.
    await editor.fill("$gr-wdoc");
    await expect(panel.locator("strong")).toHaveText("grill-with-docs");
    await editor.fill("$只读查库");
    await expect(panel.locator("strong")).toHaveText("ke-db");
    await expect(page.locator(".command-hint")).toHaveCount(0);
    await editor.fill("$线库");
    await expect(panel.getByRole("option")).toHaveCount(0);
    await expect(panel).toHaveText("暂无匹配技能");
    await editor.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(editor).toHaveText("$线库");
    for (const [trigger, key] of [
      ["$", "Enter"],
      ["¥", "Tab"],
      ["￥", "click"],
    ]) {
      await editor.fill(`前文 ${trigger}ke-db`);
      await expect(option).toBeVisible();
      if (key === "click") await option.click();
      else await editor.press(key);
      await expect(editor).toBeFocused();
      await expect(editor.locator(".inline-mention.skill")).toHaveText("ke-db");
      await expect(editor).toHaveText("前文 ke-db ");
      await expect(panel).toHaveCount(0);
      await page.keyboard.type("后文");
      await expect(editor).toHaveText("前文 ke-db 后文");
    }
    const originalPath = await page.evaluate(async (id) => {
      const result = await window.zpi.listSessionSkills(id);
      if (!result.ok) throw new Error(result.error.message);
      const skill = result.value.skills.find((skill) => skill.name === "ke-db");
      if (!skill) throw new Error("Missing skill");
      return skill.path;
    }, id);
    expect(originalPath).toBe(await realpath(join(root, "ke-db", "SKILL.md")));
    const canonical = `前文 [$ke-db](${originalPath}) 后文`;
    await expect
      .poll(() => page.evaluate((id) => window.zpi.getDraft(id), id))
      .toMatchObject({
        ok: true,
        value: { text: canonical },
      });
    // Draft mentions retain their paths, but the picker discovers current sources after cold resume.
    await rm(root, { recursive: true });
    await app.close();
    app = await launchDesktop({ dir, url: server.url });
    page = await app.firstWindow();
    editor = page.getByLabel("消息", { exact: true });
    panel = page.getByRole("listbox", { name: "技能", exact: true });
    await expect(editor.locator(".inline-mention.skill")).toHaveText("ke-db");
    await expect(editor.locator(".inline-mention.skill")).toHaveCSS("--mention-mask", /skill\.svg/);
    await expect(editor).toHaveText("前文 ke-db 后文");
    await expect(editor.locator(".inline-mention.skill")).toHaveAttribute(
      "data-markdown",
      `[$ke-db](${originalPath})`,
    );
    await editor.fill("$只读查库");
    await expect(panel.getByRole("option")).toHaveCount(0);
    await expect(panel).toHaveText("暂无匹配技能");
    await editor.fill("$ke-db");
    await expect(panel.getByRole("option", { name: /^ke-db 用户 · User version/ })).toBeVisible();
    await editor.press("Tab");
    await expect(editor.locator(".inline-mention.skill")).toHaveAttribute(
      "data-markdown",
      `[$ke-db](${await realpath(join(dir, ".zpi", "skills", "ke-db", "SKILL.md"))})`,
    );
    expect(server.requests).toHaveLength(1);
  } finally {
    await runCleanup([
      () => rm(dir, { recursive: true, force: true }),
      () => server.close(),
      () => app?.close(),
    ]);
  }
});
