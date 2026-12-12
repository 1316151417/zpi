import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export function outputIdentity(file: BigIntStats) {
  return `${file.dev}:${file.ino}`;
}

/** Internal task outputs are regular files. Bound reads to the handle validated here. */
export async function openTaskOutput(path: string, expected?: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || (expected && outputIdentity(before) !== expected))
    throw new Error("任务输出文件已被替换或不是普通文件");
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || outputIdentity(actual) !== outputIdentity(before))
      throw new Error("任务输出文件已被替换或不是普通文件");
    return { file, size: Number(actual.size), links: actual.nlink };
  } catch (error) {
    await file.close();
    throw error;
  }
}
