import { ActionHint } from "@zpi-dev/ui";
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SidebarTaskRow } from "../src/renderer/SidebarTaskRow.tsx";
import { formatTaskRelativeTime } from "../src/renderer/sidebar-task-model.ts";
import type { SessionRecord } from "../src/shared/bridge.ts";

const record = { id: "pinned", title: "Pinned task", pinnedAt: 1, updatedAt: 0 } as SessionRecord;
function row(shortcut?: string, overrides: Partial<SessionRecord> = {}, showUpdateTime = false) {
  return renderToStaticMarkup(
    createElement(SidebarTaskRow, {
      record: { ...record, ...overrides },
      showUpdateTime,
      active: false,
      pinLimitReached: false,
      shortcut,
      onSelect() {},
      onPin() {},
      onArchive() {},
    }),
  );
}

describe("task row metadata", () => {
  it.each([false, true])("keeps shortcut hints independent of showUpdateTime=%s", (showUpdateTime) => {
    for (const shortcut of [undefined, "", "⌘1", undefined]) {
      const html = row(shortcut, {}, showUpdateTime);
      expect(html).toContain(`data-shortcut="${Boolean(shortcut)}"`);
      expect(html.includes("task-row-shortcut")).toBe(Boolean(shortcut));
      expect(html.includes(formatTaskRelativeTime(record.updatedAt))).toBe(showUpdateTime && !shortcut);
      if (shortcut) {
        expect(html).toContain('class="task-row-time" data-task-row-metadata="true"><kbd');
        expect(html).toContain("⌘1");
      }
    }
  });

  it("preserves the actionable question badge instead of replacing it with a shortcut", () => {
    const pendingQuestion = { id: "question" } as NonNullable<SessionRecord["pendingQuestion"]>;
    const html = row("⌘1", { pendingQuestion });
    expect(html).toContain("task-question-badge");
    expect(html).toContain("等待确认");
    expect(html).toContain('data-shortcut="false"');
    expect(html).not.toContain("task-row-shortcut");
  });
});

function hints(node: ReactNode): Array<{ label: string; hideWhenDetached?: boolean }> {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<{ children?: ReactNode; label: string; hideWhenDetached?: boolean }>(child))
      return [];
    return child.type === ActionHint ? [child.props] : hints(child.props.children);
  });
}

it.each([false, true])("hides detached archive hints when running=%s", (running) => {
  const tree = SidebarTaskRow({
    record: { ...record, running },
    showUpdateTime: false,
    active: false,
    pinLimitReached: false,
    onSelect() {},
    onPin() {},
    onArchive() {},
  });
  const archive = hints(tree).find((hint) => hint.label === (running ? "请先停止运行" : "归档任务"));
  expect(archive?.hideWhenDetached).toBe(true);
  expect(hints(tree).find((hint) => hint.label === "取消置顶任务")?.hideWhenDetached).toBeUndefined();
  expect(row(undefined, { running })).toContain(
    `aria-label="归档任务 Pinned task"${running ? ' disabled=""' : ""}`,
  );
});
