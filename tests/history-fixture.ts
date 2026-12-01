import { basename, join } from "node:path";
import type { Page } from "@playwright/test";
import { StateStore } from "../packages/desktop/src/main/state-store.ts";
import { openStorageGeneration } from "../packages/desktop/src/main/storage-generation.ts";
import { seedHistory as seedStoredHistory } from "../packages/desktop/test/helpers/history-fixture.ts";

export async function hoverConversationNavigator(page: Page) {
  const bounds = await page.locator("main .conversation-wrap").boundingBox();
  if (!bounds) throw new Error("Missing conversation");
  await page.mouse.move(bounds.x + 22, bounds.y + bounds.height - 24);
}

/** Seed the same SQLite generation/transcript format consumed by the real desktop. */
export function seedHistory(
  dir: string,
  cwd: string,
  calls: number,
  options: Parameters<typeof seedStoredHistory>[4] = {},
) {
  const storage = openStorageGeneration(dir, (directory) => {
    new StateStore(join(directory, "state.sqlite"), join(dir, "v2", "tasks-index.sqlite")).close();
  });
  try {
    const state = new StateStore(
      join(storage.directory, "state.sqlite"),
      join(dir, "v2", "tasks-index.sqlite"),
    );
    try {
      if (options?.projectId && !state.listProjects().some((p) => p.id === options.projectId))
        state.upsertProject({ id: options.projectId, name: basename(cwd), path: cwd, updatedAt: Date.now() });
      return seedStoredHistory(state, storage.directory, cwd, calls, options, dir);
    } finally {
      state.close();
    }
  } finally {
    storage.close();
  }
}
