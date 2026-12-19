import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FileResourceLoader, maxSessionEntryBytes } from "../src/index.ts";
import { skill } from "./helpers/resource-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const directories: string[] = [];
afterEach(async () => {
  vi.mocked(open).mockReset();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-discovery-"));
  directories.push(dir);
  const homeDir = join(dir, "home");
  const projectDir = join(dir, "project");
  await mkdir(homeDir);
  await mkdir(projectDir);
  return { dir, homeDir, projectDir };
}
async function instructions(path: string, text: string) {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "AGENTS.md"), text);
}

test.each(["user", "project"])(
  "chooses the first nonblank %s file by directory then filename",
  async (scope) => {
    const f = await fixture();
    const projectResources = scope === "project";
    const dir = projectResources ? f.projectDir : f.homeDir;
    const roots = [join(dir, ".zpi"), join(dir, ".agents")];
    if (projectResources) roots.push(dir);
    const paths = roots.flatMap((root) => [join(root, "AGENTS.override.md"), join(root, "AGENTS.md")]);
    for (const root of roots) await mkdir(root, { recursive: true });
    for (const [i, path] of paths.entries()) await writeFile(path, `RULE ${i}`);
    await instructions(join(dir, ".codex"), "IGNORED");
    await writeFile(join(dir, "CLAUDE.md"), "IGNORED");
    if (!projectResources) {
      await instructions(f.homeDir, "IGNORED");
      await instructions(f.projectDir, "IGNORED");
    }
    const loader = new FileResourceLoader({ ...f, projectResources });
    for (const [i, path] of paths.entries()) {
      await loader.reload();
      const prompt = loader.getInstructions().join("\n");
      expect(prompt.match(/RULE \d/g)).toEqual([`RULE ${i}`]);
      expect(prompt).toContain(`<project_instructions path="${path}">`);
      await writeFile(path, i % 2 ? "" : " \n\t　");
    }
    await loader.reload();
    expect(loader.getInstructions()).toEqual([]);
    expect(loader.getDiagnostics()).toEqual([]);
  },
);

test("layers user, nearest Git root, ancestors and cwd, without looking below cwd", async () => {
  const f = await fixture();
  const middle = join(f.projectDir, "a&b");
  const cwd = join(middle, "service");
  await mkdir(join(f.dir, ".git"));
  await mkdir(join(f.projectDir, ".git"));
  await instructions(join(f.homeDir, ".agents"), "RULE 0");
  await instructions(f.dir, "RULE 9");
  await instructions(f.projectDir, "RULE 1");
  await instructions(join(middle, ".agents"), "RULE 2");
  await instructions(join(cwd, ".zpi"), "RULE 3");
  await instructions(join(cwd, "below"), "RULE 8");
  const loader = new FileResourceLoader({ ...f, projectDir: cwd });
  await loader.reload();
  const prompt = loader.getInstructions().join("");
  expect(prompt.match(/RULE \d/g)).toEqual(["RULE 0", "RULE 1", "RULE 2", "RULE 3"]);
  expect(prompt).toContain("a&amp;b");
});

test("without a Git marker, only cwd supplies project instructions", async () => {
  const f = await fixture();
  await instructions(f.dir, "PARENT");
  await instructions(f.projectDir, "CURRENT");
  const loader = new FileResourceLoader(f);
  await loader.reload();
  expect(loader.getInstructions()[0]).toContain("CURRENT");
  expect(loader.getInstructions()[0]).not.toContain("PARENT");
});

