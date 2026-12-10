// Adapted from ZCode commandCenterSearchHistory (Apache-2.0).
const historyLimit = 20;
const historyKey = (workspaceKey: string) => `zpi-command-center-search-history:${workspaceKey}`;

export function readTaskSearchHistory(workspaceKey: string): string[] {
  try {
    const entries: unknown = JSON.parse(window.localStorage.getItem(historyKey(workspaceKey)) ?? "[]");
    if (!Array.isArray(entries)) return [];
    // Earlier versions stored task queries alongside file and command searches.
    return entries
      .map((entry) =>
        typeof entry === "string" ? entry : entry?.scope === "conversations" ? entry.query : undefined,
      )
      .filter((query): query is string => typeof query === "string" && Boolean(query.trim()))
      .slice(0, historyLimit);
  } catch {
    return [];
  }
}

export function rememberTaskSearch(workspaceKey: string, query: string) {
  const entries = readTaskSearchHistory(workspaceKey).filter(
    (entry) => entry.toLocaleLowerCase() !== query.toLocaleLowerCase(),
  );
  try {
    window.localStorage.setItem(
      historyKey(workspaceKey),
      JSON.stringify([query, ...entries].slice(0, historyLimit)),
    );
  } catch {
    // Search also works when local storage is unavailable.
  }
}

export function clearTaskSearchHistory(workspaceKey: string) {
  try {
    window.localStorage.removeItem(historyKey(workspaceKey));
  } catch {
    // Local storage may be unavailable.
  }
}
