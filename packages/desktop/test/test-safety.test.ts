import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { createPackage } from "@electron/asar";
import { expect, test } from "vitest";
import { automationContract } from "../../../tests/helpers/desktop-isolation.ts";
import { checkPackagedEntry } from "../../../tests/helpers/electron-executable.ts";
import { assertBackgroundCommand } from "../../../tests/helpers/test-command.ts";
import safetyCheck, { sourceViolations } from "../../../tests/safety-check.ts";

test("repository entry points obey desktop isolation constraints", safetyCheck);
test("an incomplete packaged build fails before Electron can open a native error dialog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-package-check-"));
  try {
    const source = join(dir, "app");
    const add = async (folder: string, file: string, text: string) => {
      await mkdir(join(source, folder), { recursive: true });
      await writeFile(join(source, folder, file), text);
    };
    await add("packages/desktop/dist/main", "index.js", automationContract);
    await add(
      "node_modules/sharp",
      "package.json",
      JSON.stringify({ dependencies: { "detect-libc": "2.1.2" } }),
    );
    const broken = join(dir, "broken.asar");
    await finished(await createPackage(source, broken));
    expect(() => checkPackagedEntry(broken)).toThrow("missing sharp dependency detect-libc");
    await add("node_modules/detect-libc", "package.json", "{}");
    const ready = join(dir, "ready.asar");
    await finished(await createPackage(source, ready));
    expect(() => checkPackagedEntry(ready)).not.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test.each(["--ui", "--ui-port=9001", "--debug", "--headed", "--config=other.ts", "-cother.ts"])(
  "rejects %s before loading Playwright",
  (arg) => expect(() => assertBackgroundCommand([arg], {})).toThrow("Default tests"),
);
test.each(["PWDEBUG", "ZPI_TEST_INTERACTIVE", "ZPI_TEST_SHOW_WINDOW"])("rejects ambient %s", (key) =>
  expect(() => assertBackgroundCommand([], { [key]: "1" })).toThrow("Default tests"),
);
test("accepts ordinary background runner options", () => {
  expect(() => assertBackgroundCommand(["hidden-window", "--list", "--repeat-each=2"], {})).not.toThrow();
});
test.each([
  ["tests/desktop/bypass.spec.ts", 'import { test } from "@playwright/test";'],
  ["scripts/bypass.mjs", 'import { _electron as runner } from "@playwright/test";'],
  ["scripts/bypass.mjs", "electron.launch({ args: [] })"],
  ["tests/desktop/paste.spec.ts", 'page.keyboard.press("Meta+v")'],
  ["packages/desktop/src/main/popup.ts", "new BrowserWindow({ show: true })"],
  ["packages/desktop/test/unsafe.test.ts", 'import { app } from "electron";'],
])("reports unsafe entry %s", (path, source) => expect(sourceViolations(path, source)).not.toEqual([]));
test("allows renderer focus and CDP input without OS automation", () => {
  expect(
    sourceViolations(
      "tests/desktop/composer.spec.ts",
      'await editor.focus(); await page.keyboard.press("Enter");',
    ),
  ).toEqual([]);
});
