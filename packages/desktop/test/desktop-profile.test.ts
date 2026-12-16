import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { desktopProfile } from "../src/main/desktop-profile.ts";
import { StateStore } from "../src/main/state-store.ts";
import { openStorageGeneration } from "../src/main/storage-generation.ts";
import { taskIndexDatabasePath } from "../src/main/task-index-store.ts";

it("keeps Assistant settings, session databases, global resources and workspaces outside production", () => {
  const home = mkdtempSync(join(tmpdir(), "zpi-profiles-"));
  const appData = join(home, "apps");
  const prod = desktopProfile("ZPI", appData, home, {});
  const trial = desktopProfile(undefined, appData, home, {
    ZPI_DEV_ASSISTANT: "1",
    ZPI_DATA_DIR: prod.userData,
  });
  const dev = desktopProfile(undefined, appData, home, { ZPI_DEV_ASSISTANT: "1" });
  const root = join(appData, "ZPI Assistant");
  expect(dev).toEqual(trial);
  expect(trial).toMatchObject({
    home: root,
    userData: root,
    productRoot: root,
    workspace: join(root, "workspace"),
    worktree: join(root, "worktree"),
  });
  expect(prod.productRoot).toBe(join(home, ".zpi"));
  expect(desktopProfile(undefined, appData, home, { ZPI_NPM_LAUNCH: "1" })).toEqual(prod);
  expect(desktopProfile(undefined, appData, home, {}).name).toBe("ZPI Preview");

  const open = (profile: typeof prod) => {
    const state = (dir: string) =>
      new StateStore(join(dir, "state.sqlite"), taskIndexDatabasePath(profile.productRoot));
    const lock = openStorageGeneration(profile.userData, (dir) => state(dir).close());
    const store = state(lock.directory);
    return {
      store,
      close() {
        store.close();
        lock.close();
      },
    };
  };
  const main = open(prod);
  try {
    const preview = open(trial);
    try {
      preview.store.upsertProject({ id: "trial", name: "trial", path: root, updatedAt: Date.now() });
      expect(main.store.listProjects()).toEqual([]);
      expect(main.store.db.prepare("SELECT project_id FROM task_index.projects").all()).toEqual([]);
    } finally {
      preview.close();
    }
    const restored = open(dev);
    try {
      expect(restored.store.listProjects()).toMatchObject([{ id: "trial" }]);
    } finally {
      restored.close();
    }
  } finally {
    main.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("prioritizes the disposable test directory during assistant development", () => {
  const dir = join(tmpdir(), "owned-test");
  const test = desktopProfile(undefined, tmpdir(), tmpdir(), {
    ZPI_DEV_ASSISTANT: "1",
    ZPI_TEST_MODE: "1",
    ZPI_TEST_DATA_DIR: dir,
  });
  expect(test.userData).toBe(dir);
  expect(test.productRoot).toBe(dir);
});
