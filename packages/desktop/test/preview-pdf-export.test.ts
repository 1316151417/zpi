import {
  chmod,
  type FileHandle,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { maxPreviewPdfBytes, PreviewPdfExporter, previewPdfOptions } from "../src/main/preview-pdf-export.ts";

const pdf = () => new Uint8Array(Buffer.from("%PDF-1.7\nmock presentation\n%%EOF"));
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function fixture() {
  const print = vi.fn(async () => pdf());
  const ready = vi.fn(async (_sessionId: string) => true);
  const chooseFile = vi.fn(
    async (_name: string): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true }),
  );
  const write = vi.fn(async (file: FileHandle, bytes: Uint8Array) => writeFile(file, bytes));
  return {
    exporter: new PreviewPdfExporter({ ready, print, chooseFile, write }),
    ready,
    print,
    chooseFile,
    write,
  };
}
async function destination() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-pdf-export-"));
  directories.push(dir);
  const chosen = join(dir, "chosen.pdf");
  const native = fixture();
  native.chooseFile.mockResolvedValue({ canceled: false, filePath: chosen });
  const save = async () => native.exporter.save(await native.exporter.print("session-a"), "deck.pdf");
  return { dir, chosen, native, save };
}
test("uses CSS paper size, backgrounds and zero margins as the reference", () => {
  expect(previewPdfOptions).toEqual({
    printBackground: true,
    preferCSSPageSize: true,
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
  });
});
test("saves exactly the generated PDF only to the mocked user-selected temporary path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-pdf-export-"));
  directories.push(dir);
  const chosen = join(dir, "chosen.pdf");
  const native = fixture();
  native.chooseFile.mockResolvedValue({ canceled: false, filePath: chosen });
  const data = await native.exporter.print("session-a");
  expect(await native.exporter.save(data, "../../deck.pdf")).toEqual({ canceled: false, path: chosen });
  expect(native.chooseFile).toHaveBeenCalledExactlyOnceWith("deck.pdf");
  expect(await readFile(chosen)).toEqual(Buffer.from(data));
  await expect(native.exporter.save(data, "deck.pdf")).rejects.toThrow("不匹配");
  expect(native.write).toHaveBeenCalledTimes(1);
});
test("cancel closes the request without a write and next export works", async () => {
  const native = fixture();
  const data = await native.exporter.print("session-a");
  expect(await native.exporter.save(data, "deck.pptx")).toEqual({ canceled: true });
  expect(native.write).not.toHaveBeenCalled();
  await expect(native.exporter.save(data, "deck.pdf")).rejects.toThrow("不匹配");
  expect(await native.exporter.print("session-a")).toEqual(data);
});
test("rejects forged PDF, arbitrary bytes, oversized payloads, malformed names and save without print", async () => {
  const native = fixture();
  await expect(native.exporter.save(pdf(), "deck.pdf")).rejects.toThrow("不匹配");
  const data = await native.exporter.print("session-a");
  await expect(native.exporter.save(Buffer.from("%PDF-1.7 forged"), "deck.pdf")).rejects.toThrow("不匹配");
  await expect(native.exporter.save(new Uint8Array(10), "deck.pdf")).rejects.toThrow("只允许");
  await expect(native.exporter.save(new Uint8Array(maxPreviewPdfBytes + 1), "deck.pdf")).rejects.toThrow(
    "50 MiB",
  );
  await expect(native.exporter.save(data, "bad\0name")).rejects.toThrow("文件名");
  expect(native.chooseFile).not.toHaveBeenCalled();
  expect(native.write).not.toHaveBeenCalled();
});
test("print failure clears the lock and never reuses a stale PDF", async () => {
  const native = fixture();
  const old = await native.exporter.print("session-a");
  native.print.mockRejectedValueOnce(new Error("print failed"));
  await expect(native.exporter.print("session-a")).rejects.toThrow("print failed");
  await expect(native.exporter.save(old, "deck.pdf")).rejects.toThrow("不匹配");
  expect(await native.exporter.print("session-a")).toEqual(old);
});
test("blocks repeated print and save while a print is in progress", async () => {
  const native = fixture();
  let resolve!: (value: Uint8Array<ArrayBuffer>) => void;
  native.print.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const first = native.exporter.print("session-a");
  await expect(native.exporter.print("session-a")).rejects.toThrow("正在导出");
  await expect(native.exporter.save(pdf(), "deck.pdf")).rejects.toThrow("正在导出");
  resolve(pdf());
  await first;
  expect(native.print).toHaveBeenCalledTimes(1);
});
test("blocks concurrent export while the dialog is open and recovers from write errors", async () => {
  const { native, chosen } = await destination();
  const data = await native.exporter.print("session-a");
  let resolve!: (value: { canceled: boolean; filePath?: string }) => void;
  native.chooseFile.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const saving = native.exporter.save(data, "deck.pdf");
  await expect(native.exporter.print("session-a")).rejects.toThrow("正在导出");
  await expect(native.exporter.save(data, "deck.pdf")).rejects.toThrow("正在导出");
  native.write.mockRejectedValueOnce(new Error("disk full"));
  resolve({ canceled: false, filePath: chosen });
  await expect(saving).rejects.toThrow("disk full");
  expect(await native.exporter.print("session-a")).toEqual(data);
});

