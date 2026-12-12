import { codeRanges } from "./markdown-code.ts";

export interface Mention {
  kind: "file" | "skill" | "session";
  label: string;
  path: string;
  start: number;
  end: number;
  markdown: string;
}
// Consume a whole label even when its destination is incomplete. Restarting
// at every nested '[' would rescan the rest of the draft on each keystroke.
function markdownLinks(text: string) {
  const labels = /\[((?:\\.|[^\\\]])*)/g;
  // Escapes and ordinary characters must be disjoint to avoid backtracking
  // over pasted paths. A single trailing backslash can end a Windows path.
  const bare = /((?:\\[\s\S]|[^\\)])*\\?)\)/y;
  const links = [];
  let checkedTo = 0;
  for (let label = labels.exec(text); label; label = labels.exec(text)) {
    if (!text.startsWith("](", labels.lastIndex)) continue;
    const start = labels.lastIndex + 2;
    let target: string | undefined;
    if (text[start] === "<" && start >= checkedTo) {
      let end = -1;
      // A '>' without a backslash ends this candidate, even if the ')' is
      // missing. Nested '<' before it cannot yield another valid destination.
      for (let i = start; ; i = checkedTo) {
        const close = text.indexOf(">", i + 1);
        checkedTo = close < 0 ? text.length : close;
        if (close < 0) break;
        let slashes = 0;
        while (text[close - 1 - slashes] === "\\") slashes++;
        if (text[close + 1] === ")") {
          end = close;
          if (slashes % 2 === 0) break;
        }
        if (!slashes) break;
      }
      if (end !== -1) {
        target = text.slice(start + 1, end);
        labels.lastIndex = end + 2;
      }
    }
    if (target === undefined) {
      bare.lastIndex = start;
      const match = bare.exec(text);
      if (!match) break;
      target = match[1];
      labels.lastIndex = bare.lastIndex;
    }
    links.push({ start: label.index, end: labels.lastIndex, label: label[1], target });
  }
  return links;
}
const unescapeMarkdown = (value: string) => value.replace(/\\(.)/gs, "$1");
export function buildMentionMarkdown(label: string, path: string): string {
  const title = label.replace(/\\/g, "\\\\").replace(/[[\]]/g, "\\$&");
  const target = path.replace(/\\/g, "\\\\").replace(/[<>]/g, "\\$&");
  return `[${title}](${/[\s()<>]/.test(path) ? `<${target}>` : target})`;
}
// ZCode's canonical # destination, adapted to ZPI's UUID session identities.
const sessionTarget = /^#(?:sess_[a-zA-Z0-9._-]+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
export function buildSessionMentionMarkdown(sessionId: string, label?: string): string {
  const title = label?.trim();
  return title && title !== sessionId ? buildMentionMarkdown(`#${title}`, `#${sessionId}`) : `#${sessionId}`;
}
export function extractSessionReferences(text: string): string[] {
  return [
    ...new Set(
      parseMentions(text)
        .filter((mention) => mention.kind === "session")
        .map((mention) => mention.path.slice(1)),
    ),
  ];
}
export function parseMentions(text: string): Mention[] {
  const result: Mention[] = [];
  if (!text.includes("#") && !text.includes("](")) return result;
  const links = markdownLinks(text);
  const code = codeRanges(text).sort((a, b) => a[0] - b[0]);
  let range = 0;
  const inCode = (index: number) => {
    while (range < code.length && code[range][1] <= index) range++;
    return range < code.length && code[range][0] <= index;
  };
  for (const match of links) {
    if (inCode(match.start)) continue;
    const label = unescapeMarkdown(match.label),
      path = unescapeMarkdown(match.target);
    const session = sessionTarget.test(path);
    if (!session && !/^(?:\/|\.\.?[\\/]|[a-z]:[\\/]|\\\\)/i.test(path)) continue;
    result.push({
      kind: session ? "session" : label.startsWith("$") ? "skill" : "file",
      label: label.replace(session ? /^#/ : /^[$@]/, ""),
      path,
      start: match.start,
      end: match.end,
      markdown: text.slice(match.start, match.end),
    });
  }
  // Both passes visit offsets in document order.
  range = 0;
  let link = 0;
  for (const match of text.matchAll(
    /(^|\s)(#(?:sess_[a-zA-Z0-9._-]+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}))(?=$|\s)/gi,
  )) {
    const start = match.index + match[1].length;
    if (inCode(start)) continue;
    while (link < links.length && links[link].end <= start) link++;
    if (link < links.length && links[link].start <= start) continue;
    result.push({
      kind: "session",
      label: match[2].slice(1),
      path: match[2],
      start,
      end: start + match[2].length,
      markdown: match[2],
    });
  }
  return result.sort((a, b) => a.start - b.start);
}
