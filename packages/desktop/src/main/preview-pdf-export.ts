import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { access, type FileHandle, link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const maxPreviewPdfBytes = 50 * 1024 * 1024;
export const previewPdfOptions = {
  printBackground: true,
  preferCSSPageSize: true,
  margins: { top: 0, bottom: 0, left: 0, right: 0 },
};

interface PdfExportServices {
  ready(sessionId: string): Promise<boolean>;
  print(): Promise<Uint8Array>;
  chooseFile(suggestedName: string): Promise<{ canceled: boolean; filePath?: string }>;
  write(file: FileHandle, bytes: Uint8Array): Promise<void>;
}

const saving = new Set<string>();

async function fileInfo(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function pdfTarget(path: string) {
  // Follow an existing link to its actual destination, never rename over the link itself.
  const selected = await fileInfo(path);
  if (!selected) return { target: join(await realpath(dirname(path)), basename(path)), current: undefined };
  const target = await realpath(path);
  const current = await lstat(target, { bigint: true });
  if (!sameFile(selected, selected.isSymbolicLink() ? await fileInfo(path) : current))
    throw new Error("storage: 保存期间目标文件已改变，请重新导出");
  if (!current.isFile() || current.nlink !== 1n)
    throw new Error("invalid_input: 请另存为普通文件，不能替换目录或具有多个硬链接的文件");
  if (!(current.mode & 0o222n)) throw new Error("invalid_input: 文件为只读，请另存为其他文件");
  await access(target, constants.W_OK);
  return { target, current };
}

function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

function sameVersion(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return sameFile(a, b) && a?.size === b?.size && a?.mtimeNs === b?.mtimeNs && a?.ctimeNs === b?.ctimeNs;
}

async function verifyPdf(file: FileHandle, bytes: Uint8Array) {
  // Compare the approved bytes through the original handle without buffering a second PDF.
  const chunk = Buffer.allocUnsafe(Math.min(bytes.byteLength, 256 * 1024));
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesRead } = await file.read(
      chunk,
      0,
      Math.min(chunk.length, bytes.byteLength - offset),
      offset,
    );
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead)))
      throw new Error("storage: PDF 临时文件被修改或写入不完整");
    offset += bytesRead;
  }
}

async function savePdf(path: string, bytes: Uint8Array, write: PdfExportServices["write"]) {
  const { target, current } = await pdfTarget(path);
  if (saving.has(target)) throw new Error("busy: 正在保存此 PDF");
  const temporary = join(dirname(target), `.zpi-pdf-${randomUUID()}.tmp`);
  saving.add(target);
  let staged: BigIntStats | undefined;
  try {
    const file = await open(temporary, "wx+", 0o600);
    try {
      staged = await file.stat({ bigint: true });
      await write(file, bytes);
      if (current && (current.uid !== staged.uid || current.gid !== staged.gid))
        await file.chown(Number(current.uid), Number(current.gid));
      await file.chmod(current ? Number(current.mode & 0o777n) : 0o666 & ~process.umask());
      await file.sync();
      staged = await file.stat({ bigint: true });
      await verifyPdf(file, bytes);
    } finally {
      await file.close();
    }

    const [latest, written] = await Promise.all([pdfTarget(path), lstat(temporary, { bigint: true })]);
    if (!sameVersion(staged, written) || written.nlink !== 1n || written.size !== BigInt(bytes.byteLength))
      throw new Error("storage: PDF 临时文件被修改或写入不完整");
    if (latest.target !== target || !sameVersion(current, latest.current))
      throw new Error("storage: 保存期间目标文件已改变，请重新导出");
    // Rename atomically replaces an approved existing file. A new destination
    // must still be absent at the instant it is published.
    if (current) {
      await rename(temporary, target);
      staged = undefined;
    } else await link(temporary, target);
  } finally {
    saving.delete(target);
    if (staged && sameFile(staged, await fileInfo(temporary))) await unlink(temporary);
  }
}

export class PreviewPdfExporter {
  private busy = false;
  private pending: Buffer | undefined;

  private readonly services: PdfExportServices;

  constructor(services: PdfExportServices) {
    this.services = services;
  }

  async print(sessionId: string): Promise<Uint8Array> {
    if (this.busy) throw new Error("busy: 正在导出 PDF");
    this.busy = true;
    this.pending = undefined;
    try {
      if (!(await this.services.ready(sessionId))) throw new Error("invalid_input: 演示文稿打印页面尚未就绪");
      const data = await this.services.print();
      this.validate(data);
      this.pending = Buffer.from(data);
      return new Uint8Array(data);
    } finally {
      this.busy = false;
    }
  }

  async save(data: unknown, suggestedName: string): Promise<{ canceled: boolean; path?: string }> {
    if (this.busy) throw new Error("busy: 正在导出 PDF");
    this.validate(data);
    // 只允许保存该窗口刚生成的 PDF，不将打印接口变成任意文件写入能力。
    if (!this.pending?.equals(data)) throw new Error("invalid_input: PDF 与当前导出结果不匹配，请重新导出");
    if (typeof suggestedName !== "string" || /[\0\r\n]/.test(suggestedName))
      throw new Error("invalid_input: PDF 文件名无效");
    const name = basename(suggestedName.replaceAll("\\", "/")).trim().slice(0, 120);
    const filename = `${name.replace(/\.pdf$/i, "") || "presentation"}.pdf`;
    this.busy = true;
    const bytes = this.pending;
    this.pending = undefined;
    try {
      const choice = await this.services.chooseFile(filename);
      if (choice.canceled || !choice.filePath) return { canceled: true };
      await savePdf(choice.filePath, bytes, this.services.write);
      return { canceled: false, path: choice.filePath };
    } finally {
      this.busy = false;
    }
  }

  private validate(data: unknown): asserts data is Uint8Array {
    if (!(data instanceof Uint8Array) || data.byteLength < 8 || data.byteLength > maxPreviewPdfBytes)
      throw new Error("invalid_input: PDF 内容无效或超过 50 MiB");
    if (Buffer.from(data.buffer, data.byteOffset, 5).toString("ascii") !== "%PDF-")
      throw new Error("invalid_input: 只允许保存 PDF");
  }
}
