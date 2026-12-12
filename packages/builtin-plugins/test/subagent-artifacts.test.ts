import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { SubagentArtifacts } from "../src/collaboration/artifacts.ts";

test.each(["Agent", "TaskOutput"])("%s large results survive repeated provider call IDs", async (name) => {
  const cwd = await mkdtemp(join(tmpdir(), "zpi-agent-results-"));
  try {
    const artifacts = new SubagentArtifacts(cwd);
    const callId = "../../reused";
    const folder = join(cwd, "parent", "tool-results");
    const old = join(folder, `${name}-${createHash("sha256").update(callId).digest("hex")}.txt`);
    await mkdir(folder, { recursive: true });
    await writeFile(old, "legacy result");
    const bodies = ["a", "b", "c"].map((value) => value.repeat(name === "Agent" ? 120001 : 100001));
    const save = async (text: string) => {
      const result = await artifacts.result("parent", callId, name, text);
      const file = /Full output saved to: (.*)/.exec(result.content[0].text)?.[1];
      if (!file) throw new Error("Missing persisted result path");
      expect(dirname(file)).toBe(folder);
      return file;
    };
    const first = await save(bodies[0]);
    const paths = [first, ...(await Promise.all(bodies.slice(1).map(save)))];
    expect(new Set(paths).size).toBe(3);
    expect(await readFile(old, "utf8")).toBe("legacy result");
    for (const [index, path] of paths.entries()) expect(await readFile(path, "utf8")).toBe(bodies[index]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
