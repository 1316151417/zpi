// Adapted from ZCode exploreToolCall.ts, conversationAssistantWorkItems.ts and
// ToolCallBlocks/renderers (872ad96, Apache-2.0); see licenses/third-party-notices.txt.
import { assistantToolLabels } from "@zpi-dev/assistant/types";
import type { ViewBlock } from "../types.ts";
import { completeToolInput, toolInputPreview } from "./tool-input-preview.ts";

export type ToolView = Extract<ViewBlock, { type: "tool" }>;
export type ToolGroupView = {
  kind: "explore" | "execute";
  id: string;
  children: ToolView[];
  running: boolean;
};
export type ProcessItem = { kind: "block"; block: ViewBlock; id: string } | ToolGroupView;

export function toolInput(block: ToolView): Record<string, unknown> {
  // 流式参数尚未组成 JSON 时不能提前猜测命令分类，以免父分组跳位。
  return completeToolInput(block) ?? {};
}

export function toolCommand(block: ToolView): string {
  const input = toolInput(block);
  return typeof input.command === "string" ? input.command.trim() : "";
}

export function executionCommand(command: string): string {
  return command
    .trim()
    .replace(/^(?:\/bin\/)?(?:zsh|bash|sh)\s+-lc\s+/i, "")
    .trim();
}

type PatchPreviewLine = {
  kind: "added" | "removed" | "context" | "separator" | "truncated";
  text: string;
  lineNumber?: number;
};

export function patchPreviewLines(patch: string): PatchPreviewLine[] {
  const isHeader = (line: string) => line === "@@" || line.startsWith("@@ ");
  const raw = patch.split(/\r?\n/);
  const firstHunk = raw.findIndex(isHeader);
  const lines =
    firstHunk < 0
      ? raw.filter((line) => line.trim() && !/^(diff --git |index |--- |\+\+\+ )/.test(line))
      : raw;
  while (lines.at(-1) === "") lines.pop();
  const start = Math.max(firstHunk, 0);
  const bodyStart = firstHunk + 1;
  const truncated = lines.length - bodyStart > 800;
  const rows: PatchPreviewLine[] = [];
  let oldLine: number | undefined;
  let newLine: number | undefined;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    // Continue tracking both file positions through the omitted middle of a large patch.
    const visible = !truncated || i < bodyStart + 400 || i >= lines.length - 399;
    if (truncated && i === bodyStart + 400)
      rows.push({
        kind: "truncated",
        text: `Diff 预览已截断：省略了 ${lines.length - bodyStart - 799} 行。`,
      });
    if (isHeader(line)) {
      const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      // A zero-length range points to the line *before* an insertion or deletion.
      const next = range ? Number(range[3]) + Number(range[4] === "0") : undefined;
      if (i !== firstHunk && visible) {
        const gap = next !== undefined && newLine !== undefined ? next - newLine : 0;
        rows.push({ kind: "separator", text: gap > 0 ? `省略了 ${gap} 行未改动代码` : "下一处变更" });
      }
      oldLine = range ? Number(range[1]) + Number(range[2] === "0") : undefined;
      newLine = next;
      continue;
    }
    const marker = line[0];
    const lineNumber = marker === "-" ? oldLine : marker === "+" || marker === " " ? newLine : undefined;
    if (visible) {
      rows.push({
        kind: marker === "+" ? "added" : marker === "-" ? "removed" : "context",
        text: /^[ +-]/.test(line) ? line.slice(1) : line,
        lineNumber,
      });
    }
    if ((marker === "-" || marker === " ") && oldLine !== undefined) oldLine++;
    if ((marker === "+" || marker === " ") && newLine !== undefined) newLine++;
  }
  return rows;
}

export function unwrapCommand(command: string): string {
  const trimmed = command.trim();
  const shell = /^(?:\/bin\/)?(?:zsh|bash|sh)\s+-lc\s+([\s\S]+)$/i.exec(trimmed);
  const powershell = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[\s\S]*?\s-(?:command|c)\s+([\s\S]+)$/i.exec(
    trimmed,
  );
  const inner = (shell?.[1] ?? powershell?.[1] ?? trimmed).trim();
  return ['"', "'"].includes(inner[0]) && inner.at(-1) === inner[0] ? inner.slice(1, -1).trim() : inner;
}

const READ_COMMAND =
  /\b(rg|grep|find|ls|cat|head|tail|wc|stat|pwd|which|readlink|tree|sed\s+-n|get-childitem|gci|dir|get-content|gc|type|select-string|sls|get-location|test-path|resolve-path)\b|^git\s+(status|log|show|diff)\b/i;
