import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { planFileRewind } from "../src/core/file-rewind.ts";
import * as snapshots from "../src/core/tools/file-change.ts";
import { createWriteTool } from "../src/core/tools/index.ts";
import { temp } from "./helpers/workspace-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

test.each(["replace", "save"])(
  "a user %s during partial write failure cannot be attributed to the failed tool",
  async (mode) => {
    const cwd = await realpath(await temp());
    const path = join(cwd, "file");
    const other = join(cwd, "other");
    await writeFile(path, "before");
    await writeFile(other, "external");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(writeFile).mockImplementationOnce(async (file) => {
      await fs.writeFile(file, "part");
      throw new Error("disk full");
    });
    const record = snapshots.recordFileChange;
    vi.spyOn(snapshots, "recordFileChange").mockImplementationOnce(async (...args) => {
      expect(await readFile(path, "utf8")).toBe("part");
      if (mode === "replace") await rename(other, path);
      else await writeFile(path, "external");
      return record(...args);
    });
    const result = await createWriteTool(cwd, join(cwd, "snapshots")).execute("failure", {
      path,
      content: "partial write",
    });
    expect(result.isError).toBe(true);
    const { fileChange } = result.details as unknown as { fileChange: snapshots.FileChange };
    expect(fileChange.failed).toBe(true);
    expect(await readFile(fileChange.afterFile as string, "utf8")).toBe("part");
    const plan = await planFileRewind([fileChange]);
    expect(plan.files).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(1);
    expect(await readFile(path, "utf8")).toBe("external");
  },
);

test("an in-place external save before failure acknowledgement cannot become a checkpoint", async () => {
  const cwd = await temp();
  const path = join(cwd, "file");
  await writeFile(path, "before");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (file) => {
    await fs.writeFile(file, "part");
    await fs.writeFile(path, "user");
    throw new Error("disk full");
  });
  const result = await createWriteTool(cwd, join(cwd, "snapshots")).execute("failure", {
    path,
    content: "partial write",
  });
  expect(result.isError).toBe(true);
  expect(result.content).toMatchObject([{ text: expect.stringMatching(/disk full.*\n.*不能安全回退/) }]);
  expect(result.details).toBeUndefined();
  expect(await readFile(path, "utf8")).toBe("user");
});

test.each([0, 65539])("a verified %i-byte prefix remains recoverable", async (length) => {
  const cwd = await temp();
  const path = join(cwd, "file");
  const partial = "x".repeat(length);
  await writeFile(path, "before");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (file) => {
    await fs.writeFile(file, partial);
    throw new Error("disk full");
  });
  const result = await createWriteTool(cwd, join(cwd, "snapshots")).execute("failure", {
    path,
    content: `${partial}more`,
  });
  expect(result.isError).toBe(true);
  expect(result.content).toMatchObject([{ text: expect.stringContaining("disk full") }]);
  expect(await readFile(path, "utf8")).toBe(partial);
  const { fileChange } = result.details as unknown as { fileChange: snapshots.FileChange };
  expect(fileChange.failed).toBe(true);
  expect(await readFile(fileChange.beforeFile as string, "utf8")).toBe("before");
  expect(await readFile(fileChange.afterFile as string, "utf8")).toBe(partial);
  const plan = await planFileRewind([fileChange]);
  expect(plan.conflicts).toEqual([]);
  expect(plan.files).toHaveLength(1);
  expect(plan.files[0].before?.toString()).toBe("before");
});
