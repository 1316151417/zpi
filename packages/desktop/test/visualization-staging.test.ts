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

test.each(["collision", "replacement", "reuse", "failed rename"])(
  "widget draft staging preserves files owned by others on %s",
  async (fault) => {
    const root = await mkdtemp(join(tmpdir(), "zpi-widget-stage-"));
    try {
      const report = vi.fn();
      const store = new VisualizationStore(root, report);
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
        if (fault === "failed rename") throw new Error("rename failed");
        await fs.rename(from, to);
        if (fault === "reuse") await fs.writeFile(from, "external");
      });

      store.observe(dir, {
        runId: "run",
        status: "interrupted",
        startedAt: 1,
        userMessage: "",
        finalAnswerBlockIds: [],
        orderedBlocks: [
          {
            id: "card",
            messageId: "message",
            type: "tool",
            name: "show_widget",
            toolCallId: "call",
            argsText: JSON.stringify({ title: "test", widget_code: "intended" }),
            status: "preparing",
            output: "",
          },
        ],
      });
      if (fault === "reuse") {
        await store.close();
        expect(report).not.toHaveBeenCalled();
        expect(await store.readDrafts(dir, "run")).toMatchObject([{ html: "intended" }]);
      } else {
        await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
        const [error] = report.mock.calls[0];
        if (fault === "collision") expect(error).toMatchObject({ code: "EEXIST" });
        if (fault === "replacement") expect(error.message).toContain("临时文件");
        if (fault === "failed rename") expect(error.message).toBe("rename failed");
        expect((await readdir(dir)).filter((name) => name.endsWith(".draft.json"))).toEqual([]);
      }
      if (fault === "failed rename") {
        expect(await readdir(dir)).toEqual([]);
        return;
      }
      expect(await readFile(temporary, "utf8")).toBe("external");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