const WRITE_COMMAND =
  /\b(sed\s+-i|perl\s+-pi|tee|mv|cp|rm|mkdir|rmdir|touch|truncate|chmod|chown|remove-item|del|erase|set-content|add-content|clear-content|out-file|new-item|move-item|copy-item|rename-item|set-item)\b|^git\s+(add|commit|rm|mv|checkout|switch|restore|reset|clean|revert|cherry-pick|merge|rebase)\b/i;
const WRITE_REDIRECT = /(^|[^\d<])>>?\s*\S|&>\s*\S/i;

export function toolGroupKind(block: ToolView): ToolGroupView["kind"] | undefined {
  if (block.name === "read") return "explore";
  if (block.name !== "bash") return;
  const commands = unwrapCommand(toolCommand(block))
    .split(/&&|\|\||;/g)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!commands.length) return;
  if (commands.some((part) => WRITE_COMMAND.test(part) || WRITE_REDIRECT.test(part))) return "execute";
  return commands.some((part) => READ_COMMAND.test(part)) ? "explore" : "execute";
}

export function processItems(blocks: ViewBlock[], running: boolean): ProcessItem[] {
  const visible = blocks.filter(
    (block) =>
      !(block.type === "thinking" && !block.text.trim()) &&
      !(
        block.type === "tool" &&
        block.name === "bash" &&
        ["preparing", "running"].includes(block.status) &&
        !toolCommand(block)
      ),
  );
  const items: ProcessItem[] = [];
  for (let index = 0; index < visible.length; ) {
    const block = visible[index];
    const kind = block.type === "tool" ? toolGroupKind(block) : undefined;
    if (block.type !== "tool" || !kind) {
      items.push({ kind: "block", block, id: block.id });
      index++;
      continue;
    }
    const children = [block];
    index++;
    while (index < visible.length) {
      const next = visible[index];
      if (next.type !== "tool" || toolGroupKind(next) !== kind) break;
      children.push(next);
      index++;
    }
    // 和 ZCode 一样，第二个连续同类工具到达才升级父组；身份固定在首项。
    if (children.length === 1) items.push({ kind: "block", block, id: block.id });
    else
      items.push({ kind, id: `${kind}:${block.id}`, children, running: running && index === visible.length });
  }
  return items;
}

export function groupSummary(group: ToolGroupView): string {
  if (group.kind === "execute") {
    const failed = group.children.filter((block) => block.status === "error").length;
    return [`${group.children.length} 个命令`, ...(failed ? [`${failed} 个失败`] : [])].join(", ");
  }
  const counts = { search: 0, list: 0, file: 0 };
  for (const block of group.children) {
    const command = unwrapCommand(toolCommand(block)).toLowerCase();
    if (/(^|\s)(rg|grep|ripgrep|git\s+grep)(\s|$)/i.test(command)) counts.search++;
    else if (/(^|\s)(ls|find|tree|dir)(\s|$)/i.test(command)) counts.list++;
    else counts.file++;
  }
  return (
    [
      [counts.search, "搜索"],
      [counts.list, "列表"],
      [counts.file, "文件"],
    ] as const
  )
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(", ");
}

export function toolFile(block: ToolView, cwd?: string) {
  const value = toolInputPreview(block)?.path;
  const path = block.fileChange?.path ?? (typeof value === "string" ? value.trim() : "");
  if (!path) return;
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "");
  const relative = root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
  const name = normalized.split("/").at(-1) || normalized;
  const directory = relative.slice(0, Math.max(0, relative.length - name.length));
  return { path, name, directory };
}

const labels: Record<string, [string, string]> = {
  ...assistantToolLabels,
  CronCreate: ["正在创建定时任务", "已创建定时任务"],
  CronUpdate: ["正在更新定时任务", "已更新定时任务"],
  CronList: ["正在查询定时任务", "已查询定时任务"],
  CronDelete: ["正在删除定时任务", "已删除定时任务"],
  CronPauseSelf: ["正在暂停定时任务", "已暂停定时任务"],
  AskUserQuestion: ["正在询问", "已询问"],
  read: ["正在读取", "读取"],
  bash: ["正在执行", "终端"],
  write: ["正在写入", "写入"],
  edit: ["正在编辑", "编辑"],
  web_search: ["正在搜索", "联网搜索"],
  web_fetch: ["正在读取", "读取网页"],
};

export function toolLabel(block: Pick<ToolView, "name" | "status">): string {
  const running = block.status === "preparing" || block.status === "running";
  return labels[block.name]?.[running ? 0 : 1] ?? block.name;
}
