import { spawnSync } from "node:child_process";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Check } from "typebox/value";
import { expect, test } from "vitest";
import { directory } from "../../coding-agent/test/helpers/session-fixture.ts";
import { Tasks } from "../src/tasks.ts";
import { canonicalTools } from "../src/tools.ts";

test.skipIf(process.platform === "win32")(
  "Edit replace_all rejects a FIFO through a symlink without waiting for a writer",
  async () => {
    const cwd = await directory();
    const pipe = join(cwd, "pipe");
    expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
    await symlink(pipe, join(cwd, "alias"));
    // A blocking open must not hold the test worker's filesystem thread after a failed assertion.
    const source = new URL("../src/tools.ts", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { canonicalTools } from ${JSON.stringify(source)};
      const cwd = process.argv[1];
      const edit = canonicalTools(cwd, cwd, () => ({cwd}), {}, {tools: () => []}).find(tool => tool.name === "Edit");
      try {
        await edit.execute("edit", {file_path: "alias", old_string: "old", new_string: "new", replace_all: true});
      } catch (error) { console.log(error.message); }
    `,
        cwd,
      ],
      { timeout: 3000, encoding: "utf8" },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain("requires a regular file");
  },
);

test.each([
  {
    label: "BOM and mixed line endings",
    bytes: Buffer.from("\ufeffold\r\nold\n"),
    after: "\ufeffnew\r\nnew\n",
  },
  { label: "invalid UTF-8", bytes: Buffer.from([0xff, 0x61]), error: "not valid UTF-8" },
  { label: "a file without a match", bytes: Buffer.from("unrelated"), error: "old_string was not found" },
])("Edit replace_all preserves $label", async ({ bytes, after, error }) => {
  const cwd = await directory();
  const file = join(cwd, "file");
  await writeFile(file, bytes);
  const edit = canonicalTools(cwd, cwd, () => ({ cwd }) as never, {}, new Tasks()).find(
    (tool) => tool.name === "Edit",
  );
  if (!edit) throw new Error("Missing Edit");
  const editing = edit.execute(
    "edit",
    {
      file_path: file,
      old_string: "old",
      new_string: "new",
      replace_all: true,
    },
    undefined,
    undefined,
    undefined as never,
  );
  if (error) {
    await expect(editing).rejects.toThrow(error);
    expect(await readFile(file)).toEqual(bytes);
  } else {
    await editing;
    expect(await readFile(file, "utf8")).toBe(after);
  }
});

test.each([
  { name: "Glob", input: { pattern: "**/*.ts", path: "/missing-sdk-search-path" } },
  {
    name: "Grep",
    input: {
      pattern: "lookup",
      path: "/missing-sdk-search-path",
      glob: "**/*.ts",
      type: "ts",
      output_mode: "content",
      "-i": true,
      "-n": false,
      "-A": 1,
      "-B": 0,
      "-C": 2,
      context: 1,
      multiline: true,
      head_limit: 10,
      offset: 0,
    },
  },
])("$name retains its schema and fails explicitly as an unsupported placeholder", async ({ name, input }) => {
  const tool = canonicalTools(
    "/unused",
    "/unused/tool-output",
    () => {
      throw new Error("Placeholder must not access tool context");
    },
    {},
    new Tasks(),
  ).find((tool) => tool.name === name);
  if (!tool) throw new Error(`Missing ${name} placeholder`);
  expect(tool.label).toBe(name);
  expect(tool.metadata).toEqual({ readOnly: true, concurrentSafe: true });
  expect(Check(tool.parameters, input)).toBe(true);
  expect(Check(tool.parameters, {})).toBe(false);
  if (name === "Grep") {
    expect(Check(tool.parameters, { ...input, output_mode: "invalid" })).toBe(false);
    expect(Check(tool.parameters, { ...input, head_limit: -1 })).toBe(false);
  }
  await expect(
    tool.execute("search", input, new AbortController().signal, undefined, undefined as never),
  ).rejects.toThrow(/^暂不支持$/);
});
