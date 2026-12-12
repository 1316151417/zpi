import { link, readFile, realpath, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  createEditTool,
  createEditToolDefinition,
  createWriteTool,
  createWriteToolDefinition,
} from "../src/core/tools/index.ts";
import { temp } from "./helpers/workspace-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});
afterEach(() => vi.resetAllMocks());

for (const action of ["replacement", "hard link", "same-size save", "timestamp-preserving save"]) {
  test.each(["write", "edit", "write definition", "edit definition"])(
    `%s rejects a ${action} between target validation and open`,
    async (kind) => {
      const cwd = await realpath(await temp());
      const path = join(cwd, "file"),
        other = join(cwd, "other");
      await writeFile(path, "before");
      await utimes(path, 1, 1);
      await writeFile(other, "edited");
      const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let checks = 0;
      // The queue resolves the target at registration, before mkdir for writes,
      // then at final validation. Change the file as the last check returns.
      const last = kind.startsWith("write") ? 3 : 2;
      vi.mocked(realpath).mockImplementation(async (...args) => {
        const resolved = await fs.realpath(...args);
        if (args[0] === path && ++checks === last) {
          if (action === "replacement") await rename(other, path);
          else if (action === "hard link") {
            await unlink(path);
            await link(other, path);
          } else {
            await writeFile(path, "edited");
            if (action === "timestamp-preserving save") await utimes(path, 1, 1);
          }
        }
        return resolved;
      });
      const tool =
        kind === "write"
          ? createWriteTool(cwd)
          : kind === "edit"
            ? createEditTool(cwd)
            : kind === "write definition"
              ? createWriteToolDefinition(cwd)
              : createEditToolDefinition(cwd);
      const input = { path, content: "after", edits: [{ oldText: "before", newText: "after" }] };
      await expect(tool.execute("race", input)).rejects.toThrow(/target changed/i);
      expect(checks).toBe(last);
      expect(await readFile(path, "utf8")).toBe("edited");
      if (action === "hard link") expect(await readFile(other, "utf8")).toBe("edited");
    },
  );
}
