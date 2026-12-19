import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** Read at most maxBytes + 1, including when a file grows after it was inspected. */
export async function readFileBounded(
  path: string,
  maxBytes: number,
  options?: { noFollow?: boolean; truncate?: boolean },
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= Number.MAX_SAFE_INTEGER)
    throw new Error("Invalid file byte limit");
  // Fail a raced FIFO open without occupying an fs worker waiting for a writer.
  const noFollow = options?.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0;
  if (options?.noFollow && !noFollow && (await lstat(path)).isSymbolicLink())
    throw new Error("Expected a regular file, found a symbolic link");
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow);
  try {
    // Reject known oversized inputs before allocating or reading their contents. The loop also guards growth.
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular file");
    if (!options?.truncate && info.size > maxBytes)
      throw new Error(`File exceeds the ${maxBytes} byte size limit`);
    const limit = options?.truncate ? maxBytes : maxBytes + 1;
    const chunks: Buffer[] = [];
    let length = 0;
    while (length < limit) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit - length));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) return Buffer.concat(chunks, length);
      length += bytesRead;
      if (length > maxBytes) throw new Error(`File exceeds the ${maxBytes} byte size limit`);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, length);
  } finally {
    await file.close();
  }
}
