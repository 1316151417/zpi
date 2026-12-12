import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { link, lstat, open, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  createEditTool,
  createEditToolDefinition,
  createWriteTool,
  createWriteToolDefinition,
} from "../src/core/tools/index.ts";
import { temp } from "./helpers/workspace-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), writeFile: vi.fn(fs.writeFile) };
});

afterEach(() => vi.resetAllMocks());

const kinds = ["write", "edit", "write definition", "edit definition"];
function run(kind: string, cwd: string, path: string, signal?: AbortSignal) {
  const params = { path, content: "after", edits: [{ oldText: "before", newText: "after" }] };
  if (kind === "write") return createWriteTool(cwd).execute("write", params, signal);
  if (kind === "edit") return createEditTool(cwd).execute("edit", params, signal);
  if (kind === "write definition") return createWriteToolDefinition(cwd).execute("write", params, signal);
  return createEditToolDefinition(cwd).execute("edit", params, signal);
}

// Intercept the final writable open, whether explicit or implicit in writeFile(path).
async function onWriteOpen(path: string, action: () => Promise<void>) {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const once = vi.fn(action);
  vi.mocked(open).mockImplementation(async (file, flags, mode) => {
    if (file === path && typeof flags === "number" && flags & (constants.O_WRONLY | constants.O_RDWR))
      await once();
    return fs.open(file, flags, mode);
  });
  vi.mocked(writeFile).mockImplementation(async (file, data, options) => {
    if (file === path) await once();
    await fs.writeFile(file, data, options);
  });
  return once;
}

for (const replacement of ["symlink", "fifo", "hard link"]) {
  test.skipIf(process.platform === "win32").each(kinds)(
    `%s rejects a last-moment ${replacement} replacement`,
    async (kind) => {
      const cwd = await realpath(await temp());
      const path = join(cwd, "target"),
        other = join(cwd, "other"),
        pipe = join(cwd, "pipe");
      await writeFile(path, "before");
      await writeFile(other, "external");
      // Holding a reader makes the pre-fix write complete without blocking the test worker.
      if (replacement === "fifo") expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
      const reader =
        replacement === "fifo" ? await open(pipe, constants.O_RDONLY | constants.O_NONBLOCK) : undefined;
      try {
        const swap = await onWriteOpen(path, async () => {
          await unlink(path);
          if (reader) await rename(pipe, path);
          else if (replacement === "symlink") await symlink(other, path);
          else await link(other, path);
        });
        await expect(run(kind, cwd, path)).rejects.toThrow(/regular file|target changed/i);
        expect(swap).toHaveBeenCalledOnce();
        expect(await readFile(other, "utf8")).toBe("external");
        if (reader) {
          expect((await lstat(path)).isFIFO()).toBe(true);
          expect((await reader.read(Buffer.alloc(16))).bytesRead).toBe(0);
        } else if (replacement === "symlink") expect((await lstat(path)).isSymbolicLink()).toBe(true);
        else expect((await lstat(path)).ino).toBe((await lstat(other)).ino);
      } finally {
        await reader?.close();
      }
    },
  );
}

test.each(kinds)("%s keeps an existing hard link intact if cancelled during open", async (kind) => {
  const cwd = await realpath(await temp());
  const path = join(cwd, "file"),
    alias = join(cwd, "alias");
  await writeFile(path, "before");
  await link(path, alias);
  const controller = new AbortController();
  const abort = await onWriteOpen(path, async () => controller.abort());
  await expect(run(kind, cwd, path, controller.signal)).rejects.toThrow(/aborted/i);
  expect(abort).toHaveBeenCalledOnce();
  expect(await readFile(alias, "utf8")).toBe("before");
  expect(await readFile(path, "utf8")).toBe("before");
  vi.resetAllMocks();
  await run(kind, cwd, path);
  expect(await readFile(alias, "utf8")).toBe("after");
  expect((await lstat(path)).ino).toBe((await lstat(alias)).ino);
});

test("an observed create cannot overwrite a file that appeared after the snapshot", async () => {
  const cwd = await realpath(await temp());
  const path = join(cwd, "new");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  await onWriteOpen(path, async () => fs.writeFile(path, "external"));
  await expect(run("write", cwd, path)).rejects.toThrow(/EEXIST|target changed/i);
  expect(await readFile(path, "utf8")).toBe("external");
});

test("an exclusively created file is finished and recorded when stop arrives during open", async () => {
  const cwd = await realpath(await temp());
  const path = join(cwd, "new");
  const controller = new AbortController();
  const abort = await onWriteOpen(path, async () => controller.abort());
  const result = await run("write", cwd, path, controller.signal);
  expect(abort).toHaveBeenCalledOnce();
  expect(result.details).toMatchObject({ fileChange: { path, operation: "created" } });
  expect(await readFile(path, "utf8")).toBe("after");
});

test("a failure after truncation records the actual partial bytes", async () => {
  const cwd = await realpath(await temp());
  const path = join(cwd, "file");
  await writeFile(path, "before");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (file) => {
    await fs.writeFile(file, "partial");
    throw new Error("disk full");
  });
  const result = await createWriteTool(cwd, join(cwd, "snapshots")).execute("partial", {
    path,
    content: "partial and more",
  });
  expect(result.isError).toBe(true);
  expect(result.content).toMatchObject([{ text: expect.stringContaining("disk full") }]);
  const { fileChange } = result.details as {
    fileChange: { beforeFile: string; afterFile: string; failed: boolean };
  };
  expect(fileChange.failed).toBe(true);
  expect(await readFile(fileChange.beforeFile, "utf8")).toBe("before");
  expect(await readFile(path, "utf8")).toBe("partial");
  expect(await readFile(fileChange.afterFile, "utf8")).toBe("partial");
});
