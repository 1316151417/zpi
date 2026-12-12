import { createHash } from "node:crypto";
import { closeSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyFileRewind, planFileRewind } from "../src/core/file-rewind.ts";
import { directory } from "./helpers/session-fixture.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    closeSync: vi.fn(fs.closeSync),
    renameSync: vi.fn(fs.renameSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
afterEach(() => {
  vi.mocked(closeSync).mockReset();
  vi.mocked(renameSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
});

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
async function prepare(created = false, mode?: number) {
  const dir = await realpath(await directory());
  const first = join(dir, "first");
  const second = join(dir, "second");
  const beforeFile = join(dir, "checkpoint");
  await writeFile(first, "agent");
  if (mode !== undefined) await chmod(first, mode);
  await writeFile(second, "agent");
  await writeFile(beforeFile, "before");
  const plan = await planFileRewind(
    [first, second].map((path) => ({
      path,
      toolCallId: path,
      operation: created && path === second ? "created" : "modified",
      beforeHash: created && path === second ? null : hash("before"),
      beforeFile,
      afterHash: hash("agent"),
    })),
  );
  expect(plan.conflicts).toEqual([]);
  const commit = vi.fn();
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { dir, first, second, plan, commit, fs };
}

const sameContentChanges = process.platform === "win32" ? ["replacement"] : ["replacement", "chmod"];
function fileState(path: string) {
  const { ino, mode } = statSync(path);
  return { ino, mode };
}
function changeWithoutEditing(fs: typeof import("node:fs"), path: string, change: string) {
  const previous = fileState(path);
  if (change === "replacement") {
    const replacement = `${path}.new`;
    fs.writeFileSync(replacement, fs.readFileSync(path));
    fs.chmodSync(replacement, previous.mode & 0o777);
    fs.renameSync(replacement, path);
  } else fs.chmodSync(path, 0o400);
  const saved = fileState(path);
  expect(saved.ino === previous.ino).toBe(change === "chmod");
  expect(saved.mode === previous.mode).toBe(change === "replacement");
  return saved;
}

it.each(sameContentChanges)("checks a created file for %s before starting any rewind", async (change) => {
  const { first, second, plan, commit, fs } = await prepare(true);
  const saved = changeWithoutEditing(fs, second, change);
  expect(await applyFileRewind(plan, commit)).toEqual([{ path: second, reason: "当前文件已被外部修改" }]);
  expect(commit).not.toHaveBeenCalled();
  expect(renameSync).not.toHaveBeenCalled();
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(second, "utf8")).toBe("agent");
  expect(fileState(second)).toEqual(saved);
});

it.each(sameContentChanges)("preserves a same-content %s during multi-file rewind", async (change) => {
  const { first, second, plan, commit, fs } = await prepare();
  let saved: ReturnType<typeof changeWithoutEditing> | undefined;
  vi.mocked(renameSync).mockImplementationOnce((from, to) => {
    fs.renameSync(from, to);
    saved = changeWithoutEditing(fs, second, change);
  });
  expect(await applyFileRewind(plan, commit)).toEqual([{ path: second, reason: "当前文件已被外部修改" }]);
  expect(commit).not.toHaveBeenCalled();
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(second, "utf8")).toBe("agent");
  expect(fileState(second)).toEqual(saved);
});

it.each(sameContentChanges)("protects a same-content %s while compensating failed commit", async (change) => {
  const { first, second, plan, fs } = await prepare();
  let saved: ReturnType<typeof changeWithoutEditing> | undefined;
  await expect(
    applyFileRewind(plan, async () => {
      saved = changeWithoutEditing(fs, second, change);
      throw new Error("commit failed");
    }),
  ).rejects.toThrow(`部分文件未回滚：${second}`);
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(second, "utf8")).toBe("before");
  expect(fileState(second)).toEqual(saved);
});

it("refreshes both restored identities for a retry after failed publication", async () => {
  const { first, second, plan, commit, fs } = await prepare(true);
  const before = fs.statSync(second).mode;
  await expect(
    applyFileRewind(plan, () => {
      throw new Error("commit failed");
    }),
  ).rejects.toThrow("commit failed");
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(second, "utf8")).toBe("agent");
  expect(fs.statSync(second).mode).toBe(before);
  expect(await applyFileRewind(plan, commit)).toEqual([]);
  expect(commit).toHaveBeenCalledOnce();
  expect(await readFile(first, "utf8")).toBe("before");
  await expect(readFile(second)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the original file when consecutive edits cancel each other out", async () => {
  const { first, second, commit, fs } = await prepare();
  const edit = { path: first, operation: "modified" as const, beforeFile: second };
  const plan = await planFileRewind([
    { ...edit, toolCallId: "one", beforeHash: hash("agent"), afterHash: hash("draft") },
    { ...edit, toolCallId: "two", beforeHash: hash("draft"), afterHash: hash("agent") },
  ]);
  const original = fs.statSync(first).ino;
  expect(await applyFileRewind(plan, commit)).toEqual([]);
  expect(commit).toHaveBeenCalledOnce();
  expect(renameSync).not.toHaveBeenCalled();
  expect(fs.statSync(first).ino).toBe(original);
});

