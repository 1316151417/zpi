import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { planFileRewind } from "../src/core/file-rewind.ts";
import * as snapshots from "../src/core/tools/file-change.ts";
import { createEditTool, createWriteTool } from "../src/core/tools/index.ts";
import * as files from "../src/core/tools/pi/utils/read-file.ts";
import { temp } from "./helpers/workspace-fixture.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const edits = [{ oldText: "before", newText: "after" }];

test("a text edit cannot silently re-encode unrelated non-UTF-8 bytes; explicit replacement still works", async () => {
  const cwd = await temp();
  const path = join(cwd, "legacy.txt");
  const original = Buffer.concat([Buffer.from("before\n"), Buffer.from([0xff, 0x80])]);
  await writeFile(path, original);
  await expect(createEditTool(cwd).execute("edit", { path, edits })).rejects.toThrow(/UTF-8/i);
  expect(await readFile(path)).toEqual(original);
  await createWriteTool(cwd).execute("write", { path, content: "replacement" });
  expect(await readFile(path, "utf8")).toBe("replacement");
});

test("valid UTF-8 edits preserve the BOM, replacement characters and embedded NUL bytes", async () => {
  const cwd = await temp();
  const path = join(cwd, "source.txt");
  await writeFile(path, "\uFEFFbefore\r\n字\uFFFD\0");
  await createEditTool(cwd).execute("edit", { path, edits });
  expect(await readFile(path)).toEqual(Buffer.from("\uFEFFafter\r\n字\uFFFD\0"));
});

test("cancelling while observing an overwrite leaves the original file untouched", async () => {
  const cwd = await temp();
  const path = join(cwd, "source.txt");
  await writeFile(path, "before");
  const controller = new AbortController();
  const read = snapshots.beforeFile;
  vi.spyOn(snapshots, "beforeFile").mockImplementationOnce(async (target) => {
    const bytes = await read(target);
    controller.abort();
    return bytes;
  });
  const tool = createWriteTool(cwd);
  await expect(tool.execute("write", { path, content: "after" }, controller.signal)).rejects.toThrow(
    /abort/i,
  );
  expect(await readFile(path, "utf8")).toBe("before");
  await tool.execute("next", { path, content: "retry" });
  expect(await readFile(path, "utf8")).toBe("retry");
});

test("an edit records its validated bytes without a separate unchecked read before writing", async () => {
  const cwd = await temp();
  const path = join(cwd, "source.txt");
  await writeFile(path, "before");
  const read = files.readRegularFile;
  let beforeReads = 0;
  vi.spyOn(files, "readRegularFile").mockImplementation(async (target) => {
    const snapshot = await read(target);
    if (snapshot.bytes.toString() === "before" && ++beforeReads > 2) {
      // An external write between conflict validation and an additional preimage read.
      await writeFile(target, "external");
      return read(target);
    }
    return snapshot;
  });
  const result = await createEditTool(cwd, join(cwd, "snapshots")).execute("edit", { path, edits });
  const { fileChange } = result.details as unknown as { fileChange: snapshots.FileChange };
  expect(await readFile(fileChange.beforeFile as string, "utf8")).toBe("before");
  expect(beforeReads).toBe(2);
  expect(await readFile(path, "utf8")).toBe("after");
});

test("a user's save during the edit still fails the final conflict check", async () => {
  const cwd = await temp();
  const path = join(cwd, "source.txt");
  await writeFile(path, "before");
  const read = files.readRegularFile;
  vi.spyOn(files, "readRegularFile").mockImplementationOnce(async (target) => {
    const initial = await read(target);
    await writeFile(target, "external");
    return initial;
  });
  await expect(createEditTool(cwd).execute("edit", { path, edits })).rejects.toThrow(
    "File changed while preparing edits",
  );
  expect(await readFile(path, "utf8")).toBe("external");
});

test("a failed write records the partial file even when the requested bytes were different", async () => {
  const cwd = await temp();
  const path = join(cwd, "source.txt");
  await writeFile(path, "partial");
  const change = await snapshots.recordFileChange(
    path,
    "write",
    Buffer.from("before"),
    join(cwd, "snapshots"),
    true,
    Buffer.from("partial and more"),
  );
  expect(change?.failed).toBe(true);
  expect(await readFile(change?.afterFile as string, "utf8")).toBe("partial");
});

test.each(["edit", "write"])(
  "%s records only its own version if a user saves immediately afterward",
  async (kind) => {
    const cwd = await temp();
    const path = join(cwd, "source.txt");
    const output = join(cwd, "snapshots");
    await writeFile(path, "before");
    const record = snapshots.recordFileChange;
    vi.spyOn(snapshots, "recordFileChange").mockImplementationOnce(async (...args) => {
      expect(await readFile(path, "utf8")).toBe("after");
      await writeFile(path, "external");
      return record(...args);
    });
    const result =
      kind === "edit"
        ? await createEditTool(cwd, output).execute(kind, { path, edits })
        : await createWriteTool(cwd, output).execute(kind, { path, content: "after" });
    const { fileChange } = result.details as unknown as { fileChange: snapshots.FileChange };
    expect(await readFile(path, "utf8")).toBe("external");
    expect(await readFile(fileChange.afterFile as string, "utf8")).toBe("after");
    expect(await planFileRewind([fileChange])).toMatchObject({
      files: [],
      conflicts: [{ path: fileChange.path, reason: "当前文件已被外部修改" }],
    });
  },
);
