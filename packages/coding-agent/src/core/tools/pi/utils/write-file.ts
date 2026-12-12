import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open, writeFile } from "node:fs/promises";
import type { MutationTarget } from "../file-mutation-queue.ts";

// Check at safe boundaries. An abort listener must never release the queue mid-write.
export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Operation aborted");
}

export interface WriteObservation {
  started?: boolean;
  after?: Buffer;
}

// A failed sequential write can leave a prefix of the requested bytes. Read
// from the still-open file rather than a pathname that may now be unrelated.
async function verifiedPrefix(file: FileHandle, requested: Buffer) {
  const { size } = await file.stat();
  if (size > requested.length) return;
  const chunk = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
  for (let offset = 0; offset < size; ) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(size - offset, chunk.length), offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(requested.subarray(offset, offset + bytesRead)))
      return;
    offset += bytesRead;
  }
  return requested.subarray(0, size);
}

/** The mutation queue resolves intentional aliases before this final open. */
export async function writeRegularFile(
  target: MutationTarget,
  content: string | Buffer,
  expected: BigIntStats | null,
  signal?: AbortSignal,
  observation?: WriteObservation,
) {
  const { path } = target;
  // No O_TRUNC: opening the wrong target must not already destroy its contents.
  const flags =
    (observation ? constants.O_RDWR : constants.O_WRONLY) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const openFile = async () => {
    await target.check(expected);
    if (expected && !expected.isFile()) throw new Error("File mutation requires a regular file");
    throwIfAborted(signal);
    const file = await open(path, expected ? flags : flags | constants.O_CREAT | constants.O_EXCL).catch(
      (error) => {
        if (error.code === "ELOOP" || error.code === "ENXIO")
          throw new Error("File mutation requires a regular file", { cause: error });
        throw error;
      },
    );
    if (!expected && observation) observation.started = true;
    return file;
  };
  const file = expected ? await openFile() : await target.create(openFile);
  try {
    if (expected) {
      const actual = await file.stat({ bigint: true });
      if (!actual.isFile()) throw new Error("File mutation requires a regular file");
      if (
        actual.dev !== expected.dev ||
        actual.ino !== expected.ino ||
        actual.mtimeNs !== expected.mtimeNs ||
        actual.ctimeNs !== expected.ctimeNs ||
        actual.size !== expected.size
      )
        throw new Error(`File target changed while opening: ${path}. Read it again before retrying.`);
      throwIfAborted(signal);
      await file.truncate(0);
      if (observation) observation.started = true;
    }
    // Once created or truncated, finish the write even on stop.
    try {
      await writeFile(file, content);
      if (observation && Buffer.isBuffer(content)) observation.after = content;
    } catch (error) {
      if (observation && Buffer.isBuffer(content)) {
        try {
          observation.after = await verifiedPrefix(file, content);
        } catch (verificationError) {
          throw new AggregateError(
            [error, verificationError],
            `${String(error)}; partial write verification failed: ${String(verificationError)}`,
          );
        }
      }
      throw error;
    }
  } finally {
    await file.close();
  }
}
