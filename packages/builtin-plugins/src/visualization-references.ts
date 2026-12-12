import { codeRanges } from "@zpi-dev/coding-agent/input";
import { visualizationIdPattern } from "./visualization.ts";

export type VisualizationPart = { kind: "text"; text: string; index: number } | { kind: "card"; id: string };

const prefix = '::visualize{id="';

function incompleteReference(line: string) {
  return (
    prefix.startsWith(line) ||
    (line.startsWith(prefix) && /^[a-f0-9-]{0,36}"?$/u.test(line.slice(prefix.length)))
  );
}

// References occupy a whole line. Keep Markdown examples literal and never
// consume a neighboring paragraph while the model is streaming a partial ID.
export function visualizationReply(source: string, streaming = false) {
  if (!source.includes(streaming ? ":" : prefix)) return;
  let ranges: ReturnType<typeof codeRanges> | undefined;
  const parts: VisualizationPart[] = [];
  const prose: string[] = [];
  let cursor = 0;
  const appendText = (end: number) => {
    const text = source
      .slice(cursor, end)
      .replace(/^[\r\n]+/u, "")
      .trimEnd();
    if (!text) return;
    parts.push({ kind: "text", text, index: prose.length });
    prose.push(text);
  };
  for (const match of source.matchAll(/^ {0,3}(:[^\r\n]*)/gmu)) {
    const line = match[1].trimEnd();
    const id = line.startsWith(prefix) && line.endsWith('"}') ? line.slice(prefix.length, -2) : "";
    const complete = visualizationIdPattern.test(id);
    const end = match.index + match[0].length;
    if (!complete && !(streaming && end === source.length && incompleteReference(line))) continue;
    ranges ??= codeRanges(source);
    if (ranges.some(([start, end]) => match.index >= start && match.index < end)) continue;
    appendText(match.index);
    if (complete) parts.push({ kind: "card", id });
    cursor = end;
  }
  if (!cursor) return;
  appendText(source.length);
  return { parts, text: prose.join("\n\n") };
}
