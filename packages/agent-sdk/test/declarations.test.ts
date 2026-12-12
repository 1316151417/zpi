import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("emits declarations for both SDK entry points and their workspace dependencies", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const output = await mkdtemp(join(tmpdir(), "zpi-sdk-declarations-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        join(root, "node_modules/typescript/bin/tsc"),
        "-p",
        join(root, "scripts/tsconfig.sdk.json"),
        "--outDir",
        output,
      ],
      { encoding: "utf8" },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const entry = (name: string) => readFile(join(output, "agent-sdk/src", `${name}.d.ts`), "utf8");
    expect(await entry("index")).toContain("query");
    expect(await entry("host")).toContain("createAgentSession");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