it.each([false, true])(
  "preserves a later file saved while rewinding the first (created=%s)",
  async (created) => {
    const { dir, first, second, plan, commit, fs } = await prepare(created);
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      fs.renameSync(from, to);
      fs.writeFileSync(second, "saved");
    });
    expect(await applyFileRewind(plan, commit)).toEqual([{ path: second, reason: "当前文件已被外部修改" }]);
    expect(commit).not.toHaveBeenCalled();
    expect(await readFile(first, "utf8")).toBe("agent");
    expect(await readFile(second, "utf8")).toBe("saved");
    expect(readdirSync(dir).sort()).toEqual(["checkpoint", "first", "second"]);
  },
);

it.each(["destination", "temporary"] as const)(
  "rejects a replaced %s while writing a checkpoint",
  async (target) => {
    const { dir, first, second, plan, commit, fs } = await prepare();
    let stage = "";
    vi.mocked(writeFileSync).mockImplementationOnce((path, bytes, options) => {
      fs.writeFileSync(path, bytes, options);
      stage = join(dir, readdirSync(dir).find((name) => name.startsWith(".zpi-rewind-")) as string);
      const replaced = target === "temporary" ? stage : first;
      unlinkSync(replaced);
      fs.writeFileSync(replaced, "edited");
    });
    const conflicts = await applyFileRewind(plan, commit);
    expect(conflicts).toEqual([{ path: first, reason: "当前文件已被外部修改" }]);
    expect(commit).not.toHaveBeenCalled();
    expect(await readFile(first, "utf8")).toBe(target === "destination" ? "edited" : "agent");
    expect(await readFile(second, "utf8")).toBe("agent");
    if (target === "temporary") expect(await readFile(stage, "utf8")).toBe("edited");
    else await expect(readFile(stage)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("rolls back earlier files when closing a staged checkpoint fails", async () => {
  const { first, second, dir, fs, plan, commit } = await prepare();
  let staging: number | undefined;
  vi.mocked(writeFileSync).mockImplementation((fd, data, options) => {
    fs.writeFileSync(fd, data, options);
    if (typeof fd === "number" && vi.mocked(writeFileSync).mock.calls.length === 2) staging = fd;
  });
  vi.mocked(closeSync).mockImplementation((fd) => {
    fs.closeSync(fd);
    if (fd === staging) {
      staging = undefined;
      throw new Error("delayed write error");
    }
  });
  await expect(applyFileRewind(plan, commit)).rejects.toThrow("delayed write error");
  expect(commit).not.toHaveBeenCalled();
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(second, "utf8")).toBe("agent");
  expect(readdirSync(dir).sort()).toEqual(["checkpoint", "first", "second"]);
});

it("does not remove a new occupant of a staging path after a successful rename", async () => {
  const { first, plan, commit, fs } = await prepare();
  let former = "";
  vi.mocked(renameSync).mockImplementationOnce((from, to) => {
    fs.renameSync(from, to);
    former = String(from);
    fs.writeFileSync(former, "new file");
  });
  expect(await applyFileRewind(plan, commit)).toEqual([]);
  expect(commit).toHaveBeenCalledOnce();
  expect(await readFile(first, "utf8")).toBe("before");
  expect(await readFile(former, "utf8")).toBe("new file");
});

it("does not publish a staged checkpoint with a new external hard link", async () => {
  const { dir, first, plan, commit, fs } = await prepare();
  const other = join(dir, "other");
  vi.mocked(writeFileSync).mockImplementationOnce((path, bytes, options) => {
    fs.writeFileSync(path, bytes, options);
    const stage = readdirSync(dir).find((name) => name.startsWith(".zpi-rewind-"));
    if (!stage) throw new Error("missing staging path");
    fs.linkSync(join(dir, stage), other);
  });
  expect(await applyFileRewind(plan, commit)).toEqual([{ path: first, reason: "当前文件已被外部修改" }]);
  expect(commit).not.toHaveBeenCalled();
  expect(await readFile(first, "utf8")).toBe("agent");
  expect(await readFile(other, "utf8")).toBe("before");
});

it.skipIf(process.platform === "win32")(
  "preserves file permissions across replacement and rollback",
  async () => {
    const { first, plan, fs } = await prepare(false, 0o660);
    let permissions: number | undefined;
    await expect(
      applyFileRewind(plan, () => {
        permissions = fs.statSync(first).mode & 0o777;
        throw new Error("commit failed");
      }),
    ).rejects.toThrow("commit failed");
    expect(permissions).toBe(0o660);
    expect(fs.statSync(first).mode & 0o777).toBe(0o660);
  },
);
