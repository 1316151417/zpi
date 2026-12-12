import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createEditTool, createReadTool, createWriteTool } from "../src/core/tools/index.ts";
import { temp } from "./helpers/workspace-fixture.ts";

test("read prefers the actual Unicode filename while retaining screenshot and @file lookup", async () => {
  const cwd = await temp();
  const read = createReadTool(cwd);
  const screenshot = "Screenshot 10.00\u202fAM.txt";
  await writeFile(join(cwd, screenshot), "screenshot");
  const alias = await read.execute("alias", { path: "@Screenshot 10.00 AM.txt" });
  expect(alias.content[0]).toMatchObject({ text: "screenshot" });
  await writeFile(join(cwd, screenshot), "updated screenshot");
  await writeFile(join(cwd, "Screenshot 10.00 AM.txt"), "other");
  const actual = await read.execute("exact", { path: screenshot });
  expect(actual.content[0]).toMatchObject({ text: "updated screenshot" });
});

test("editing a full-width space path never changes its ordinary-space sibling", async () => {
  const cwd = await temp();
  const path = "文件\u3000甲.txt";
  const sibling = join(cwd, "文件 甲.txt");
  await writeFile(sibling, "before");
  await writeFile(join(cwd, path), "before");
  await createEditTool(cwd).execute("edit", { path, edits: [{ oldText: "before", newText: "after" }] });
  expect(await readFile(sibling, "utf8")).toBe("before");
  expect(await readFile(join(cwd, path), "utf8")).toBe("after");
});

test("writing a new non-breaking space path keeps an existing ordinary-space file intact", async () => {
  const cwd = await temp();
  const path = join(cwd, "notes\u00a0copy.txt");
  const sibling = join(cwd, "notes copy.txt");
  await writeFile(sibling, "existing");
  const result = await createWriteTool(cwd).execute("write", { path, content: "new" });
  expect(await readFile(sibling, "utf8")).toBe("existing");
  expect(await readFile(path, "utf8")).toBe("new");
  expect(result.details).toMatchObject({ fileChange: { operation: "created", beforeHash: null } });
});
