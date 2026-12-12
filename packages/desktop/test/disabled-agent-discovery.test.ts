import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { fixture, run } from "./helpers/context-fixture.ts";

test.each([false, true])("initial agent discovery respects collaboration enabled=%s", async (enabled) => {
  const f = await fixture();
  f.settings.setPluginEnabled("zpi.collaboration", enabled);
  const directory = join(f.workspace, ".zpi");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "agents"), "existing project file");
  const scan = vi.spyOn(f.host.plugins.collaboration.profiles, "listAsync");
  const imported = vi.spyOn(f.host.localPlugins, "agents");
  if (enabled) {
    await expect(run(f, "Hello")).rejects.toThrow();
    expect(scan).toHaveBeenCalledOnce();
    expect(f.server.requests).toHaveLength(0);
  } else {
    await run(f, "Hello");
    f.settings.setPluginEnabled("zpi.collaboration", true);
    await run(f, "Use the frozen session");
    expect(scan).not.toHaveBeenCalled();
    expect(imported).not.toHaveBeenCalled();
    expect(f.server.requests).toHaveLength(2);
    expect(f.host.getSessionSnapshot(f.session.id).view.runs.at(-1)?.status).toBe("completed");
  }
  expect(await readFile(join(directory, "agents"), "utf8")).toBe("existing project file");
});