test("caps only project contents at 32 KiB across layers without splitting UTF-8", async () => {
  const f = await fixture();
  const cwd = join(f.projectDir, "a", "b");
  await writeFile(join(f.projectDir, ".git"), "gitdir: ../repo/.git/worktrees/tree");
  await instructions(join(f.homeDir, ".zpi"), "GLOBAL".repeat(6000));
  await instructions(f.projectDir, "x".repeat(32768 - 5));
  await instructions(join(f.projectDir, "a"), "中文剩余");
  await instructions(cwd, "TOO LATE");
  const loader = new FileResourceLoader({ ...f, projectDir: cwd });
  await loader.reload();
  const prompt = loader.getInstructions()[0];
  expect(prompt).toContain("GLOBAL".repeat(6000));
  expect(prompt).toContain("\n中\n");
  expect(prompt).not.toMatch(/�|文|TOO LATE/);

  await instructions(f.projectDir, "x".repeat(32768 - 1));
  await instructions(cwd, "Z");
  await loader.reload();
  expect(loader.getInstructions()[0]).not.toMatch(/�|\nZ\n/);
});

test("same-name skills override in fixed priority order without recursive discovery", async () => {
  const f = await fixture();
  const roots = [
    join(f.homeDir, ".agents", "skills"),
    join(f.homeDir, ".zpi", "skills"),
    join(f.projectDir, ".agents", "skills"),
    join(f.projectDir, ".zpi", "skills"),
  ];
  const loader = new FileResourceLoader(f);
  for (const [index, root] of roots.entries()) {
    await skill(root, "review", `Review ${index}`, `BODY ${index}`);
    await loader.reload();
    expect(loader.listSkills().skills).toMatchObject([{ name: "review", description: `Review ${index}` }]);
    expect(await loader.loadSkill("review")).toMatchObject({ body: `BODY ${index}` });
  }
  for (const root of [
    join(f.dir, ".agents", "skills"),
    join(f.homeDir, ".zpi", "agent", "skills"),
    join(f.projectDir, "nested", ".zpi", "skills"),
    join(roots[3], "category"),
  ]) {
    await skill(root, "ignored", "Ignored skill");
  }
  await loader.reload();
  expect(loader.listSkills().skills).toHaveLength(1);
  expect(loader.listDiscoveredSkills()).toHaveLength(4);
  const winner = loader.listSkills().skills[0];
  expect(
    loader
      .listDiscoveredSkills()
      .slice(0, 3)
      .every((s) => s.overriddenBy === winner.path),
  ).toBe(true);
  const disabled = new FileResourceLoader({ ...f, isSkillEnabled: (path) => path !== winner.path });
  await disabled.reload();
  expect(disabled.listSkills().skills).toEqual([]);
  await expect(disabled.loadSkill("review")).rejects.toThrow("disabled");
});

test("missing fixed paths are optional and unreadable instructions are diagnosed", async () => {
  const f = await fixture();
  const loader = new FileResourceLoader(f);
  await loader.reload();
  expect(loader.getInstructions()).toEqual([]);
  expect(loader.getDiagnostics()).toEqual([]);
  const path = join(f.projectDir, ".zpi", "AGENTS.md");
  await mkdir(path, { recursive: true });
  await loader.reload();
  expect(loader.getDiagnostics()).toEqual([{ path, message: expect.stringContaining("regular file") }]);
});

test("short metadata reads preserve split UTF-8 and do not skip the end of the header", async () => {
  const f = await fixture();
  await skill(join(f.projectDir, ".agents", "skills"), "review", "中文说明");
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await real.open(...args);
    const read = handle.read.bind(handle);
    Object.defineProperty(handle, "read", {
      value: (buffer: Buffer, offset: number, length: number, position: number) =>
        read(buffer, offset, Math.min(2, length), position),
    });
    return handle;
  });
  const loader = new FileResourceLoader(f);
  await loader.reload();
  expect(loader.listSkills().skills).toMatchObject([{ name: "review", description: "中文说明" }]);
});

