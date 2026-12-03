import { type ReactNode, useState } from "react";
import type { SessionRecord } from "../shared/bridge.ts";
import { taskPage } from "./sidebar-task-model.ts";

export function SidebarTaskEmpty() {
  return <div className="task-list-empty">暂无任务</div>;
}

export function SidebarTaskList({
  tasks,
  renderRow,
}: {
  tasks: SessionRecord[];
  renderRow(record: SessionRecord): ReactNode;
}) {
  const pageSize = 5;
  const [limit, setLimit] = useState(pageSize);
  const page = taskPage(tasks, limit);
  if (!tasks.length) return <SidebarTaskEmpty />;
  return (
    <div className="recent-sessions" data-task-limit={limit}>
      <div className="task-list-rows">{page.items.map((record) => renderRow(record))}</div>
      {page.hasMore && (
        <div className="task-show-more task-show-more-global">
          <button onClick={() => setLimit((current) => current + pageSize)}>显示更多</button>
        </div>
      )}
    </div>
  );
}