test.each(["existing", "new"] as const)(
  "a partial write leaves the %s PDF destination untouched",
  async (kind) => {
    const { dir, chosen, native, save } = await destination();
    if (kind === "existing") await writeFile(chosen, "original document");
    native.write.mockImplementationOnce(async (file, bytes) => {
      await writeFile(file, bytes.subarray(0, 8));
      throw new Error("disk full");
    });
    await expect(save()).rejects.toThrow("disk full");
    expect(await readdir(dir)).toEqual(kind === "existing" ? ["chosen.pdf"] : []);
    if (kind === "existing") expect(await readFile(chosen, "utf8")).toBe("original document");
    await expect(save()).resolves.toEqual({ canceled: false, path: chosen });
    expect(await readFile(chosen)).toEqual(Buffer.from(pdf()));
  },
);

test("a short successful write is not published", async () => {
  const { dir, chosen, native, save } = await destination();
  await writeFile(chosen, "original document");
  native.write.mockImplementationOnce(async (file, bytes) => writeFile(file, bytes.subarray(0, 8)));
  await expect(save()).rejects.toThrow();
  expect(await readFile(chosen, "utf8")).toBe("original document");
  expect(await readdir(dir)).toEqual(["chosen.pdf"]);
});

test.each(["existing", "new"])(
  "rejects a same-size staged change beyond the first chunk for the %s PDF",
  async (kind) => {
    const { dir, chosen, native, save } = await destination();
    if (kind === "existing") await writeFile(chosen, "original");
    const data = new Uint8Array(256 * 1024 + 17);
    data.set(pdf());
    native.print.mockResolvedValue(data);
    native.write.mockImplementationOnce(async (file, bytes) => {
      await file.writeFile(bytes);
      await file.write(Uint8Array.of(88), 0, 1, bytes.byteLength - 1);
    });
    await expect(save()).rejects.toThrow("临时文件");
    expect(await readdir(dir)).toEqual(kind === "existing" ? ["chosen.pdf"] : []);
    if (kind === "existing") expect(await readFile(chosen, "utf8")).toBe("original");
    await expect(save()).resolves.toEqual({ canceled: false, path: chosen });
    expect((await readFile(chosen)).equals(data)).toBe(true);
  },
);

test("an in-place change when closing the verified PDF still blocks publication", async () => {
  const { dir, chosen, native, save } = await destination();
  await writeFile(chosen, "original");
  native.write.mockImplementationOnce(async (file, bytes) => {
    await file.writeFile(bytes);
    const close = file.close.bind(file);
    vi.spyOn(file, "close").mockImplementationOnce(async () => {
      try {
        await file.write(Uint8Array.of(88), 0, 1, 0);
        await file.utimes(1, 1);
      } finally {
        await close();
      }
    });
  });
  await expect(save()).rejects.toThrow("临时文件");
  expect(await readFile(chosen, "utf8")).toBe("original");
  expect(await readdir(dir)).toEqual(["chosen.pdf"]);
});

test("failure to sync a complete PDF releases the staging file and preserves the original", async () => {
  const { dir, chosen, native, save } = await destination();
  await writeFile(chosen, "original");
  native.write.mockImplementationOnce(async (file, bytes) => {
    await file.writeFile(bytes);
    vi.spyOn(file, "sync").mockRejectedValueOnce(new Error("flush failed"));
  });
  await expect(save()).rejects.toThrow("flush failed");
  expect(await readFile(chosen, "utf8")).toBe("original");
  expect(await readdir(dir)).toEqual(["chosen.pdf"]);
});

