import { PatchDiff } from "@pierre/diffs/react";
import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppearance } from "../appearance.ts";
import { toolCodeLanguage } from "../code-language.ts";
import type { FindMatch, FindRequest, FindState, FindTarget } from "../find.ts";
import { patchFindTargets } from "../patch-find.ts";
import { isOversizedPatch } from "../patch-preview.ts";
import { userErrorMessage } from "../user-error.ts";
import { useToolTokens } from "./ToolDiff.tsx";
import { findHighlightCSS, useTextFind } from "./use-text-find.ts";
export interface DiffEntry {
  id: string;
  path: string;
  oldPath?: string;
  status: string;
  patch?: string;
  patchAvailable?: boolean;
  reason?: string;
  failed?: boolean;
}
type SingleSideLine = FindTarget & { lineNumber: number; kind: "added" | "removed" };

/** New/deleted files use ZCode's single-gutter lightweight preview, even for small patches. */
function singleSidePatchLines(entry: DiffEntry, lines: readonly string[]): SingleSideLine[] | undefined {
  const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
  if (firstHunk < 0) return;
  const headers = lines.slice(0, firstHunk);
  const added = entry.status === "created" || headers.some((line) => /^--- \/dev\/null(?:\t.*)?$/.test(line));
  const removed =
    entry.status === "deleted" || headers.some((line) => /^\+\+\+ \/dev\/null(?:\t.*)?$/.test(line));
  if (added === removed) return;
  const kind = added ? "added" : "removed";
  const marker = added ? "+" : "-";
  const result: SingleSideLine[] = [];
  let lineNumber = 0,
    remaining = 0;
  for (let index = firstHunk; index < lines.length; index++) {
    const line = lines[index];
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const oldCount = Number(hunk[2] ?? 1),
        newCount = Number(hunk[4] ?? 1);
      if (remaining || (added ? oldCount : newCount)) return;
      lineNumber = Number(added ? hunk[3] : hunk[1]);
      remaining = added ? newCount : oldCount;
      continue;
    }
    if (line.startsWith("\\ ") || (!remaining && !line)) continue;
    if (!remaining || line[0] !== marker) return;
    result.push({
      key: `${entry.id}:plain:${index}`,
      path: entry.path,
      text: line.slice(1),
      lineNumber: lineNumber++,
      kind,
    });
    remaining--;
  }
  return !remaining && result.length ? result : undefined;
}

function SingleSidePatch({ lines, focusKey }: { lines: SingleSideLine[]; focusKey?: string }) {
  const code = useMemo(() => lines.map((line) => line.text).join("\n"), [lines]);
  const language = toolCodeLanguage(lines[0]?.path ?? "", code);
  const tokens = useToolTokens(code, language);
  const focusedLine = focusKey ? lines.findIndex((line) => line.key === focusKey) : -1;
  const start = focusedLine >= 2000 ? Math.max(0, focusedLine - 1000) : 0;
  const end = Math.min(lines.length, start + 2000);
  return (
    <section
      className="diff-lightweight"
      data-lightweight-diff-preview
      data-lightweight-diff-highlight-language={language}
      data-lightweight-diff-highlighted={Boolean(tokens)}
      aria-label="文本变更"
    >
      <div className="tool-diff-lines">
        {lines.slice(start, end).map((line, index) => (
          <div className={`tool-diff-line ${line.kind}`} key={line.key}>
            <span className="tool-diff-number" aria-hidden="true">
              {line.lineNumber}
            </span>
            <code className="diff-lightweight-code" data-find-key={line.key}>
              {line.text && tokens?.[start + index]?.length
                ? tokens[start + index].map((token, tokenIndex) => (
                    <span key={tokenIndex} style={{ color: token.color }}>
                      {token.content}
                    </span>
                  ))
                : line.text || " "}
            </code>
          </div>
        ))}
      </div>
      {lines.length > 2000 && (
        <p>
          {start ? `大文件预览第 ${start + 1}–${end} 行` : "大文件预览前 2000 行"}；可打开文件查看完整内容。
        </p>
      )}
    </section>
  );
}

function PlainPatch({ patch, id, focusKey }: { patch: string; id: string; focusKey?: string }) {
  let old = 0,
    current = 0;
  const targets = patchFindTargets(id, "", patch);
  const lines = patch.split(/\r?\n/);
  const targetsByLine = new Map(targets.map((target) => [target.patchLine, target]));
  const focusedLine = focusKey ? (targets.find((target) => target.key === focusKey)?.patchLine ?? -1) : -1;
  const start = focusedLine >= 2000 ? Math.max(0, focusedLine - 1000) : 0;
  const end = Math.min(lines.length, start + 2000);
  return (
    <section className="diff-plain" aria-label="文本变更">
      {lines.map((line, i) => {
        const target = targetsByLine.get(i);
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (header) {
          old = Number(header[1]);
          current = Number(header[2]);
          if (i < start || i >= end) return null;
          return <hr className="diff-hunk" key={i} aria-label={line} />;
        }
        if (
          (!target && (line.startsWith("--- ") || line.startsWith("+++ "))) ||
          line.startsWith("Index:") ||
          /^=+$/.test(line) ||
          /^(diff --git |index |(?:old|new) mode |(?:new|deleted) file mode |(?:rename|copy) (?:from|to) |similarity index )/.test(
            line,
          )
        )
          return null;
        const kind = line[0],
          left = target && [" ", "-"].includes(kind) ? old++ : "",
          right = target && [" ", "+"].includes(kind) ? current++ : "";
        if (i < start || i >= end) return null;
        return (
          <div className={`diff-row ${kind === "+" ? "added" : kind === "-" ? "removed" : ""}`} key={i}>
            <span>{left}</span>
            <span>{right}</span>
            <code className="diff-line-code" data-find-key={target?.key}>
              {[" ", "-", "+"].includes(kind) ? line.slice(1) : line}
            </code>
          </div>
        );
      })}
      {lines.length > 2000 && (
        <p>
          {start ? `大文件预览第 ${start + 1}–${end} 行` : "大文件预览前 2000 行"}；可打开文件查看完整内容。
        </p>
      )}
    </section>
  );
}
class PatchBoundary extends Component<
  { patch: string; id: string; focusKey?: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <PlainPatch patch={this.props.patch} id={this.props.id} focusKey={this.props.focusKey} />
    ) : (
      this.props.children
    );
  }
}
const emptyPatches: Record<string, string> = {};

