import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { createWorktree } from "../src/main/worktrees.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

const exec = promisify(execFile);
async function setup() {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "ok" }));
    done(response);
  });
  const source = f.a.path;
  const git = async (...args: string[]) => (await exec("git", ["-C", source, ...args])).stdout.trim();
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.test");
  await git("config", "user.name", "Test");
  await writeFile(
    join(source, ".gitignore"),
    "AGENTS.override.md\n.zpi/\n.agents/\n!plain/AGENTS.override.md\n",
  );
  await git("add", ".gitignore");
  await git("commit", "-m", "Ignore local rules");
  return { f, source, git, root: join(f.dir, "trees") };
}

it("copies ignored overrides at every scope before capturing the worktree session", async () => {
  const { f, source, root } = await setup();
  const paths = ["", ".zpi", ".agents", "nested/.zpi"];
  for (const dir of [...paths, "plain", ".codex"]) {
    await mkdir(join(source, dir), { recursive: true });
    await writeFile(join(source, dir, "AGENTS.override.md"), `RULE:${dir}:END`);
  }
  await writeFile(join(source, ".zpi", "AGENTS.md"), "not an override");
  await f.host.close();
  const host = new SessionHost(f.dir, f.settings, f.dir, undefined, undefined, undefined, root);
  await host.init();
  cleanup.push(() => host.close());
  const session = await host.createSession(f.a.id);
  await host.setNewWorktree(session.id, true);
  await host.startRun({ sessionId: session.id, text: "work" });
  await host.activeRuns.get(session.id)?.done;
  const tree = host.getSessionSnapshot(session.id).session.worktree;
  if (!tree) throw new Error("Missing worktree");
  expect(host.sessions.get(session.id)?.systemPrompt.match(/RULE:.*:END/g)).toEqual(["RULE:.zpi:END"]);
  for (const dir of paths)
    expect(await readFile(join(tree.path, dir, "AGENTS.override.md"), "utf8")).toBe(`RULE:${dir}:END`);
  for (const file of ["plain/AGENTS.override.md", ".codex/AGENTS.override.md", ".zpi/AGENTS.md"])
    await expect(readFile(join(tree.path, file))).rejects.toMatchObject({ code: "ENOENT" });
  await host.archiveSession(session.id);
  await host.restoreSession(session.id);
  expect(await readFile(join(tree.path, ".agents", "AGENTS.override.md"), "utf8")).toBe("RULE:.agents:END");
});

it.skipIf(process.platform === "win32")("does not follow links or replace checked-out rules", async () => {
  const { f, source, root, git } = await setup();
  await git("checkout", "-b", "other");
  await writeFile(join(source, "AGENTS.override.md"), "tracked");
  await symlink(f.b.path, join(source, ".zpi"));
  await git("add", "-f", "AGENTS.override.md", ".zpi");
  await git("commit", "-m", "Other branch rules");
  await git("checkout", "main");
  await writeFile(join(source, "AGENTS.override.md"), "personal");
  await mkdir(join(source, ".zpi"));
  await writeFile(join(source, ".zpi", "AGENTS.override.md"), "private");
  await mkdir(join(source, ".agents"));
  await symlink(join(source, ".gitignore"), join(source, ".agents", "AGENTS.override.md"));
  const tree = await createWorktree(source, root, undefined, "refs/heads/other");
  expect(await readFile(join(tree.path, "AGENTS.override.md"), "utf8")).toBe("tracked");
  await expect(readFile(join(f.b.path, "AGENTS.override.md"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(tree.path, ".agents", "AGENTS.override.md"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