test("does not publish or delete a file substituted at the staging path", async () => {
  const { dir, chosen, native, save } = await destination();
  await writeFile(chosen, "original");
  let replacement = "";
  native.write.mockImplementationOnce(async (file, bytes) => {
    await file.writeFile(bytes);
    const name = (await readdir(dir)).find((name) => name.endsWith(".tmp"));
    if (!name) throw new Error("missing staging file");
    replacement = join(dir, name);
    await unlink(replacement);
    await writeFile(replacement, "external");
  });
  await expect(save()).rejects.toThrow("临时文件");
  expect(await readFile(chosen, "utf8")).toBe("original");
  expect(await readFile(replacement, "utf8")).toBe("external");
});

test("overwrites the selected symlink target without replacing the link or broadening file permissions", async () => {
  const { dir, chosen, save } = await destination();
  const original = join(dir, "deck.pdf");
  await writeFile(original, "old");
  await chmod(original, 0o640);
  await symlink("deck.pdf", chosen);
  expect(await save()).toEqual({ canceled: false, path: chosen });
  expect(await readlink(chosen)).toBe("deck.pdf");
  expect((await stat(original)).mode & 0o777).toBe(0o640);
  expect(await readFile(original)).toEqual(Buffer.from(pdf()));
  expect((await readdir(dir)).sort()).toEqual(["chosen.pdf", "deck.pdf"]);
});

test.each(["directory", "dangling", "hardlink", "read-only"])(
  "does not replace a %s destination",
  async (kind) => {
    const { dir, chosen, save } = await destination();
    if (kind === "directory") await mkdir(chosen);
    else if (kind === "dangling") await symlink("missing.pdf", chosen);
    else {
      await writeFile(chosen, "old");
      if (kind === "hardlink") await link(chosen, join(dir, "other.pdf"));
      else await chmod(chosen, 0o400);
    }
    const before = await readdir(dir);
    const identity = (await lstat(chosen)).ino;
    await expect(save()).rejects.toThrow();
    expect(await readdir(dir)).toEqual(before);
    expect((await lstat(chosen)).ino).toBe(identity);
    if (kind === "hardlink" || kind === "read-only") expect(await readFile(chosen, "utf8")).toBe("old");
  },
);

test.each(["existing", "new"])("does not overwrite a concurrent edit to the %s destination", async (kind) => {
  const { dir, chosen, native, save } = await destination();
  if (kind === "existing") await writeFile(chosen, "old");
  native.write.mockImplementationOnce(async (file, bytes) => {
    await writeFile(chosen, "concurrent user edit");
    await writeFile(file, bytes);
  });
  await expect(save()).rejects.toThrow();
  expect(await readFile(chosen, "utf8")).toBe("concurrent user edit");
  expect(await readdir(dir)).toEqual(["chosen.pdf"]);
});

test("does not redirect a save if a symlink moves during the write", async () => {
  const { dir, chosen, native, save } = await destination();
  const first = join(dir, "first.pdf");
  const second = join(dir, "second.pdf");
  await writeFile(first, "first");
  await writeFile(second, "second");
  await symlink(first, chosen);
  native.write.mockImplementationOnce(async (file, bytes) => {
    await unlink(chosen);
    await symlink(second, chosen);
    await writeFile(file, bytes);
  });
  await expect(save()).rejects.toThrow();
  expect(await readlink(chosen)).toBe(second);
  expect(await readFile(first, "utf8")).toBe("first");
  expect(await readFile(second, "utf8")).toBe("second");
  expect((await readdir(dir)).sort()).toEqual(["chosen.pdf", "first.pdf", "second.pdf"]);
});

test("concurrent exporters to the same destination cannot both begin writing", async () => {
  const { chosen, native, save } = await destination();
  await writeFile(chosen, "old");
  const other = fixture();
  other.chooseFile.mockResolvedValue({ canceled: false, filePath: chosen });
  const second = await other.exporter.print("session-b");
  native.write.mockImplementationOnce(async (file, bytes) => {
    await expect(other.exporter.save(second, "other.pdf")).rejects.toThrow();
    expect(other.write).not.toHaveBeenCalled();
    await writeFile(file, bytes);
  });
  await expect(save()).resolves.toEqual({ canceled: false, path: chosen });
  expect(await readFile(chosen)).toEqual(Buffer.from(pdf()));
});

test("an unready print host never invokes native printing and releases the lock", async () => {
  const native = fixture();
  native.ready.mockResolvedValueOnce(false);
  await expect(native.exporter.print("session-a")).rejects.toThrow("尚未就绪");
  expect(native.ready).toHaveBeenCalledWith("session-a");
  expect(native.print).not.toHaveBeenCalled();
  expect(await native.exporter.print("session-a")).toEqual(pdf());
});
