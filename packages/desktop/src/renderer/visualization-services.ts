import type { VisualizationServices } from "@zpi-dev/ui";
import { widgetUrl } from "../shared/visualization.ts";
import { paneTask, usePane } from "./pane-store.ts";
import { markSessionRead, useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";

export const visualizationServices: VisualizationServices = {
  url: widgetUrl,
  openLink: (url) => paneTask(window.zpi.openExternal(url).then(unwrap)),
  interact: (sessionId) => {
    const { selected, sessions } = useStore.getState();
    if (selected === sessionId) return paneTask(markSessionRead(sessionId));
    // A side chat must not replace the active main session. Ignore late input
    // from retained frames after switching tabs or closing the pane.
    const { open, fullView, active, tabs } = usePane.getState();
    const record = sessions.get(sessionId);
    if (!open || fullView === "conversation" || (!record?.running && record?.unreadAt === undefined)) return;
    const tab = tabs.find((tab) => tab.id === active);
    if (tab?.type === "side-chat" && tab.sessionId === selected && tab.childSessionId === sessionId)
      paneTask(window.zpi.setVisibleSideChat(sessionId).then(unwrap));
  },
  showImageMenu: (png) => window.zpi.showWidgetImageMenu(png).then(unwrap),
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
