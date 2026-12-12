import type { FileHandle } from "node:fs/promises";

/** Finish short reads on the same handle. A growing file can extend the read only up to maxLength. */
export async function readBytes(
  file: FileHandle,
  length: number,
  { offset = 0, maxLength = length } = {},
): Promise<Buffer> {
  let buffer = Buffer.alloc(Math.min(length, maxLength));
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await file.read(buffer, read, buffer.length - read, offset + read);
    if (!bytesRead) break;
    read += bytesRead;
    if (read === buffer.length && read < maxLength) {
      const expanded = Buffer.alloc(Math.min(read * 2, maxLength));
      buffer.copy(expanded);
      buffer = expanded;
    }
  }
  return buffer.subarray(0, read);
}