/** A single file can have multiple operation patches in older sessions. */
export function DiffView({
  entries,
  loadPatch,
  findRequest,
  onFindStateChange,
  wrap = false,
}: {
  findRequest?: FindRequest;
  onFindStateChange?: (state: FindState) => void;
  entries: DiffEntry[];
  loadPatch: (id: string) => Promise<string>;
  wrap?: boolean;
}) {
  const [patches, setPatches] = useState(emptyPatches),
    [error, setError] = useState("");
  const { theme } = useAppearance();
  const root = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<string>();
  const searching = Boolean(findRequest?.query.trim());
  const presentations = useMemo(
    () =>
      entries.map((entry) => {
        const patch = entry.patch ?? patches[entry.id] ?? "";
        const lines = patch.split(/\r?\n/);
        const singleSide = singleSidePatchLines(entry, lines);
        const large = !singleSide && isOversizedPatch(patch, lines.length);
        return { entry, patch, singleSide, large };
      }),
    [entries, patches],
  );
  const findTargets = useMemo(
    () =>
      searching
        ? presentations.flatMap(
            ({ entry, patch, singleSide }) => singleSide ?? patchFindTargets(entry.id, entry.path, patch),
          )
        : [],
    [presentations, searching],
  );
  const navigateFind = useCallback((match: FindMatch, range?: Range) => {
    setFocusKey(match.key);
    const element = range?.startContainer.parentElement;
    element?.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
  }, []);
  useTextFind({
    rootRef: root,
    request: findRequest,
    content: entries,
    scopeKey: "diff",
    targets: findTargets,
    highlightScope: "changes",
    onStateChange: onFindStateChange,
    onNavigate: navigateFind,
  });
  const rendered = useCallback(
    (node: HTMLElement) => node.dispatchEvent(new Event("zpi-diff-render", { bubbles: true })),
    [],
  );
  useEffect(() => {
    setError("");
    const pending = entries.filter((entry) => entry.patchAvailable && entry.patch === undefined);
    if (!pending.length) {
      setPatches(emptyPatches);
      return;
    }
    let active = true;
    void Promise.allSettled(
      pending.map(async (entry) => [entry.id, await loadPatch(entry.id)] as const),
    ).then((values) => {
      if (!active) return;
      setPatches(
        Object.fromEntries(values.flatMap((value) => (value.status === "fulfilled" ? [value.value] : []))),
      );
      const failure = values.find((value) => value.status === "rejected");
      if (failure?.status === "rejected") setError(userErrorMessage(failure.reason));
    });
    return () => {
      active = false;
    };
  }, [entries, loadPatch]);
  const shownReasons = new Set<string>();
  return (
    <div ref={root} className={`diff-preview${wrap ? " diff-wrap" : ""}`}>
      {error && <p role="alert">{error}</p>}
      {presentations.map(({ entry, patch, singleSide, large }) => {
        const reason = entry.reason && !shownReasons.has(entry.reason) ? entry.reason : undefined;
        if (reason) shownReasons.add(reason);
        return (
          <section className="diff-entry" key={entry.id} data-diff-id={entry.id}>
            {entry.failed && <p className="run-notice">部分修改失败</p>}
            {entry.oldPath && (
              <p>
                {entry.oldPath} → {entry.path}
              </p>
            )}
            {reason && <p className="run-notice">{reason}</p>}
            {singleSide ? (
              <SingleSidePatch lines={singleSide} focusKey={searching ? focusKey : undefined} />
            ) : patch ? (
              <PatchBoundary
                key={patch}
                patch={patch}
                id={entry.id}
                focusKey={searching ? focusKey : undefined}
              >
                {large ? (
                  <PlainPatch patch={patch} id={entry.id} focusKey={searching ? focusKey : undefined} />
                ) : (
                  <PatchDiff
                    patch={patch}
                    options={{
                      diffStyle: "unified",
                      themeType: theme,
                      disableFileHeader: true,
                      overflow: wrap ? "wrap" : "scroll",
                      diffIndicators: "bars",
                      lineDiffType: "word-alt",
                      hunkSeparators: "simple",
                      enableLineSelection: false,
                      expandUnchanged: searching,
                      unsafeCSS: findHighlightCSS,
                      onPostRender: rendered,
                    }}
                  />
                )}
              </PatchBoundary>
            ) : entry.patchAvailable ? (
              <p>加载变更…</p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
