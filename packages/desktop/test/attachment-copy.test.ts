import { link, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { AttachmentStore } from "../src/main/attachments.ts";

it("restores a queued image from its local bytes without searching history or rewriting healthy indexes", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-attachment-image-repair-"));
  try {
    const store = new AttachmentStore(root);
    const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
    const image = await store.import("task", "queued.png", bytes);
    const index = join(root, "task", "index.json");
    await rm(index);
    const report = vi.fn();
    const used = vi.fn(() => new Map());
    const queue = () => new Map([[image.id, image]]);
    await store.cleanUnsent(report, used, queue);
    expect((await store.read("task", image.id)).data).toBe(bytes.toString("base64"));
    expect(JSON.parse(await readFile(index, "utf8"))).toEqual([{ ...image, used: false, queued: true }]);
    await utimes(index, 10, 10);
    await store.cleanUnsent(report, used, queue);
    expect((await stat(index)).mtimeMs).toBe(10_000);
    expect(used).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    await store.markQueued("task", [image.id], false);
    await store.remove("task", image.id);
    await expect(store.read("task", image.id)).rejects.toThrow("附件不存在");
    expect(used).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps unindexed payloads until the owner is readable and discards only confirmed orphans", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-attachment-pending-repair-"));
  try {
    const store = new AttachmentStore(root);
    const sent = await store.importBytes("task", "accepted.txt", Buffer.from("accepted"));
    const orphan = await store.importBytes("task", "unused.txt", Buffer.from("unused"));
    if (!("path" in sent) || !("path" in orphan)) throw new Error("Expected cached files");
    const index = join(root, "task", "index.json");
    await rm(index);
    const report = vi.fn();
    await store.cleanUnsent(report, () => undefined);
    await expect(readFile(index)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(sent.path, "utf8")).toBe("accepted");
    expect(await readFile(orphan.path, "utf8")).toBe("unused");
    const owners = vi.fn(() => new Map([[sent.id, sent]]));
    await store.cleanUnsent(report, owners);
    await expect(readFile(orphan.path)).rejects.toMatchObject({ code: "ENOENT" });
    await store.remove("task", sent.id);
    expect((await store.read("task", sent.id)).metadata).toEqual(sent);
    await store.cleanUnsent(report, owners);
    expect(owners).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("protects unresolved cache files without trusting foreign paths, links or mismatched sizes during repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-attachment-foreign-repair-"));
  try {
    const store = new AttachmentStore(root);
    const add = async (id: string, name: string) => {
      const item = await store.importBytes(id, name, Buffer.from("original"));
      if (!("path" in item)) throw new Error("Expected local cache file");
      return item;
    };
    const foreign = await add("other", "other.txt");
    await store.markUsed("other", [foreign.id]);
    const unused = await add("other", "remove.txt");
    const valid = await add("task", "valid.txt");
    const wrong = await add("task", "wrong.txt");
    const linked = await add("task", "link.txt");
    const truncated = await add("task", "short.txt");
    const hard = await add("task", "hard.txt");
    await rm(linked.path);
    await symlink(foreign.path, linked.path);
    await rm(hard.path);
    await link(foreign.path, hard.path);
    await writeFile(truncated.path, "short");
    await rm(join(root, "task", "index.json"));
    const queue = new Map(
      [valid, { ...wrong, path: foreign.path }, linked, truncated, hard].map((item) => [item.id, item]),
    );
    const report = vi.fn();
    await store.cleanUnsent(
      report,
      () => new Map(),
      (id) => (id === "task" ? queue : new Map()),
    );
    expect((await store.read("task", valid.id)).metadata).toEqual(valid);
    for (const item of [wrong, linked, truncated, hard]) {
      await expect(store.read("task", item.id)).rejects.toThrow("附件不存在");
      expect(await readFile(item.path, "utf8")).toBe(item === truncated ? "short" : "original");
    }
    expect(report).toHaveBeenCalledWith(expect.any(Error), "task");
    expect(await readFile(foreign.path, "utf8")).toBe("original");
    await expect(readFile(unused.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("merges repeated and concurrent fork copy batches and owns all bytes after source deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-attachment-copy-"));
  try {
    const store = new AttachmentStore(root);
    const text = await store.importBytes("source", "first.txt", Buffer.from("first batch"));
    const binary = await store.importBytes("source", "second.bin", Buffer.from([0, 1, 2]));
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    const image = await store.import("source", "image.png", bytes);
    const first = await store.copyTo("source", "target", [text.id]);
    const [second, repeated] = await Promise.all([
      store.copyTo("source", "target", [binary.id, image.id]),
      store.copyTo("source", "target", [text.id, text.id]),
    ]);
    expect(repeated).toEqual(first);
    expect(second.size).toBe(1);
    const metadata = JSON.parse(await readFile(join(root, "target", "index.json"), "utf8"));
    expect(metadata.map((item: { id: string }) => item.id)).toEqual([text.id, binary.id, image.id]);
    await store.deleteSession("source");
    const reopened = new AttachmentStore(root);
    await reopened.cleanUnsent();
    expect((await reopened.load("target", [text.id])).fileContext).toContain("first batch");
    const copied = (await reopened.read("target", binary.id)).metadata;
    if (!("path" in copied)) throw new Error("expected file attachment");
    expect(await readFile(copied.path)).toEqual(Buffer.from([0, 1, 2]));
    expect((await reopened.read("target", image.id)).data).toBe(bytes.toString("base64"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
