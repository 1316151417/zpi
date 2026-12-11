// Adapted from ZCode ProjectSidebarListHeader (Apache-2.0), 3c5b2276.

import { ActionHint } from "@zpi-dev/ui";
import { Search } from "lucide-react";
export function TaskListHeader({ onSearch, searchShortcut }: { onSearch?(): void; searchShortcut?: string }) {
  return (
    <div className="sidebar-task-toolbar" data-testid="sidebar-search-toolbar">
      <span className="sidebar-list-title" data-testid="sidebar-list-title">
        任务列表
      </span>
      {onSearch && (
        <div className="sidebar-task-toolbar-actions">
          <ActionHint label="搜索" shortcut={searchShortcut} appearance="control">
            <button
              className="task-search-trigger"
              aria-label="搜索"
              data-testid="sidebar-search-open"
              onClick={onSearch}
            >
              <Search className="task-list-header-icon" />
            </button>
          </ActionHint>
        </div>
      )}
    </div>
  );
}
