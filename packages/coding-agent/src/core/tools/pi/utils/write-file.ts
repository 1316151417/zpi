import { type BigIntStats, constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";

/** The mutation queue resolves intentional aliases before this final open. */
export async function writeRegularFile(
  path: string,
  content: string | Buffer,
  mode: "create" | "replace" | "upsert",
  signal?: AbortSignal,
  onStart?: () => void,
) {
  let expected: BigIntStats | undefined;
  if (mode !== "create") {
    try {
      expected = await lstat(path, { bigint: true });
    } catch (error) {
      if (mode !== "upsert" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (expected && !expected.isFile()) throw new Error("File mutation requires a regular file");
  if (signal?.aborted) throw new Error("Operation aborted");
  // No O_TRUNC: opening the wrong target must not already destroy its contents.
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, expected ? flags : flags | constants.O_CREAT | constants.O_EXCL).catch(
    (error) => {
      if (error.code === "ELOOP" || error.code === "ENXIO")
        throw new Error("File mutation requires a regular file", { cause: error });
      throw error;
    },
  );
  try {
    if (expected) {
      const actual = await file.stat({ bigint: true });
      if (!actual.isFile()) throw new Error("File mutation requires a regular file");
      if (
        actual.dev !== expected.dev ||
        actual.ino !== expected.ino ||
        actual.mtimeNs !== expected.mtimeNs ||
        actual.size !== expected.size
      )
        throw new Error(`File target changed while opening: ${path}. Read it again before retrying.`);
      if (signal?.aborted) throw new Error("Operation aborted");
    }
    // An exclusive create already changed the filesystem. Once created or
    // truncated, finish the write and report its actual outcome even on stop.
    onStart?.();
    if (expected) await file.truncate(0);
    await writeFile(file, content);
  } finally {
    await file.close();
  }
}
