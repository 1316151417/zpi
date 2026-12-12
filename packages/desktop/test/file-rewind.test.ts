import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEditTool, type FileChange } from "@zpi-dev/coding-agent";
import { expect, it, vi } from "vitest";
import { applyFileRewind, planFileRewind } from "../src/main/file-rewind.ts";
import { fixture } from "./helpers/context-fixture.ts";

it("restores a BOM file byte-for-byte from an edit checkpoint", async () => {
  const f = await fixture();
  const cwd = await realpath(f.workspace);
  const path = join(cwd, "bom.txt");
  const snapshots = join(f.dir, "snapshots");
  const before = Buffer.from("\uFEFFold text\r\n");
  await writeFile(path, before);
  const result = await createEditTool(cwd, snapshots).execute("edit", {
    path,
    edits: [{ oldText: "old", newText: "new" }],
  });
  const change = (result.details as unknown as { fileChange: FileChange }).fileChange;
  expect(await readFile(change.beforeFile as string)).toEqual(before);
  expect(await readFile(change.afterFile as string)).toEqual(await readFile(path));
  const plan = await planFileRewind([change], snapshots, cwd);
  expect(plan.conflicts).toEqual([]);
  expect(await applyFileRewind(plan, () => {})).toEqual([]);
  expect(await readFile(path)).toEqual(before);
});

it("file reset rolls back all files if transcript commit fails, and rechecks concurrent edits before any write", async () => {
  const f = await fixture();
  const workspace = await realpath(f.workspace),
    root = join(f.dir, "snapshots");
  await mkdir(root);
  const modified = join(workspace, "modified.txt"),
    created = join(workspace, "created.txt"),
    before = join(root, "before");
  await writeFile(modified, "agent");
  await writeFile(created, "created");
  await writeFile(before, "original");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const plan = await planFileRewind(
    [
      {
        path: modified,
        operation: "modified",
        toolCallId: "modify",
        beforeHash: hash("original"),
        afterHash: hash("agent"),
        beforeFile: before,
      },
      {
        path: created,
        operation: "created",
        toolCallId: "create",
        beforeHash: null,
        afterHash: hash("created"),
      },
    ],
    root,
    workspace,
  );
  expect(plan.conflicts).toEqual([]);
  await expect(
    applyFileRewind(plan, async () => {
      expect(readFileSync(modified, "utf8")).toBe("original");
      expect(existsSync(created)).toBe(false);
      await Promise.resolve();
      throw new Error("transcript disk full");
    }),
  ).rejects.toThrow("disk full");
  expect(await readFile(modified, "utf8")).toBe("agent");
  expect(await readFile(created, "utf8")).toBe("created");
  await writeFile(modified, "external");
  const commit = vi.fn();
  expect(await applyFileRewind(plan, commit)).toEqual([{ path: modified, reason: "当前文件已被外部修改" }]);
  expect(commit).not.toHaveBeenCalled();
  expect(await readFile(modified, "utf8")).toBe("external");
  expect(await readFile(created, "utf8")).toBe("created");
});

for (const kind of ["modified", "created", "deleted", "directory", "symlink"] as const) {
  it(`preserves a concurrent ${kind} file on commit failure and still rolls back unrelated files`, async () => {
    const f = await fixture();
    const path = join(f.workspace, "changed.txt"),
      other = join(f.workspace, "other.txt");
    const target = join(f.workspace, "target.txt");
    await writeFile(path, "agent");
    await writeFile(other, "other agent");
    await writeFile(target, "external target");
    const plan = {
      conflicts: [],
      files: [
        {
          path: other,
          current: Buffer.from("other agent"),
          before: Buffer.from("other original"),
          mode: 0o600,
        },
        {
          path,
          current: Buffer.from("agent"),
          before: kind === "created" ? null : Buffer.from("original"),
          mode: 0o600,
        },
      ],
    };
    await expect(
      applyFileRewind(plan, async () => {
        if (kind === "deleted" || kind === "directory" || kind === "symlink") await rm(path);
        if (kind === "directory") await mkdir(path);
        else if (kind === "symlink") await symlink(target, path);
        else if (kind !== "deleted") await writeFile(path, "concurrent edit");
        throw new Error("transcript commit failed");
      }),
    ).rejects.toThrow(`部分文件未回滚：${path}`);
    expect(await readFile(other, "utf8")).toBe("other agent");
    expect(await readFile(target, "utf8")).toBe("external target");
    if (kind === "deleted") expect(existsSync(path)).toBe(false);
    else if (kind === "directory") expect((await lstat(path)).isDirectory()).toBe(true);
    else if (kind === "symlink") expect((await lstat(path)).isSymbolicLink()).toBe(true);
    else expect(await readFile(path, "utf8")).toBe("concurrent edit");
  });
}

it.each(["symlink", "directory", "hardlink"] as const)(
  "rechecks a rewind destination replaced by a %s after preflight before applying any change",
  async (replacement) => {
    const f = await fixture();
    const workspace = await realpath(f.workspace);
    const parent = join(workspace, "dir");
    const original = join(workspace, "moved");
    const outside = join(f.dir, "other");
    await mkdir(parent);
    await mkdir(outside);
    const file = join(parent, "created");
    const other = join(workspace, "other");
    const external = join(outside, "created");
    for (const path of [file, other, external]) await writeFile(path, "same");
    const plan = await planFileRewind(
      [other, file].map((path) => ({
        path,
        operation: "created",
        toolCallId: path,
        beforeHash: null,
        afterHash: createHash("sha256").update("same").digest("hex"),
      })),
      join(f.dir, "snapshots"),
      workspace,
    );
    expect(plan.conflicts).toEqual([]);
    if (replacement === "hardlink") await link(file, join(outside, "alias"));
    else {
      await rename(parent, original);
      if (replacement === "symlink") await symlink(outside, parent);
      else {
        await mkdir(parent);
        await writeFile(file, "same");
      }
    }
    const commit = vi.fn();
    expect(await applyFileRewind(plan, commit)).toEqual([{ path: file, reason: "当前文件已被外部修改" }]);
    expect(commit).not.toHaveBeenCalled();
    for (const path of [file, other, external]) expect(await readFile(path, "utf8")).toBe("same");
    if (replacement !== "hardlink") expect(await readFile(join(original, "created"), "utf8")).toBe("same");
  },
);

it.each(["created", "modified"] as const)(
  "does not restore a %s file into a redirected directory if transcript commit fails",
  async (operation) => {
    const f = await fixture();
    const workspace = await realpath(f.workspace);
    const parent = join(workspace, "dir");
    const outside = join(f.dir, "other");
    await mkdir(parent);
    await mkdir(outside);
    const path = join(parent, "file");
    const external = join(outside, "file");
    const other = join(workspace, "other");
    await writeFile(path, "agent");
    await writeFile(other, "second");
    const before = operation === "created" ? null : Buffer.from("original");
    if (before) await writeFile(external, before);
    const plan = {
      conflicts: [],
      files: [
        { path: other, current: Buffer.from("second"), before: null, mode: 0o600 },
        { path, current: Buffer.from("agent"), before, mode: 0o600 },
      ],
    };
    await expect(
      applyFileRewind(plan, async () => {
        await rename(parent, join(workspace, "moved"));
        await symlink(outside, parent);
        throw new Error("transcript commit failed");
      }),
    ).rejects.toThrow(`部分文件未回滚：${path}`);
    if (before) expect(await readFile(external)).toEqual(before);
    else expect(existsSync(external)).toBe(false);
    expect(await readFile(other, "utf8")).toBe("second");
  },
);
