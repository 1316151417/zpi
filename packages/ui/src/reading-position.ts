export interface ReadingBookmark {
  top: number;
  following: boolean;
  cursor?: number;
  runId?: string;
  offset?: number;
}

export function readReadingBookmark(value: string | null): ReadingBookmark | null {
  try {
    const data = JSON.parse(value ?? "null");
    if (!data || typeof data.following !== "boolean" || !Number.isFinite(data.top) || data.top < 0)
      return null;
    const bookmark: ReadingBookmark = { top: data.top, following: data.following };
    if (Number.isSafeInteger(data.cursor) && data.cursor >= 0) bookmark.cursor = data.cursor;
    if (typeof data.runId === "string" && data.runId && Number.isFinite(data.offset)) {
      bookmark.runId = data.runId;
      bookmark.offset = data.offset;
    }
    return bookmark;
  } catch {
    return null;
  }
}

export type ReadingAnchor = { runId: string; offset: number };

export function readingAnchor(
  root: HTMLElement,
  mode: "reading" | "prepend" = "reading",
): ReadingAnchor | undefined {
  const top = root.getBoundingClientRect().top;
  const bottom = top + root.clientHeight;
  let partial: ReadingAnchor | undefined;
  for (const node of root.querySelectorAll<HTMLElement>("[data-history-run]")) {
    const runId = node.dataset.historyRun;
    const bounds = node.getBoundingClientRect();
    if (!runId || bounds.bottom <= top) continue;
    if (mode === "prepend" && bounds.top >= bottom) break;
    const anchor = { runId, offset: top - bounds.top };
    // 上一页可能补齐首轮开头。优先固定下一条起点可见的消息，找不到时保留当前轮内偏移。
    if (mode === "reading" || bounds.top >= top) return anchor;
    partial ??= anchor;
  }
  return partial;
}

export function restoreReadingAnchor(root: HTMLElement, { runId, offset }: Partial<ReadingAnchor>): boolean {
  if (!runId || offset === undefined) return false;
  const node = root.querySelector<HTMLElement>(`[data-history-run="${CSS.escape(runId)}"]`);
  if (!node) return false;
  root.scrollTop += node.getBoundingClientRect().top - root.getBoundingClientRect().top + offset;
  return true;
}
