import { createPreviewLoader } from "@zpi-dev/ui";
import { unwrap } from "./unwrap.ts";
export const previewLoader = createPreviewLoader({
  getChangedPaths: async (id, runId) => {
    const changes = unwrap(await window.zpi.getChanges(id, runId, "paths"));
    return changes
      .filter(
        (change) =>
          !change.snapshotUnavailable && change.status !== "deleted" && change.status !== "reverted",
      )
      .map((change) => change.path);
  },
  checkFilesExist: (params, id) => window.zpi.checkPreviewFiles(id, params.paths).then(unwrap),
});
