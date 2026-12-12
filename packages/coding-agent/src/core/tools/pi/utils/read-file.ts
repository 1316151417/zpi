import { type BigIntStats, constants } from "node:fs";
import { open } from "node:fs/promises";

export interface RegularFileSnapshot {
  bytes: Buffer;
  stat: BigIntStats;
}

/** Inspect the opened handle without waiting for a FIFO writer, including through symlinks. */
export async function readRegularFile(path: string): Promise<RegularFileSnapshot> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("File mutation requires a regular file");
    return { bytes: await file.readFile(), stat };
  } finally {
    await file.close();
  }
}
