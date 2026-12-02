import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
import { isJsonObject } from "@zpi-dev/ai";
import type { FileChange, SessionEntry, SnapshotPaths } from "@zpi-dev/coding-agent";
import { patchLineCounts, readFileBounded } from "@zpi-dev/coding-agent";
import type { DiffItem } from "../shared/bridge.ts";
import { isPathInside } from "./path-bounds.ts";

export function entryFileChange(entry: SessionEntry): FileChange | undefined {
  if (
    entry.type !== "message" ||
    entry.message.role !== "toolResult" ||
    !isJsonObject(entry.message.details) ||
    !isJsonObject(entry.message.details.fileChange)
  )
    return undefined;
  return {
    ...(entry.message.details.fileChange as unknown as FileChange),
    failed: entry.message.isError || Boolean(entry.message.details.fileChange.failed),
  };
}

async function snapshotPath(path: string, root: string, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const [actual, directory] = await Promise.all([realpath(path), realpath(root)]);
  if (!isPathInside(directory, actual)) throw new Error("invalid_input: 文件快照不属于此任务或超限");
  const info = await stat(actual);
  if (!info.isFile() || info.size > maxBytes) throw new Error("invalid_input: 文件快照不属于此任务或超限");
  return actual;
}
export async function readFileSnapshot(
  path: string,
  root: string,
  maxBytes = 4 * 1024 * 1024,
): Promise<Buffer> {
  return readFileBounded(await snapshotPath(path, root, maxBytes), maxBytes);
}
/** Forked history owns its snapshots, so deleting its parent cannot break file previews. */
export async function relocateSnapshotPaths(
  changes: Iterable<SnapshotPaths>,
  sourceRoot: string,
  targetRoot: string,
) {
  const paths = new Map<string, Promise<{ path: string | null; reason?: string }>>();
  let directory: Promise<string | undefined> | undefined;
  const copy = async (path: string, maxBytes: number) => {
    let content: Buffer;
    try {
      content = await readFileSnapshot(path, sourceRoot, maxBytes);
    } catch (error) {
      return { path: null, reason: `文件快照不可用：${String(error)}` };
    }
    directory ??= mkdir(targetRoot, { recursive: true });
    await directory;
    let target = join(targetRoot, basename(path));
    try {
      await writeFile(target, content, { flag: "wx", mode: 0o600 });
    } catch (error) {
      // Legacy paths in different subdirectories can have the same basename.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      target = join(targetRoot, randomUUID());
      await writeFile(target, content, { flag: "wx", mode: 0o600 });
    }
    return { path: target };
  };
  for (const change of changes) {
    const keys = ["beforeFile", "afterFile", "patchFile"] as const;
    // Bound concurrent IO to a single change and drain all writes before a failed fork is cleaned up.
    const results = await Promise.allSettled(
      keys.map((key) => {
        const path = change[key];
        if (typeof path !== "string") return undefined;
        const maxBytes = (key === "patchFile" ? 8 : 4) * 1024 * 1024;
        const cacheKey = `${maxBytes}:${path}`;
        const existing = paths.get(cacheKey);
        if (existing) return existing;
        const pending = copy(path, maxBytes);
        paths.set(cacheKey, pending);
        return pending;
      }),
    );
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      if (!result.value) continue;
      change[keys[i]] = result.value.path;
      if (result.value.reason) change.reason = result.value.reason;
    }
  }
}
// Serialize one-shot workers across requests; opening several panes must not fan out CPU work.
let pendingPatch: Promise<unknown> = Promise.resolve();
function createFilePatch(
  path: string,
  created: boolean,
  before: string,
  after: string,
  signal?: AbortSignal,
) {
  const job = pendingPatch.then(async () => {
    signal?.throwIfAborted();
    const worker = new Worker(
      new URL(import.meta.url.endsWith(".ts") ? "./diff-worker.ts" : "./diff-worker.js", import.meta.url),
      { workerData: { path, created, before, after } },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", (code) => reject(new Error(`diff worker exited before replying (${code})`)));
        // Covers worker startup/failure as well as diff's cooperative computation budget.
        timer = setTimeout(() => resolve(undefined), 5000);
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
      });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
      await worker.terminate();
    }
  });
  pendingPatch = job.then(
    () => {},
    () => {},
  );
  return job;
}
export interface FileChangesOptions {
  includePatch?: boolean;
  includeStats?: boolean;
  maxPatchBytes?: number;
  signal?: AbortSignal;
}
/** Same semantics as ZCode taskChangeSummary: original before -> final after per file. */
export async function fileChanges(
  changes: FileChange[],
  root: string,
  area: string,
  { includePatch = true, includeStats = false, maxPatchBytes = Infinity, signal }: FileChangesOptions = {},
): Promise<DiffItem[]> {
  const groups = new Map<string, FileChange[]>();
  for (const change of changes) {
    const group = groups.get(change.path);
    if (group) group.push(change);
    else groups.set(change.path, [change]);
  }
  const result: DiffItem[] = [];
  for (const [path, writes] of groups) {
    signal?.throwIfAborted();
    const first = writes[0],
      last = writes.at(-1) as FileChange;
    if (last.afterFile && (first.beforeHash === null || first.beforeFile)) {
      try {
        const [beforeBytes, afterBytes] = await Promise.all([
          first.beforeFile ? readFileSnapshot(first.beforeFile, root) : Buffer.alloc(0),
          readFileSnapshot(last.afterFile, root),
        ]);
        if (beforeBytes.equals(afterBytes) && first.beforeHash !== null) continue;
        if (
          beforeBytes.includes(0) ||
          afterBytes.includes(0) ||
          !isUtf8(beforeBytes) ||
          !isUtf8(afterBytes)
        ) {
          result.push({
            id: `file:${path}`,
            path,
            status: first.beforeHash === null ? "created" : "modified",
            area,
            failed: writes.some((c) => c.failed),
            reason: "二进制或非 UTF-8 文件，无法内联比较",
          });
          continue;
        }
        const before = beforeBytes.toString("utf8"),
          after = afterBytes.toString("utf8");
        // Defer large inputs before computing a patch that would only be stripped for IPC.
        const deferred = !includePatch || beforeBytes.length + afterBytes.length > maxPatchBytes;
        const patch =
          deferred && !includeStats
            ? undefined
            : await createFilePatch(path, first.beforeHash === null, before, after, signal);
        const patchAvailable = deferred || (patch !== undefined && Buffer.byteLength(patch) > maxPatchBytes);
        const stats = includeStats && patch !== undefined ? patchLineCounts(patch) : undefined;
        result.push({
          id: `file:${path}`,
          path,
          status: first.beforeHash === null ? "created" : "modified",
          area,
          patch: patchAvailable ? undefined : patch,
          ...(patchAvailable ? { patchAvailable: true } : {}),
          failed: writes.some((c) => c.failed),
          ...(stats ? { added: stats.additions, removed: stats.deletions } : {}),
          ...(!patch && !patchAvailable ? { reason: "文件已变化，比对超时" } : {}),
        });
      } catch (error) {
        signal?.throwIfAborted();
        result.push({
          id: `file:${path}`,
          path,
          status: last.operation,
          area,
          failed: writes.some((c) => c.failed),
          reason: `文件快照不可用：${String(error)}`,
          snapshotUnavailable: true,
        });
      }
    } else {
      for (const change of writes) {
        let patch = change.patch,
          reason = change.reason,
          // Old fork records only persisted the diagnostic; translate it at the projection boundary.
          snapshotUnavailable = reason?.startsWith("文件快照不可用") ?? false,
          patchAvailable = false;
        if (!patch && change.patchFile) {
          try {
            const actual = await snapshotPath(change.patchFile, root, 8 * 1024 * 1024);
            if (!includeStats && (!includePatch || (await stat(actual)).size > maxPatchBytes))
              patchAvailable = true;
            else patch = (await readFileBounded(actual, 8 * 1024 * 1024)).toString("utf8");
          } catch (error) {
            reason = `文件快照不可用：${String(error)}`;
            snapshotUnavailable = true;
          }
        }
        let stats: { additions: number; deletions: number } | undefined;
        if (includeStats && patch) {
          try {
            stats = patchLineCounts(patch);
          } catch {
            // Malformed legacy patches remain inspectable without invented counts.
          }
        }
        if (patch && (!includePatch || Buffer.byteLength(patch) > maxPatchBytes)) {
          patchAvailable = true;
          patch = undefined;
        }
        result.push({
          id: `operation:${change.toolCallId}`,
          path,
          status: change.operation,
          area,
          patch,
          ...(patchAvailable ? { patchAvailable: true } : {}),
          reason,
          ...(snapshotUnavailable ? { snapshotUnavailable: true } : {}),
          failed: change.failed,
          ...(stats ? { added: stats.additions, removed: stats.deletions } : {}),
        });
      }
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
