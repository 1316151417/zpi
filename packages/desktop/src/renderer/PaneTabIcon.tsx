import { FileIcon } from "@zpi-dev/ui";
import {
  Activity,
  Bot,
  BotMessageSquare,
  CalendarClock,
  File,
  FileDiff,
  FolderOpen,
  Globe,
  MessageSquareText,
  SquareTerminal,
} from "lucide-react";
import type { PaneTabSummary } from "./pane-store.ts";
export function PaneTabIcon({ tab }: { tab: PaneTabSummary }) {
  if (tab.type === "new-tab") return <File size={14} />;
  if (tab.type === "file-manager") return <FolderOpen size={14} />;
  if (tab.type === "subagent") return tab.assistantTask ? <BotMessageSquare size={14} /> : <Bot size={14} />;
  if (tab.type === "assistant-automation") return <CalendarClock size={14} />;
  if (tab.type === "task-directory") return <Activity size={14} />;
  if (tab.type === "side-chat" || tab.type === "side-chat-loading") return <MessageSquareText size={14} />;
  if (tab.type === "review") return <FileDiff size={14} />;
  if (tab.type === "file-diff") return <FileIcon path={tab.path} size={14} />;
  if (tab.type === "terminal" || tab.type === "background-task") return <SquareTerminal size={14} />;
  if (tab.type === "file") return <FileIcon path={tab.preview.path} size={14} />;
  return <Globe size={14} />;
}
