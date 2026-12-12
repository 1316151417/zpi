import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { VisualizationStore } from "../src/main/visualization-store.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), writeFile: vi.fn(fs.writeFile), rename: vi.fn(fs.rename) };
});
afterEach(() => vi.resetAllMocks());

test.each(["collision", "replacement", "reuse", "failed publish"])(
  "widget staging preserves files owned by others on %s",
  async (fault) => {
    const root = await mkdtemp(join(tmpdir(), "zpi-widget-stage-"));
    try {
      const store = new VisualizationStore(root, vi.fn());
      const dir = store.directory("workspace", "session");
      const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let temporary = "";
      const beforeWrite = async (path: string) => {
        temporary = path;
        if (fault === "collision") await fs.writeFile(path, "external");
      };
      const afterWrite = async () => {
        if (fault !== "replacement") return;
        await fs.rename(temporary, join(root, "original"));
        await fs.writeFile(temporary, "external");
      };
      vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
        await beforeWrite(String(args[0]));
        await fs.writeFile(...args);
        await afterWrite();
      });
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        await beforeWrite(String(args[0]));
        const file = await fs.open(...args);
        const write = file.writeFile.bind(file);
        vi.spyOn(file, "writeFile").mockImplementationOnce(async (...data) => {
          await write(...data);
          await afterWrite();
        });
        return file;
      });
      vi.mocked(rename).mockImplementationOnce(async (from, to) => {
        if (fault === "failed publish") throw new Error("publish failed");
        await fs.rename(from, to);
        if (fault === "reuse") await fs.writeFile(from, "external");
      });

      const publishing = store.publish(dir, { title: "test", html: "intended" });
      if (fault === "failed publish") {
        await expect(publishing).rejects.toThrow("publish failed");
        expect(await readdir(dir)).toEqual([]);
        return;
      }
      if (fault === "reuse") {
        const { id } = await publishing;
        expect(await readFile(join(dir, `${id}.html`), "utf8")).toBe("intended");
      } else {
        if (fault === "collision") await expect(publishing).rejects.toMatchObject({ code: "EEXIST" });
        else await expect(publishing).rejects.toThrow("临时文件");
        expect((await readdir(dir)).filter((name) => name.endsWith(".html"))).toEqual([]);
      }
      expect(await readFile(temporary, "utf8")).toBe("external");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
