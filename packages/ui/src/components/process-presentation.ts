// Adapted from ZCode lib/workDuration.ts, ai-elements/reasoning.tsx and
// v4/conversationTurnWorkSegments.ts (Apache-2.0).
// See licenses/third-party-notices.txt for provenance.

import { visualizationReply } from "@zpi-dev/builtin-plugins/visualization-references";
import type { RunView, ViewBlock } from "../types.ts";

function runAnswerCandidate(run: RunView) {
  // 与轮尾展示共用判定：后续思考不遮挡答复，工具收尾或未标记的过程正文不能冒充最终答复。
  const tail = run.orderedBlocks.findLast(
    (block) => block.type === "tool" || (block.type === "text" && block.text.trim()),
  );
  return tail?.type === "text" && run.finalAnswerBlockIds.includes(tail.id) ? tail : undefined;
}

// Streaming prose stays in the work fold unless it contains a visual.
// Rendering and search must agree on which block and paragraphs are visible.
export function replyPresentation(run: RunView, enabled: boolean) {
  const candidate = enabled || run.status !== "running" ? runAnswerCandidate(run) : undefined;
  const placement =
    enabled && candidate
      ? visualizationReply(candidate.text, Boolean(candidate.streaming || candidate.interrupted))
      : undefined;
  return { reply: run.status === "running" && !placement ? undefined : candidate, placement };
}

export function replyPartKey(base: string, index: number) {
  return index ? `${base}:part:${index}` : base;
}

export function runPresentation(run: RunView, { reply, placement } = replyPresentation(run, false)) {
  const merged: (ViewBlock & { lastBlockId?: string })[] = [];
  const boundaries = new Set(run.compactions?.map((marker) => marker.afterBlockId));
  for (const block of run.orderedBlocks) {
    const previous = merged.at(-1);
    if (
      block.type === "thinking" &&
      previous?.type === "thinking" &&
      previous.messageId === block.messageId &&
      !boundaries.has(previous.lastBlockId ?? previous.id)
    ) {
      // 只合并展示副本，保留首项身份和整段耗时；原始条目仍参与存储和协议回放。
      const streaming = Boolean(previous.streaming || block.streaming);
      merged[merged.length - 1] = {
        ...previous,
        text: [previous.text, block.text].filter((text) => text.trim()).join("\n\n"),
        streaming,
        interrupted: Boolean(previous.interrupted || block.interrupted),
        endedAt: streaming ? undefined : block.endedAt,
        lastBlockId: block.id,
      };
    } else merged.push(block);
  }
  const process = merged.filter((block) => block !== reply && (block.type === "tool" || block.text.trim()));
  return {
    process,
    answer: run.status === "running" ? undefined : reply,
    defaultOpen: !placement && (run.status !== "completed" || (!reply && process.length > 0)),
  };
}

export function workDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const parts = [
    { value: Math.floor(totalSeconds / 86_400), unit: "天" },
    { value: Math.floor((totalSeconds % 86_400) / 3_600), unit: "时" },
    { value: Math.floor((totalSeconds % 3_600) / 60), unit: "分" },
    { value: totalSeconds % 60, unit: "秒" },
  ].filter((part) => part.value > 0);
  return parts
    .slice(0, 2)
    .map((part) => `${part.value} ${part.unit}`)
    .join(" ");
}

export function reasoningSummary(text: string): string {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]?.trim();
    if (line) return line;
  }
  return "";
}

export function reasoningDuration(durationMs?: number): string {
  // ZCode 思考耗时始终向上取整为秒；历史缺少耗时时仍显示完整状态文案。
  return durationMs === undefined ? "持续了几秒" : `持续了 ${Math.max(1, Math.ceil(durationMs / 1000))} 秒`;
}
