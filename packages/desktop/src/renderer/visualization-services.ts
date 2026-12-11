import type { VisualizationServices } from "@zpi-dev/ui";
import { widgetUrl } from "../shared/visualization.ts";
import { paneTask } from "./pane-store.ts";
import { unwrap } from "./unwrap.ts";

export const visualizationServices: VisualizationServices = {
  url: widgetUrl,
  openLink: (url) => paneTask(window.zpi.openExternal(url).then(unwrap)),
  read: (sessionId, runId, id) => window.zpi.readVisualization(sessionId, runId, id).then(unwrap),
  regenerate: async (sessionId, title) => {
    unwrap(
      await window.zpi.startRun({
        sessionId,
        text: `请重新生成中断的可视化 ${JSON.stringify(title)}。用 show_widget 生成这一张图。`,
      }),
    );
  },
  drafts: (sessionId, runId) => window.zpi.readVisualizationDrafts(sessionId, runId).then(unwrap),
};
