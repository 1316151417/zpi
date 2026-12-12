import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each(["production", "development"])("resolves both shipped SDK entries in %s mode", (mode) => {
  const result = spawnSync(
    process.execPath,
    [
      `--conditions=${mode}`,
      "--input-type=module",
      "--eval",
      'for (const name of ["@zpi-dev/agent-sdk", "@zpi-dev/agent-sdk/host"]) console.log(import.meta.resolve(name));',
    ],
    { cwd: new URL("../../../", import.meta.url), encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split(/\r?\n/)).toEqual([
    expect.stringMatching(/\/dist\/index\.js$/),
    expect.stringMatching(/\/dist\/host\.js$/),
  ]);
});
