import * as Menu from "@radix-ui/react-dropdown-menu";
import { Archive, Copy, Pencil, Pin, PinOff } from "lucide-react";
import type { SessionRecord } from "../shared/bridge.ts";
import { taskPinLimit } from "../shared/config.ts";
import { DirectoryMenuItems } from "./DirectoryMenuItems.tsx";
import { taskRowActivity } from "./sidebar-task-model.ts";
import { archiveSession, refresh, report, useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { WorkspaceEditorSubmenu } from "./WorkspaceEditorSubmenu.tsx";

export function TaskMenuItems({
  record,
  onRename,
  Item = Menu.Item,
  Separator = Menu.Separator,
}: {
  record: SessionRecord;
  onRename: () => void;
  Item?: typeof Menu.Item;
  Separator?: typeof Menu.Separator;
}) {
  const pins = useStore((s) => [...s.sessions.values()].filter((r) => r.pinnedAt != null).length);
  const pinned = record.pinnedAt != null;
  const { archiveDisabled, archiveHint } = taskRowActivity(record);
  const task = (work: () => Promise<unknown>) => void work().catch(report);
  const directoryItems = (
    <DirectoryMenuItems
      Item={Item}
      getPath={async () => unwrap(await window.zpi.getWorkspaceInfo(record.id)).cwd}
    >
      <WorkspaceEditorSubmenu sessionId={record.id} />
    </DirectoryMenuItems>
  );
  if (record.draft) return directoryItems;
  return (
    <>
      <Item
        className="menu-item"
        disabled={!pinned && pins >= taskPinLimit}
        onSelect={() =>
          task(async () => {
            unwrap(await window.zpi.setSessionPinned(record.id, !pinned));
            await refresh();
          })
        }
      >
        {pinned ? <PinOff size={16} /> : <Pin size={16} />}
        {pinned ? "取消置顶" : "置顶"}
      </Item>
      <Item className="menu-item" disabled={Boolean(record.diagnostic)} onSelect={onRename}>
        <Pencil size={16} />
        重命名任务
      </Item>
      <Item
        className="menu-item"
        disabled={archiveDisabled}
        title={archiveHint}
        onSelect={() => task(() => archiveSession(record.id))}
      >
        <Archive size={16} />
        归档任务
        {archiveHint && <small>{archiveHint}</small>}
      </Item>
      <Separator className="menu-separator" />
      {directoryItems}
      <Item
        className="menu-item"
        onSelect={() =>
          task(async () => {
            unwrap(await window.zpi.copySessionPath(record.id));
          })
        }
      >
        <Copy size={14} />
        复制会话路径
      </Item>
    </>
  );
}
