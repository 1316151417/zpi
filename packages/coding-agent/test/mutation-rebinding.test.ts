import { link, mkdir, readFile, readlink, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createEditTool, createWriteTool } from "../src/core/tools/index.ts";
import { withFileMutationQueue } from "../src/core/tools/pi/file-mutation-queue.ts";
import * as files from "../src/core/tools/pi/utils/read-file.ts";
import { temp } from "./helpers/workspace-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture(hardLink = false) {
  const cwd = await realpath(await temp());
  const original = join(cwd, "original");
  const other = join(cwd, "other");
  const path = join(cwd, "alias");
  // Identical bytes must not disguise a changed destination.
  await writeFile(original, "before");
  await writeFile(other, "before");
  if (hardLink) await link(original, path);
  else await symlink("original", path);
  const redirect = async () => {
    await unlink(path);
    if (hardLink) await link(other, path);
    else await symlink("other", path);
  };
  const run = (kind: string) =>
    kind === "write"
      ? createWriteTool(cwd).execute("write", { path, content: "after" })
      : createEditTool(cwd).execute("edit", { path, edits: [{ oldText: "before", newText: "after" }] });
  return { cwd, original, other, path, redirect, run };
}

test.each([
  ["hard link", "write"],
  ["hard link", "edit"],
  ...(process.platform === "win32" ? [] : [["symlink", "write"]]),
])("rebinding a %s while queued cannot redirect a pending %s", async (alias, kind) => {
  const f = await fixture(alias === "hard link");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = withFileMutationQueue(f.original, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const pending = f.run(kind);
  try {
    await withFileMutationQueue(join(f.cwd, "independent"), async () => {});
    await f.redirect();
  } finally {
    release.resolve();
    await first;
  }
  await expect(pending).rejects.toThrow(/target changed/i);
  expect(await readFile(f.original, "utf8")).toBe("before");
  expect(await readFile(f.other, "utf8")).toBe("before");
});

test.skipIf(process.platform === "win32").each(["write", "edit"])(
  "%s rejects a symlink redirected during preparation, preserving both files",
  async (kind) => {
    const f = await fixture();
    const read = files.readRegularFile;
    vi.spyOn(files, "readRegularFile").mockImplementationOnce(async (path) => {
      const bytes = await read(path);
      await f.redirect();
      return bytes;
    });
    await expect(f.run(kind)).rejects.toThrow(/target changed/i);
    expect(await readFile(f.original, "utf8")).toBe("before");
    expect(await readFile(f.other, "utf8")).toBe("before");
  },
);

test.skipIf(process.platform === "win32").each(["write", "edit"])(
  "%s records the written target if its alias changes immediately after writing",
  async (kind) => {
    const f = await fixture();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      await fs.writeFile(...args);
      await f.redirect();
    });
    const result = await f.run(kind);
    expect(await readFile(f.original, "utf8")).toBe("after");
    expect(await readFile(f.path, "utf8")).toBe("before");
    expect(result.details).toMatchObject({ fileChange: { path: f.original } });
  },
);

test.skipIf(process.platform === "win32")(
  "a dangling symlink respects parent references after a directory link",
  async () => {
    const cwd = await realpath(await temp());
    await mkdir(join(cwd, "sub", "actual"), { recursive: true });
    await symlink("sub/actual", join(cwd, "jump"));
    const path = join(cwd, "alias");
    await symlink("jump/../new", path);
    const sibling = join(cwd, "new");
    const target = join(cwd, "sub", "new");
    await writeFile(sibling, "unrelated");
    const result = await createWriteTool(cwd).execute("write", { path, content: "written" });
    expect(await readFile(sibling, "utf8")).toBe("unrelated");
    expect(await readlink(path)).toBe("jump/../new");
    expect(await readFile(target, "utf8")).toBe("written");
    expect(result.details).toMatchObject({ fileChange: { path: target, operation: "created" } });
  },
);

test.skipIf(process.platform === "win32").each(["missing/../original", "new/"])(
  "a dangling link through an invalid directory %s is not a writable file",
  async (link) => {
    const f = await fixture();
    await unlink(f.path);
    await symlink(link, f.path);
    // An invalid link cannot become a creation target. An exclusive open
    // rejects it before any write, without manufacturing a partial change.
    await expect(f.run("write")).rejects.toMatchObject({ code: "EEXIST", path: f.path });
    expect(await readlink(f.path)).toBe(link);
    expect(await readFile(f.original, "utf8")).toBe("before");
    await expect(readFile(join(f.cwd, "new"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test.skipIf(process.platform === "win32")(
  "custom operations retain logical paths even when local aliases change",
  async () => {
    const f = await fixture();
    const writes = vi.fn(async () => {});
    await createWriteTool(f.cwd, { operations: { mkdir: f.redirect, writeFile: writes } }).execute("write", {
      path: f.path,
      content: "remote",
    });
    const read = vi.fn(async () => Buffer.from("remote"));
    await createEditTool(f.cwd, {
      operations: { access: async () => {}, readFile: read, writeFile: writes },
    }).execute("edit", { path: f.path, edits: [{ oldText: "remote", newText: "changed" }] });
    expect(writes.mock.calls).toEqual([
      [f.path, "remote"],
      [f.path, "changed"],
    ]);
    expect(read.mock.calls).toEqual([[f.path], [f.path]]);
    expect(await readFile(f.original, "utf8")).toBe("before");
    expect(await readFile(f.other, "utf8")).toBe("before");
  },
);

test.skipIf(process.platform === "win32")(
  "an invalid UTF-8 link cannot select a replacement-character sibling",
  async () => {
    const cwd = await realpath(await temp());
    const sibling = join(cwd, "\uFFFD");
    const path = join(cwd, "alias");
    await writeFile(sibling, "unrelated");
    await symlink(Buffer.from([0xff]), path);
    await expect(createWriteTool(cwd).execute("write", { path, content: "written" })).rejects.toThrow(
      /UTF-8/,
    );
    expect(await readFile(sibling, "utf8")).toBe("unrelated");
    await unlink(path);
    await symlink("\uFFFD", path);
    const result = await createWriteTool(cwd).execute("valid", { path, content: "written" });
    expect(result.details).toMatchObject({ fileChange: { path: sibling } });
    expect(await readFile(sibling, "utf8")).toBe("written");
  },
);
