import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { SubagentArtifacts } from "../src/collaboration/artifacts.ts";

function failedTask(artifacts: SubagentArtifacts) {
  return {
    ...artifacts.paths("parent", "agent"),
    agentId: "agent",
    parentSessionId: "parent",
    childSessionId: "child",
    parentToolCallId: "call",
    agentType: "Explore",
    description: "Inspect",
    color: "blue",
    background: true,
    startedAt: 1,
    endedAt: 2,
    modelLabel: "test",
    totalToolUseCount: 0,
    totalTokens: 0,
    status: "error" as const,
    error: "Inspect failed",
  };
}

test.skipIf(process.platform === "win32").each([
  ["metadataFile", "symbolic"],
  ["metadataFile", "hard"],
  ["outputFile", "symbolic"],
  ["outputFile", "hard"],
  ["taskOutputFile", "symbolic"],
  ["taskOutputFile", "hard"],
] as const)("%s leaves unrelated %s link contents untouched", async (key, type) => {
  const cwd = await mkdtemp(join(tmpdir(), "zpi-agent-artifact-"));
  try {
    const artifacts = new SubagentArtifacts(cwd);
    const task = failedTask(artifacts);
    const target = join(cwd, "unrelated.txt");
    await writeFile(target, "unrelated");
    await mkdir(dirname(task[key]), { recursive: true });
    await (type === "symbolic" ? symlink : link)(target, task[key]);
    const preview = await artifacts.read(task[key]);
    const [result] = await Promise.allSettled([artifacts.finish(task)]);
    expect(await readFile(target, "utf8")).toBe("unrelated");
    expect(result.status).toBe("rejected");
    expect(preview).toBe("");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "subagent output and metadata refuse a FIFO without hanging",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "zpi-agent-artifact-"));
    try {
      const path = join(cwd, "output.txt");
      expect(spawnSync("mkfifo", [path]).status).toBe(0);
      const source = new URL("../src/collaboration/artifacts.ts", import.meta.url).href;
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import { SubagentArtifacts } from ${JSON.stringify(source)};
      const artifacts = new SubagentArtifacts(process.argv[1]);
      const path = process.argv[2];
      const task = {status:"error",error:"failed",startedAt:1};
      const preview = await artifacts.read(path);
      const metadata = await Promise.allSettled([artifacts.metadata({...task,metadataFile:path})]);
      const output = await Promise.allSettled([artifacts.finish({...task,outputFile:path})]);
      if (preview === "" && metadata[0].status === "rejected" && output[0].status === "rejected") console.log("refused");
    `,
          cwd,
          path,
        ],
        { timeout: 3000, encoding: "utf8" },
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("refused");
      expect((await lstat(path)).isFIFO()).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("subagent metadata retains the profile snapshot when publishing a terminal status", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "zpi-agent-artifact-"));
  try {
    const artifacts = new SubagentArtifacts(cwd);
    const task = failedTask(artifacts);
    await artifacts.metadata(
      { ...task, status: "running", endedAt: undefined, error: undefined },
      { name: "Explore" },
    );
    await artifacts.finish(task);
    expect(JSON.parse(await readFile(task.metadataFile, "utf8"))).toMatchObject({
      status: "failed",
      error: "Inspect failed",
      profileSnapshot: { name: "Explore" },
      outputFile: task.outputFile,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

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
