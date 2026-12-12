// Adapted from ZCode taskIndexRepo search snippets (Apache-2.0).
// Projectless tasks have individual draft directories but share one recent-task list.
export const taskSearchTextLimit = 200_000;
export const taskSearchSnippetLimit = 4;
export const taskSearchResultLimit = 80;
export const unassignedTaskWorkspace = "ZPI";

export interface TaskSearchText {
  runId: string;
  text: string;
}
export interface TaskSearchSnippet {
  text: string;
  runId?: string;
  matchBefore?: string;
  matchAfter?: string;
}
export function buildTaskSearchSnippets(
  segments: Iterable<TaskSearchText>,
  query: string,
  { includeFallback = true } = {},
): TaskSearchSnippet[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const snippets: TaskSearchSnippet[] = [];
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 140);
  let fallback = "";
  for (const { runId, text } of segments) {
    const folded = text.toLocaleLowerCase();
    let match = folded.indexOf(needle);
    if (match < 0) {
      if (includeFallback && !snippets.length) fallback ||= normalize(text);
      continue;
    }
    // Map only visited matches back to the original text. Expanded lowercase graphemes
    // (İ -> i + combining dot) must not require arrays proportional to the whole history.
    const graphemes =
      folded.length !== text.length ? new Intl.Segmenter().segment(text)[Symbol.iterator]() : undefined;
    let grapheme: Intl.SegmentData | undefined;
    let foldedEnd = 0;
    const originalOffset = (offset: number, after = false) => {
      if (!graphemes) return offset + Number(after);
      while (foldedEnd <= offset) {
        grapheme = graphemes.next().value;
        if (!grapheme) return text.length;
        foldedEnd += grapheme.segment.toLocaleLowerCase().length;
      }
      return (grapheme?.index ?? 0) + (after ? (grapheme?.segment.length ?? 0) : 0);
    };
    let previousEnd = 0;
    while (match >= 0) {
      const matchStart = originalOffset(match);
      const matchEnd = originalOffset(match + needle.length - 1, true);
      const start = Math.max(0, matchStart - 20);
      const end = Math.min(text.length, matchEnd + 72);
      if (start >= previousEnd) {
        snippets.push({
          text: normalize(`${start ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`),
          runId,
          matchBefore: text.slice(start, matchStart),
          matchAfter: text.slice(matchEnd, end),
        });
        if (snippets.length === taskSearchSnippetLimit) return snippets;
        previousEnd = end;
      }
      match = folded.indexOf(needle, match + needle.length);
    }
  }
  return snippets.length ? snippets : fallback ? [{ text: fallback }] : [];
}
