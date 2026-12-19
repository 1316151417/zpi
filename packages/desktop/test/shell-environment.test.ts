import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { shellEnvironment } from "../src/main/shell-environment.ts";

it("GUI launches recover profile variables and PATH without overriding explicit values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-shell-env-"));
  try {
    await writeFile(
      join(dir, ".zshrc"),
      "echo 'profile banner'\nexport ZPI_EXPLICIT='profile'\nexport PATH='/opt/test/bin:/usr/bin:/bin'\nexport ZPI_MULTILINE='first\nsecond=part'\n",
    );
    const base = { SHELL: "/bin/zsh", ZDOTDIR: dir, PATH: "/usr/bin:/bin", ZPI_EXPLICIT: "explicit" };
    const env = await shellEnvironment(base);
    expect(env).toMatchObject({
      ZPI_EXPLICIT: "explicit",
      PATH: "/opt/test/bin:/usr/bin:/bin",
      ZPI_MULTILINE: "first\nsecond=part",
    });
    expect(env.TERM).toBeUndefined();
    expect(await shellEnvironment({ SHELL: join(dir, "missing") })).toEqual({
      SHELL: join(dir, "missing"),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
