import { codeRanges } from "@zpi-dev/coding-agent/input";

export interface VisualizationReference {
  path: string;
  title?: string;
}
export type VisualizationPart =
  | { kind: "text"; text: string; index: number }
  | ({ kind: "card" } & VisualizationReference);

const prefix = "::visualize{";

function reference(json: string): VisualizationReference | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return;
  }
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).some((key) => key !== "path" && key !== "title") ||
    !("path" in value) ||
    typeof value.path !== "string" ||
    !/^(?:\/|[A-Za-z]:[\\/])[^\p{Cc}]*\.html$/u.test(value.path)
  )
    return;
  if (!("title" in value)) return { path: value.path };
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > 120) return;
  return { path: value.path, title: value.title.trim() };
}

// A directive owns one line. Hide a trailing partial line during streaming,
// without swallowing prose on the next line or touching Markdown examples.
export function visualizationReply(source: string, streaming = false) {
  if (!source.includes(prefix)) {
    if (!streaming) return;
    // At most three spaces of indentation and one incomplete prefix.
    const tail = source.slice(-prefix.length - 3).match(/(?:^|[\r\n]) {0,3}(:\S*)$/u)?.[1];
    if (!tail || !prefix.startsWith(tail)) return;
  }
  let ranges: ReturnType<typeof codeRanges> | undefined;
  const parts: VisualizationPart[] = [];
  const prose: string[] = [];
  const seen = new Set<string>();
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
    const end = match.index + match[0].length;
    const complete = line.startsWith(prefix) && line.endsWith("}");
    if (
      !complete &&
      !(streaming && end === source.length && (prefix.startsWith(line) || line.startsWith(prefix)))
    )
      continue;
    ranges ??= codeRanges(source);
    if (ranges.some(([start, end]) => match.index >= start && match.index < end)) continue;
    appendText(match.index);
    const file = complete && reference(line.slice(prefix.length - 1));
    if (file && !seen.has(file.path)) {
      seen.add(file.path);
      parts.push({ kind: "card", ...file });
    }
    cursor = end;
  }
  if (!cursor) return;
  appendText(source.length);
  return { parts, text: prose.join("\n\n") };
}
