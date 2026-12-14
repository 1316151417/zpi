// Adapted from ZCode GitPane/helpers.ts (Apache-2.0).
import { getPlainTextPatchFallbackLines } from "./patch-preview.ts";
export interface ReviewDiffData {
  path: string;
  availability: "patch" | "binary" | "truncated" | "unavailable";
  patch: string | null;
  beforeContent: string | null;
  afterContent: string | null;
  summary: string | null;
}
export type GitPaneDiffPreviewPlan =
  | { kind: "rich" }
  | { kind: "patch" }
  | { kind: "plain-text"; lines: string[] };
const MAX_RICH_DIFF_FULL_CONTENT_CHAR_COUNT = 180_000;
const MAX_RICH_DIFF_FULL_CONTENT_LINE_COUNT = 1_200;
function countLogicalLines(content: string | null): number {
  if (!content) {
    return 0;
  }

  let lineCount = content.endsWith("\n") ? 0 : 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      lineCount += 1;
    }
  }

  return lineCount;
}

function shouldRenderPatchOnlyGitDiffPreview(diff: ReviewDiffData): boolean {
  // Repo 全文读取失败时 patch 仍然有效，但缺失的一侧不能再补成空文件交给
  // MultiFileDiff。把“不完整内容对”并入既有 patch 安全预检，避免整文件误判为增删。
  if (diff.beforeContent === null || diff.afterContent === null) {
    return true;
  }

  const fullContentCharCount = diff.beforeContent.length + diff.afterContent.length;
  if (fullContentCharCount > MAX_RICH_DIFF_FULL_CONTENT_CHAR_COUNT) {
    return true;
  }

  const fullContentLineCount = Math.max(
    countLogicalLines(diff.beforeContent),
    countLogicalLines(diff.afterContent),
  );

  return fullContentLineCount > MAX_RICH_DIFF_FULL_CONTENT_LINE_COUNT;
}

export function getGitPaneDiffPreviewPlan(diff: ReviewDiffData | null): GitPaneDiffPreviewPlan {
  if (diff?.availability !== "patch" || !diff.patch) {
    return { kind: "rich" };
  }

  const patchOnly = shouldRenderPatchOnlyGitDiffPreview(diff);
  const lines = getPlainTextPatchFallbackLines(diff.patch, patchOnly);
  if (lines) return { kind: "plain-text", lines };
  return patchOnly ? { kind: "patch" } : { kind: "rich" };
}
