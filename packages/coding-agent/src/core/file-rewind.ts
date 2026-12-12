import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readFileBounded } from "./read-file-bounded.ts";
import type { FileChange } from "./tools/file-change.ts";

export interface FileRewindConflict {
  path: string;
  reason: string;
}
export interface FileRewindOptions {
  checkPath?(path: string): void | Promise<void>;
  readCheckpoint?(path: string): Promise<Buffer>;
}
const maxBytes = 4 * 1024 * 1024;
async function readCheckpoint(path: string): Promise<Buffer> {
  if (!(await lstat(path)).isFile()) throw new Error("无法读取文件 checkpoint");
  return readFileBounded(path, maxBytes);
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
interface FileIdentity {
  dev: number;
  ino: number;
  mode: number;
}
function identity({ dev, ino, mode }: FileIdentity): FileIdentity {
  return { dev, ino, mode };
}
function matchesIdentity(a: FileIdentity, b: FileIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}
interface RestoreFile {
  path: string;
  before: Buffer | null;
  current: Buffer;
  mode: number;
  parent?: { dev: number; ino: number };
  leaf?: FileIdentity;
}
export interface FileRewindPlan {
  files: RestoreFile[];
  conflicts: FileRewindConflict[];
}
/** Preflight every checkpoint before touching any workspace file or conversation entry. */
export async function planFileRewind(
  changes: readonly FileChange[],
  options: FileRewindOptions = {},
): Promise<FileRewindPlan> {
  const groups = new Map<string, FileChange[]>();
  for (const change of changes) {
    const group = groups.get(change.path) ?? [];
    group.push(change);
    groups.set(change.path, group);
  }
  const plan: FileRewindPlan = { files: [], conflicts: [] };
  for (const [path, writes] of groups) {
    try {
      const actual = await realpath(path);
      if (actual !== resolve(path)) throw new Error("旧 checkpoint 无法安全还原");
      await options.checkPath?.(actual);
      const first = writes[0],
        last = writes.at(-1) as FileChange;
      if (writes.some((write, i) => i > 0 && write.beforeHash !== writes[i - 1].afterHash))
        throw new Error("当前文件已被外部修改");
      const { dev, ino } = await lstat(dirname(actual));
      const info = await lstat(actual);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes)
        throw new Error("旧 checkpoint 无法安全还原");
      const current = await readFileBounded(actual, maxBytes);
      if (hash(current) !== last.afterHash) throw new Error("当前文件已被外部修改");
      let before: Buffer | null = null;
      if (first.beforeHash !== null) {
        if (!first.beforeFile) throw new Error("缺少文件 checkpoint");
        before = await (options.readCheckpoint ?? readCheckpoint)(first.beforeFile);
        if (hash(before) !== first.beforeHash) throw new Error("无法读取文件 checkpoint");
      }
      plan.files.push({
        path: actual,
        before,
        current,
        mode: info.mode,
        parent: { dev, ino },
        leaf: identity(info),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      plan.conflicts.push({ path, reason: code ? "无法读取当前文件" : (error as Error).message });
    }
  }
  return plan;
}
function matchesParent({ path, parent }: RestoreFile): boolean {
  const directory = dirname(path);
  // An ancestor can be redirected even when the leaf is a regular file with identical bytes.
  if (realpathSync(directory) !== directory) return false;
  const info = lstatSync(directory);
  return info.isDirectory() && (!parent || (info.dev === parent.dev && info.ino === parent.ino));
}
function matchesContents(fd: number, expected: Buffer): boolean {
  // Do not read unbounded data if the file grows between inspection and comparison.
  const bytes = Buffer.allocUnsafe(Math.min(expected.length + 1, 64 * 1024));
  let offset = 0;
  for (;;) {
    const n = readSync(fd, bytes, 0, bytes.length, offset);
    if (!n) return offset === expected.length;
    if (!bytes.subarray(0, n).equals(expected.subarray(offset, offset + n))) return false;
    offset += n;
  }
}
function sameFile(path: string, expected: Stats, strict = true) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current) return false;
  // Cleanup owns the original name even if the staging file gained an extra link.
  if (!strict) return current.dev === expected.dev && current.ino === expected.ino;
  return (
    current.nlink === 1 &&
    matchesIdentity(current, expected) &&
    current.size === expected.size &&
    current.ctimeMs === expected.ctimeMs
  );
}
function matchesFile(file: RestoreFile, expected: Buffer | null): boolean {
  if (!matchesParent(file)) return false;
  const leaf = lstatSync(file.path, { throwIfNoEntry: false });
  if (!leaf) return expected === null;
  if (!expected || !leaf.isFile() || leaf.nlink !== 1 || leaf.size !== expected.length) return false;
  if (file.leaf && !matchesIdentity(file.leaf, leaf)) return false;
  const fd = openSync(
    file.path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = fstatSync(fd);
    if (!matchesIdentity(info, leaf) || info.nlink !== 1) return false;
    return matchesContents(fd, expected) && sameFile(file.path, info);
  } finally {
    closeSync(fd);
  }
}
// Earlier replacements, staging and transcript publication can all yield to an external editor.
// Recheck this destination immediately before applying or compensating its own change.
function replaceFile(file: RestoreFile, expected: Buffer | null, content: Buffer | null): boolean {
  if (content === null) {
    if (!matchesFile(file, expected)) return false;
    rmSync(file.path);
    return true;
  }
  if (!matchesParent(file)) return false;
  const temporary = join(dirname(file.path), `.zpi-rewind-${randomUUID()}`);
  const fd = openSync(temporary, "wx+", 0o600);
  let staged: Stats | undefined;
  let renamed = false;
  try {
    try {
      staged = fstatSync(fd);
      writeFileSync(fd, content);
      fchmodSync(fd, file.mode & 0o777);
      staged = fstatSync(fd);
      if (!matchesContents(fd, content)) return false;
    } finally {
      // A late write error must surface before the destination changes.
      closeSync(fd);
    }
    if (!matchesFile(file, expected) || !sameFile(temporary, staged)) return false;
    if (expected === null) {
      // Restoring a removed file on rollback must not replace a newly created one.
      linkSync(temporary, file.path);
    } else {
      renameSync(temporary, file.path);
      renamed = true;
    }
    // Rollback and any later retry must match the file we actually installed.
    file.leaf = identity(staged);
    return true;
  } finally {
    if (staged && !renamed && sameFile(temporary, staged, false)) rmSync(temporary, { force: true });
  }
}
/** Keep workspace and transcript together; roll workspace back if the transcript cannot commit. */
export async function applyFileRewind(
  plan: FileRewindPlan,
  commit: () => void | Promise<void>,
): Promise<FileRewindConflict[]> {
  if (plan.conflicts.length) return plan.conflicts;
  const conflicts: FileRewindConflict[] = [];
  for (const file of plan.files) {
    try {
      if (!matchesFile(file, file.current)) throw new Error("当前文件已被外部修改");
    } catch (error) {
      conflicts.push({ path: file.path, reason: (error as Error).message });
    }
  }
  if (conflicts.length) return conflicts;
  const applied: RestoreFile[] = [];
  try {
    for (const file of plan.files) {
      const unchanged = file.before?.equals(file.current);
      const safe = unchanged ? matchesFile(file, file.current) : replaceFile(file, file.current, file.before);
      if (!safe) {
        conflicts.push({ path: file.path, reason: "当前文件已被外部修改" });
        throw new Error(`${file.path}: 当前文件已被外部修改`);
      }
      if (!unchanged) applied.push(file);
    }
    await commit();
  } catch (error) {
    const failures: Error[] = [];
    for (const file of applied.reverse()) {
      try {
        // commit() yields to other tasks and external editors. Never roll back over their newer content.
        if (!replaceFile(file, file.before, file.current)) throw new Error("文件已变化，已保留当前状态");
      } catch (cause) {
        failures.push(
          new Error(`${file.path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
        );
      }
    }
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        `文件回退提交失败：${String(error)}；部分文件未回滚：${failures.map((failure) => failure.message).join("；")}`,
        { cause: error },
      );
    if (conflicts.length) return conflicts;
    throw error;
  }
  return [];
}
