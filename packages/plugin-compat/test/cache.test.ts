import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { importLocalPlugin, verifyExternalPlugin } from "../src/index.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const directories: string[] = [];
afterEach(async () => {
  vi.mocked(rename).mockReset();
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-plugin-cache-"));
  directories.push(dir);
  const source = join(dir, "source");
  const storage = join(dir, "storage");
  const manifest = join(".claude-plugin", "plugin.json");
  await mkdir(join(source, ".claude-plugin"), { recursive: true });
  const original = JSON.stringify({ name: "sample", version: "1" });
  await writeFile(join(source, manifest), original);
  const load = () => importLocalPlugin(source, storage);
  const snapshot = await load();
  const root = String(snapshot.options?.root);
  return { dir, source, storage, manifest, original, load, snapshot, root };
}

test("concurrent explicit reimports repair only the damaged version used by frozen sessions", async () => {
  const f = await fixture();
  const source = join(f.source, f.manifest);
  await writeFile(source, JSON.stringify({ name: "sample", version: "2" }));
  const newer = await f.load();
  await writeFile(source, f.original);
  await writeFile(join(f.root, f.manifest), "{broken");
  await expect(verifyExternalPlugin(f.snapshot, f.storage)).rejects.toThrow("缓存内容已改变");
  expect(await Promise.all([f.load(), f.load(), f.load()])).toEqual([f.snapshot, f.snapshot, f.snapshot]);
  await verifyExternalPlugin(f.snapshot, f.storage);
  await verifyExternalPlugin(newer, f.storage);
  expect(await readFile(source, "utf8")).toBe(f.original);
  expect(await readFile(join(f.root, f.manifest), "utf8")).toBe(f.original);
  expect(await readdir(f.storage)).toEqual(["cache"]);
  expect(await readdir(join(f.storage, "cache"))).toHaveLength(2);
  const identity = await lstat(f.root);
  expect(await f.load()).toEqual(f.snapshot);
  expect((await lstat(f.root)).ino).toBe(identity.ino);
});

test.each([false, true])(
  "a failed repair preserves the previous cache (rollback failure=%s)",
  async (failRestore) => {
    const f = await fixture();
    await writeFile(join(f.root, f.manifest), "{broken");
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let backup = "";
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === f.root) backup = String(to);
      if (to === f.root && backup) {
        if (from !== backup) throw new Error("install failed");
        if (failRestore) throw new Error("restore failed");
      }
      return real.rename(from, to);
    });
    const error = await f.load().then(() => "unexpected success", String);
    expect(error).toContain("install failed");
    expect(backup).toBeTruthy();
    if (failRestore) {
      expect(error).toContain("restore failed");
      expect(error).toContain(backup);
    } else expect(await readdir(f.storage)).toEqual(["cache"]);
    expect(await readFile(join(failRestore ? backup : f.root, f.manifest), "utf8")).toBe("{broken");
    expect(await readFile(join(f.source, f.manifest), "utf8")).toBe(f.original);
  },
);

test.skipIf(process.platform === "win32").each(["cache", "version"])(
  "reimport refuses a substituted %s directory link",
  async (mode) => {
    const f = await fixture();
    const destination = mode === "cache" ? join(f.storage, "cache") : f.root;
    const other = join(f.dir, "external");
    await mkdir(other);
    await writeFile(join(other, "keep"), "external");
    await rm(destination, { recursive: true });
    await symlink(other, destination, "dir");
    await expect(f.load()).rejects.toThrow();
    expect((await lstat(destination)).isSymbolicLink()).toBe(true);
    expect(await readdir(other)).toEqual(["keep"]);
  },
);

test("verification during a repair waits for publication and does not cache the result", async () => {
  const f = await fixture();
  const path = join(f.root, f.manifest);
  await writeFile(path, "{broken");
  const moved = deferred(),
    release = deferred();
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await real.rename(from, to);
    if (from === f.root) {
      moved.resolve();
      await release.promise;
    }
  });
  const repair = f.load();
  await moved.promise;
  const verified = verifyExternalPlugin(f.snapshot, f.storage);
  release.resolve();
  await Promise.all([repair, verified]);
  await writeFile(path, "{changed");
  await expect(verifyExternalPlugin(f.snapshot, f.storage)).rejects.toThrow("缓存内容已改变");
});

test("repair does not discard untracked files in ignored directories", async () => {
  const f = await fixture();
  await writeFile(join(f.root, f.manifest), "{broken");
  await mkdir(join(f.root, ".git"));
  const external = join(f.root, ".git", "keep");
  await writeFile(external, "external");
  await expect(f.load()).rejects.toThrow("未导入");
  expect(await readFile(external, "utf8")).toBe("external");
  expect(await readFile(join(f.root, f.manifest), "utf8")).toBe("{broken");
});

test("a replacement modified during installation fails verification and retains the previous bytes", async () => {
  const f = await fixture();
  await writeFile(join(f.root, f.manifest), "{broken");
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let backup = "";
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await real.rename(from, to);
    if (from === f.root) backup = String(to);
    else if (to === f.root && from !== backup) await writeFile(join(f.root, f.manifest), "{external");
  });
  const error = await f.load().then(() => "unexpected success", String);
  expect(error).toContain("缓存内容已改变");
  expect(await readFile(join(backup, f.manifest), "utf8")).toBe("{broken");
  expect(error).toContain(backup);
  expect(await readFile(join(f.root, f.manifest), "utf8")).toBe("{external");
});