test("oversized project guidance is truncated while skill bodies retain their own limit", async () => {
  const f = await fixture();
  const root = join(f.projectDir, ".agents", "skills");
  const instruction = join(f.projectDir, "AGENTS.md");
  await skill(root, "review", "Check");
  await writeFile(instruction, "Initial");
  for (const path of [instruction, join(root, "review", "SKILL.md")])
    await truncate(path, maxSessionEntryBytes + 1);
  const loader = new FileResourceLoader(f);
  await loader.reload();
  expect(loader.getDiagnostics()).toEqual([]);
  expect(loader.getInstructions()[0]).toContain(`Initial${"\0".repeat(32768 - 7)}\n</project_instructions>`);
  expect(loader.listSkills().skills).toMatchObject([{ name: "review" }]);
  await expect(loader.loadSkill("review")).rejects.toThrow(String(maxSessionEntryBytes));
});

// Release any regressed blocking reader without letting the pipe data pass the assertions.
function releasePipes(paths: string[]) {
  return setInterval(() => {
    for (const path of paths) {
      let fd: number;
      try {
        fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENXIO") continue;
        throw error;
      }
      try {
        writeSync(fd, "---\ndescription: pipe\n---\nPIPE BODY");
      } finally {
        closeSync(fd);
      }
    }
  }, 50);
}

test.skipIf(process.platform === "win32").each(["body", "metadata", "instructions"])(
  "rejects a pipe substituted after discovery or a path check (%s)",
  async (mode) => {
    const f = await fixture();
    const root = join(f.projectDir, ".agents", "skills");
    await skill(root, "review", "Check");
    const path = mode === "instructions" ? join(f.projectDir, "AGENTS.md") : join(root, "review", "SKILL.md");
    if (mode === "instructions") await writeFile(path, "original");
    const loader = new FileResourceLoader(f);
    await loader.reload();
    expect((await loader.loadSkill("review")).body).toBe("BODY");
    const pipes: string[] = [];
    const substitute = async () => {
      await unlink(path);
      expect(spawnSync("mkfifo", [path]).status).toBe(0);
      pipes.push(path);
    };
    if (mode === "body") await substitute();
    else {
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.mocked(open).mockImplementation(async (...args) => {
        if (!pipes.length && args[0] === path) await substitute();
        return real.open(...args);
      });
    }
    const release = releasePipes(pipes);
    try {
      if (mode === "body") await expect(loader.loadSkill("review")).rejects.toThrow("regular file");
      else {
        await loader.reload();
        expect(pipes).toEqual([path]);
        expect(loader.getDiagnostics()).toContainEqual({
          path,
          message: expect.stringContaining("regular file"),
        });
        expect(loader.getInstructions().join("")).not.toContain("PIPE BODY");
      }
    } finally {
      clearInterval(release);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "rejects non-regular resource files without blocking and still follows file symlinks",
  async () => {
    const f = await fixture();
    const root = join(f.projectDir, ".agents", "skills");
    const pipe = join(root, "pipe", "SKILL.md");
    const instructions = join(f.projectDir, "AGENTS.md");
    const directory = join(root, "directory", "SKILL.md");
    const linked = join(root, "linked", "SKILL.md");
    await mkdir(join(root, "pipe"), { recursive: true });
    await mkdir(directory, { recursive: true });
    await mkdir(join(root, "linked"), { recursive: true });
    const target = join(f.dir, "target.md");
    await writeFile(target, "---\ndescription: linked skill\n---\nBODY");
    await symlink(target, linked);
    expect(spawnSync("mkfifo", [pipe, instructions]).status).toBe(0);
    const release = releasePipes([pipe, instructions]);
    try {
      const loader = new FileResourceLoader(f);
      await loader.reload();
      expect(loader.listSkills().skills.map((skill) => skill.name)).toEqual(["linked"]);
      expect((await loader.loadSkill("linked")).body).toBe("BODY");
      expect(loader.getDiagnostics()).toEqual(
        expect.arrayContaining(
          [pipe, directory, instructions].map((path) => ({
            path,
            message: expect.stringContaining("regular file"),
          })),
        ),
      );
    } finally {
      clearInterval(release);
    }
  },
);
