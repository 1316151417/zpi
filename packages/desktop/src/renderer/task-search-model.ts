// Adapted from ZCode CommandCenterDialog (Apache-2.0).

import type { TaskSearchSnippet } from "../shared/task-search.ts";

export function distinctTaskSnippets(snippets: readonly TaskSearchSnippet[]) {
  const seen = new Set<string>();
  return snippets.filter((snippet) => {
    const key = snippet.text
      .replace(/^\.{3}|\.{3}$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
