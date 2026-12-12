// Adapted from Pi c20cb09772bf4e2590a316cb54514cef76df4293.
// Copyright (c) 2025 Mario Zechner. MIT license: licenses/third-party-notices.txt.
import { isUtf8 } from "node:buffer";
import type { BigIntStats } from "node:fs";
import { readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();
const MAX_SYMLINK_EXPANSIONS = 40;

function inodeKey(info: BigIntStats): string {
  return `inode:${info.dev}:${info.ino}`;
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function getMutationQueueKeys(filePath: string, includeIdentity = true): Promise<string[] | undefined> {
  const resolvedPath = resolve(filePath);
  let ancestor = resolvedPath;
  const missing: string[] = [];
  let symlinks = 0;
  while (true) {
    try {
      // Never let lossy decoding select a different, valid U+FFFD sibling.
      const bytes = await realpath(ancestor, { encoding: "buffer" });
      if (!isUtf8(bytes)) return;
      const target = bytes.toString();
      if (missing.length) return [join(target, ...missing)];
      if (!includeIdentity) return [target];
      // Keep the pathname lock across creation/replacement, and the inode lock
      // even for a single link: another link can be added while a write runs.
      const info = await stat(target, { bigint: true });
      return info.isFile() ? [target, inodeKey(info)] : [target];
    } catch (error) {
      // Custom operations may target a remote directory that is a local file.
      // Leave validity to the operation, as for other paths absent locally.
      if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return [resolvedPath];
      if (!isMissingPathError(error)) throw error;
      let target: string | undefined;
      try {
        const bytes = await readlink(ancestor, { encoding: "buffer" });
        if (!isUtf8(bytes)) return;
        target = bytes.toString();
      } catch (linkError) {
        if (
          !isMissingPathError(linkError) &&
          !(
            typeof linkError === "object" &&
            linkError !== null &&
            "code" in linkError &&
            linkError.code === "EINVAL"
          )
        )
          throw linkError;
      }
      if (target !== undefined) {
        if (++symlinks > MAX_SYMLINK_EXPANSIONS)
          throw Object.assign(new Error(`Too many symbolic links: ${filePath}`), { code: "ELOOP" });
        // realpath cannot resolve dangling links. Follow their relative target
        // without losing the missing suffix collected below a directory link.
        // Keep .. intact until the filesystem has followed any preceding links.
        ancestor = isAbsolute(target) ? target : `${dirname(ancestor)}${sep}${target}`;
        continue;
      }
      const name = basename(ancestor);
      // Missing directories cannot be collapsed out of a symlink target. Let the
      // filesystem reject the original path instead of inventing a writable one.
      if (name === "." || name === ".." || (!missing.length && ancestor.endsWith(sep))) return [resolvedPath];
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      // A missing file can still have symlinked parents. Canonicalize the
      // existing ancestor so aliases share a lock before and after creation.
      missing.unshift(name);
      ancestor = parent;
    }
  }
}

/** Use the same path and file identity for local permission checks and mutation locking. */
export async function resolveFileIdentity(filePath: string): Promise<{ path: string; inode?: string }> {
  const keys = await getMutationQueueKeys(filePath);
  if (!keys) throw new Error(`File target is not valid UTF-8: ${filePath}`);
  return { path: keys[0], inode: keys[1] };
}

export interface MutationTarget {
  path: string;
  check(snapshot?: BigIntStats | null): Promise<void>;
}

/**
 * Serialize file mutation operations targeting the same file.
 * Operations for different files still run in parallel.
 */
export async function withFileMutationQueue<T>(
  filePath: string,
  fn: (target: MutationTarget) => Promise<T>,
): Promise<T> {
  const registration = registrationQueue.then(async () => {
    const keys = (await getMutationQueueKeys(filePath)) ?? [resolve(filePath)];
    const currentQueue = Promise.all(keys.map((key) => fileMutationQueues.get(key)));
    const next = Promise.withResolvers<void>();
    for (const key of keys) fileMutationQueues.set(key, next.promise);
    return { keys, currentQueue, next };
  });
  registrationQueue = registration.then(
    () => undefined,
    () => undefined,
  );

  const { keys, currentQueue, next } = await registration;
  await currentQueue;
  try {
    // A queued alias can be rebound before the operation starts or while it
    // reads the file. Local writers validate it, then use the locked path for
    // both the write and its history. Remote operations own their own paths.
    return await fn({
      path: keys[0],
      async check(snapshot) {
        const current = await getMutationQueueKeys(filePath, false);
        if (!current) throw new Error(`File target is not valid UTF-8: ${filePath}`);
        // A replacement can keep the same canonical path and even the same
        // bytes. Compare the snapshot used for the write to the queued inode.
        if (
          current[0] !== keys[0] ||
          (keys[1] && snapshot !== undefined && (!snapshot || inodeKey(snapshot) !== keys[1]))
        )
          throw new Error(
            `File target changed while preparing mutation: ${filePath}. Read it again before retrying.`,
          );
      },
    });
  } finally {
    next.resolve();
    for (const key of keys) if (fileMutationQueues.get(key) === next.promise) fileMutationQueues.delete(key);
  }
}
