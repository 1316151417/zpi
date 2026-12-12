import { spawnSync } from "node:child_process";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { directory } from "./helpers/session-fixture.ts";

it.skipIf(process.platform === "win32").each(["direct", "replaced"])(
  "rejects a %s FIFO transcript without blocking on a writer",
  async (mode) => {
    const cwd = await directory();
    const file = join(cwd, "legacy.jsonl");
    const fifo = mode === "direct" ? file : join(cwd, "swap");
    if (mode === "replaced") await writeFile(file, "{}\n");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const source = new URL("../src/core/session-manager.ts", import.meta.url).href;
    // Use an isolated process because a blocking open would stall the test runner itself.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { SessionManager } from ${JSON.stringify(source)};
        const [file, fifo] = process.argv.slice(1);
        if (file !== fifo) {
          const open = fs.openSync;
          fs.openSync = (path, ...args) => {
            if (path === file) fs.renameSync(fifo, file);
            return open(path, ...args);
          };
          syncBuiltinESMExports();
        }
        try {
          SessionManager.open(file);
          console.log("unexpected success");
        } catch (error) {
          console.log(error.message);
        }
      `,
        file,
        fifo,
      ],
      { cwd, timeout: 3000, encoding: "utf8" },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain("regular file");
    expect((await lstat(file)).isFIFO()).toBe(true);
  },
);
