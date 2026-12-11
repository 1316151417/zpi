import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DraftStore } from "../src/main/draft-store.ts";
import { StateStore } from "../src/main/state-store.ts";
import { type SettingsData, SettingsStore } from "../src/main/storage.ts";

it("reopens settings and drafts from disk without touching legacy public files", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-preferences-reopen-"));
  const path = join(root, "state.sqlite");
  const encryption = {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  };
  let state = new StateStore(path);
  try {
    const task = { id: "task", title: "Task", projectId: null, createdAt: 1, updatedAt: 1 };
    state.upsertTask(task);
    const settings = new SettingsStore(root, encryption, state);
    settings.updatePreferences({ theme: "dark", showModelPerformance: true });
    const saved = state.getSetting<SettingsData>("app");
    if (!saved) throw new Error("Expected saved settings");
    const { interactionBehavior, showTaskUpdateTime, showSearchButton, ...legacyPreferences } =
      saved.interface;
    expect(interactionBehavior).toBe("immediate");
    expect(showTaskUpdateTime).toBe(false);
    expect(showSearchButton).toBe(false);
    state.setSetting("app", { ...saved, interface: legacyPreferences });
    const restored = new SettingsStore(root, encryption, state);
    expect(restored.get().interface).toMatchObject({
      interactionBehavior: "immediate",
      showModelPerformance: true,
      showTaskUpdateTime: false,
      showSearchButton: false,
    });
    state.setSetting("app", { ...saved, interface: { ...legacyPreferences, interactionBehavior: "queue" } });
    const migrated = new SettingsStore(root, encryption, state);
    expect(migrated.get().interface.interactionBehavior).toBe("immediate");
    expect(() => migrated.updatePreferences({ interactionBehavior: "queue" as never })).toThrow();
    expect(() => migrated.updatePreferences({ showSearchButton: "yes" as never })).toThrow();
    migrated.updatePreferences({ interactionBehavior: "guide", showSearchButton: true });
    expect(() => restored.updatePreferences({ interactionBehavior: "unsupported" as never })).toThrow();
    const draft = {
      text: "Saved draft",
      fileReferences: [],
      selection: [2, 4] as [number, number],
      revision: 7,
    };
    new DraftStore(state).save(task.id, draft);
    for (const file of ["settings.json", "projects.json"])
      await writeFile(join(root, file), "legacy invalid JSON");
    state.close();
    state = new StateStore(path);
    expect(new SettingsStore(root, encryption, state).get().interface).toMatchObject({
      theme: "dark",
      interactionBehavior: "guide",
      showSearchButton: true,
    });
    expect(new DraftStore(state).get(task.id)).toEqual(draft);
    for (const file of ["settings.json", "projects.json"])
      expect(await readFile(join(root, file), "utf8")).toBe("legacy invalid JSON");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
