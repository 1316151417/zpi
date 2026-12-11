// Adapted from ZCode a4b44451, Apache-2.0.
import type { BackgroundTask, SubagentTask } from "@zpi-dev/builtin-plugins/types";

export function compactTaskReminders(
  tasks: { subagents: readonly SubagentTask[]; backgroundTasks: readonly BackgroundTask[] },
  tools: readonly string[],
  now = Date.now(),
) {
  const canContinue = tools.includes("SendMessage");
  const canRead = tools.includes("read") || tools.includes("bash");
  const agents = tasks.subagents.flatMap((task) => {
    const id = escapeText(task.agentId);
    const description = escapeText(task.description);
    if (task.status === "running")
      return [
        `Background agent "${description}" (${id}) is still running. Do NOT spawn a duplicate. You will be notified when it completes.${canContinue ? " Send it a message with SendMessage if you need a progress report before then." : ""}`,
      ];
    if (!task.endedAt || now - task.endedAt >= 30000) return [];
    if (task.status === "aborted" || task.status === "interrupted")
      return [`Task "${description}" (${id}) was stopped.`];
    return [
      [
        `Task ${id} (type: local_agent) (status: ${task.status}) (description: ${description})`,
        ...(task.error ? [`Delta: ${escapeText(task.error)}`] : []),
        ...(canContinue ? ["Send it a message with SendMessage to retrieve its result."] : []),
      ].join(" "),
    ];
  });
  const shells = tasks.backgroundTasks
    .filter((t) => t.status === "running")
    .map((task) => {
      const command = truncate(oneLine(task.command), 500);
      return [
        `Background shell ${escapeText(task.taskId)} ("${truncate(oneLine(task.description), 200)}") is still running (command, shown on one line: \`${command}\`).`,
        "Do not start it again; to restart it, stop it with TaskStop first.",
        ...(canRead && task.outputPath ? [`You can read its output at ${escapePath(task.outputPath)}.`] : []),
      ].join(" ");
    });
  return [...agents, ...shells];
}
const INVISIBLE_CHARS = /[\p{Cs}\p{Cf}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu;

function oneLine(text: string): string {
  const visible = Array.from(text.replace(INVISIBLE_CHARS, ""))
    .filter((char) => !isControlChar(char) || isWhitespaceControl(char))
    .join("");
  return visible.replace(/\s+/g, " ").trim();
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let kept = text.slice(0, maxChars);
  // 不把代理对切成半个字符。
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  return `${kept}\u2026 [+${text.length - kept.length} chars]`;
}

function escapeText(text: string): string {
  return escapeControlChars(text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
}

function escapePath(path: string): string {
  return escapeControlChars(path.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
}

// 控制字符与 U+2028、U+2029 写成 HTML 实体。
function escapeControlChars(text: string): string {
  return Array.from(text, (char) =>
    isControlChar(char) || char === "\u2028" || char === "\u2029" ? `&#${char.charCodeAt(0)};` : char,
  ).join("");
}

// C0 与 C1 控制字符（U+0000–U+001F、U+007F–U+009F）。
function isControlChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isWhitespaceControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x09 && code <= 0x0d;
}
