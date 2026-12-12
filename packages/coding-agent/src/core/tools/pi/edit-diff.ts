// Adapted from Pi c20cb09772bf4e2590a316cb54514cef76df4293.
// Copyright (c) 2025 Mario Zechner. MIT license: licenses/third-party-notices.txt.
/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import * as Diff from "diff";

function detectLineEnding(content: string): "\r\n" | "\r" | "\n" {
  const ending = content.match(/\r\n|\r|\n/)?.[0];
  return ending === "\r\n" || ending === "\r" ? ending : "\n";
}

function normalizeToLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function restoreLineEndings(text: string, ending: "\r\n" | "\r" | "\n"): string {
  return ending === "\n" ? text : text.replace(/\n/g, ending);
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * - Strip trailing whitespace from each line
 * - Normalize smart quotes to ASCII equivalents
 * - Normalize Unicode dashes/hyphens to ASCII hyphen
 * - Normalize special Unicode spaces to regular space
 */
function normalizeForFuzzyMatch(text: string): string {
  return (
    text
      .normalize("NFKC")
      // Strip trailing whitespace per line
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      // Smart single quotes → '
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      // Smart double quotes → "
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
      // Various dashes/hyphens → -
      // U+2010 hyphen, U+2011 non-breaking hyphen, U+2012 figure dash,
      // U+2013 en-dash, U+2014 em-dash, U+2015 horizontal bar, U+2212 minus
      .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
      // Special spaces → regular space
      // U+00A0 NBSP, U+2002-U+200A various spaces, U+202F narrow NBSP,
      // U+205F medium math space, U+3000 ideographic space
      .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
  );
}

function splitLinesWithEndings(content: string): string[] {
  return content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g) ?? [];
}

interface LineSpan {
  start: number;
  end: number;
}

interface MatchedEdit {
  editIndex: number;
  matchIndex: number;
  matchLength: number;
  newText: string;
}

function getLineSpans(content: string): LineSpan[] {
  let offset = 0;
  return splitLinesWithEndings(content).map((line) => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

// applyEdits has already sorted and checked these ranges. Copy each unchanged span once.
function applyReplacements(content: string, edits: MatchedEdit[], start = 0, end = content.length): string {
  let result = "";
  for (const { matchIndex, matchLength, newText } of edits) {
    result += content.slice(start, matchIndex) + newText;
    start = matchIndex + matchLength;
  }
  return result + content.slice(start, end);
}

/** Rewrite only touched lines from the normalized base. Copy all other lines verbatim. */
function applyReplacementsPreservingUnchangedLines(
  originalContent: string,
  baseContent: string,
  edits: MatchedEdit[],
): string {
  const originalLines = splitLinesWithEndings(originalContent);
  const baseLines = getLineSpans(baseContent);
  if (originalLines.length !== baseLines.length) {
    throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
  }

  // Edits touching the same line must be rewritten together, even when their ranges are disjoint.
  const groups: Array<{ startLine: number; endLine: number; edits: MatchedEdit[] }> = [];
  let line = 0;
  for (const edit of edits) {
    while (line < baseLines.length && baseLines[line].end <= edit.matchIndex) line++;
    const startLine = line;
    const end = edit.matchIndex + edit.matchLength;
    while (line < baseLines.length && baseLines[line].end < end) line++;
    if (line === baseLines.length) throw new Error("Replacement range is outside the base content.");

    const current = groups.at(-1);
    if (current && startLine < current.endLine) {
      current.endLine = line + 1;
      current.edits.push(edit);
    } else groups.push({ startLine, endLine: line + 1, edits: [edit] });
  }

  let originalLineIndex = 0;
  let result = "";
  for (const group of groups) {
    result += originalLines.slice(originalLineIndex, group.startLine).join("");

    const rewritten = applyReplacements(
      baseContent,
      group.edits,
      baseLines[group.startLine].start,
      baseLines[group.endLine - 1].end,
    );
    const lines = group.endLine - group.startLine;
    const breaks = lines - (/[\r\n]$/.test(originalLines[group.endLine - 1]) ? 0 : 1);
    if (lines > 1 && (rewritten.match(/\n/g)?.length ?? 0) === breaks) {
      let originalLine = group.startLine;
      result += rewritten.replace(/\n/g, () => detectLineEnding(originalLines[originalLine++]));
    } else result += restoreLineEndings(rewritten, detectLineEnding(originalLines[group.startLine]));
    originalLineIndex = group.endLine;
  }
  result += originalLines.slice(originalLineIndex).join("");

  return result;
}

export interface Edit {
  oldText: string;
  newText: string;
}

// Only the SDK adapter can opt into replace_all. A model-supplied JSON property
// must never disable the native tool's uniqueness check.
const replaceAllMarker = Symbol("replace_all");
export function replaceAllEdit(oldText: string, newText: string): Edit {
  const edit = { oldText, newText, [replaceAllMarker]: true };
  return edit;
}

// All edits in one pass share a coordinate space. Only normalize the file on the first miss.
function findMatches(content: string, edits: Edit[]) {
  let normalized: string | undefined;
  let fuzzyContent: string | undefined;
  const matches = edits.map(({ oldText }) => {
    const index = content.indexOf(oldText);
    if (index >= 0) return { index, length: oldText.length };
    const text = normalizeForFuzzyMatch(oldText);
    normalized ??= normalizeForFuzzyMatch(content);
    const fuzzyIndex = text ? normalized.indexOf(text) : -1;
    if (fuzzyIndex >= 0) fuzzyContent = normalized;
    return { index: fuzzyIndex, length: text.length };
  });
  return { matches, fuzzyContent };
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
    );
  }
  return new Error(
    `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
  );
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `Found at least 2 occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
    );
  }
  return new Error(
    `Found at least 2 occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
  );
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(`oldText must not be empty in ${path}.`);
  }
  return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
    );
  }
  return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/** Match every edit against the same text before applying non-overlapping ranges. */
export function applyEdits(originalContent: string, edits: Edit[], path: string): string {
  if (edits.length === 1 && replaceAllMarker in edits[0]) {
    const { oldText, newText } = edits[0];
    if (!oldText) throw getEmptyOldTextError(path, 0, 1);
    const newContent = originalContent.replaceAll(oldText, () => newText);
    if (newContent !== originalContent) return newContent;
    if (!originalContent.includes(oldText)) throw new Error("old_string was not found");
    throw getNoChangeError(path, 1);
  }
  const normalizedContent = normalizeToLF(originalContent);
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
  }));

  for (let i = 0; i < normalizedEdits.length; i++) {
    if (normalizedEdits[i].oldText.length === 0) {
      throw getEmptyOldTextError(path, i, normalizedEdits.length);
    }
  }

  const initial = findMatches(normalizedContent, normalizedEdits);
  // A fuzzy hit changes the offsets for every edit, including earlier exact hits.
  const replacementBaseContent = initial.fuzzyContent ?? normalizedContent;
  const matches =
    initial.fuzzyContent === undefined
      ? initial.matches
      : findMatches(replacementBaseContent, normalizedEdits).matches;
  const matchedEdits = matches.map(({ index, length }, i): MatchedEdit => {
    if (index < 0) throw getNotFoundError(path, i, edits.length);
    const matchedText = replacementBaseContent.slice(index, index + length);
    if (replacementBaseContent.indexOf(matchedText, index + 1) !== -1)
      throw getDuplicateError(path, i, edits.length);
    return { editIndex: i, matchIndex: index, matchLength: length, newText: normalizedEdits[i].newText };
  });

  matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matchedEdits.length; i++) {
    const previous = matchedEdits[i - 1];
    const current = matchedEdits[i];
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
      );
    }
  }

  const newContent =
    initial.fuzzyContent !== undefined || originalContent !== normalizedContent
      ? applyReplacementsPreservingUnchangedLines(originalContent, replacementBaseContent, matchedEdits)
      : applyReplacements(replacementBaseContent, matchedEdits);

  if (originalContent === newContent) throw getNoChangeError(path, edits.length);
  return newContent;
}

const diffBudget = { timeout: 50, maxEditLength: 1024 };
const maxDiffInputBytes = 4 * 1024 * 1024;
function withinDiffBudget(oldContent: string, newContent: string): boolean {
  return Buffer.byteLength(oldContent) + Buffer.byteLength(newContent) <= maxDiffInputBytes;
}

/** Generate a standard unified patch, or omit it when the computation budget is exceeded. */
export function generateUnifiedPatch(
  path: string,
  oldContent: string,
  newContent: string,
  contextLines = 4,
): string | undefined {
  if (!withinDiffBudget(oldContent, newContent)) return undefined;
  return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
    ...diffBudget,
    context: contextLines,
    headerOptions: Diff.FILE_HEADERS_ONLY,
  });
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
  oldContent: string,
  newContent: string,
  contextLines = 4,
): { diff: string | undefined; firstChangedLine: number | undefined } {
  const parts = withinDiffBudget(oldContent, newContent)
    ? Diff.diffLines(oldContent, newContent, diffBudget)
    : undefined;
  if (!parts) {
    // Keep navigation useful even when the optional preview exceeds its computation budget.
    let line = 1;
    for (let i = 0; i < Math.min(oldContent.length, newContent.length); i++) {
      if (oldContent[i] !== newContent[i]) break;
      if (newContent[i] === "\n") line++;
    }
    return { diff: undefined, firstChangedLine: line };
  }
  const output: string[] = [];

  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");
  const maxLineNum = Math.max(oldLines.length, newLines.length);
  const lineNumWidth = String(maxLineNum).length;

  let oldLineNum = 1;
  let newLineNum = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const raw = part.value.split("\n");
    if (raw[raw.length - 1] === "") {
      raw.pop();
    }

    if (part.added || part.removed) {
      // Capture the first changed line (in the new file)
      if (firstChangedLine === undefined) {
        firstChangedLine = newLineNum;
      }

      // Show the change
      for (const line of raw) {
        if (part.added) {
          const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
          output.push(`+${lineNum} ${line}`);
          newLineNum++;
        } else {
          // removed
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(`-${lineNum} ${line}`);
          oldLineNum++;
        }
      }
      lastWasChange = true;
    } else {
      // Context lines - only show a few before/after changes
      const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
      const hasLeadingChange = lastWasChange;
      const hasTrailingChange = nextPartIsChange;

      if (hasLeadingChange && hasTrailingChange) {
        if (raw.length <= contextLines * 2) {
          for (const line of raw) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }
        } else {
          const leadingLines = raw.slice(0, contextLines);
          const trailingLines = raw.slice(raw.length - contextLines);
          const skippedLines = raw.length - leadingLines.length - trailingLines.length;

          for (const line of leadingLines) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }

          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;

          for (const line of trailingLines) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }
        }
      } else if (hasLeadingChange) {
        const shownLines = raw.slice(0, contextLines);
        const skippedLines = raw.length - shownLines.length;

        for (const line of shownLines) {
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(` ${lineNum} ${line}`);
          oldLineNum++;
          newLineNum++;
        }

        if (skippedLines > 0) {
          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;
        }
      } else if (hasTrailingChange) {
        const skippedLines = Math.max(0, raw.length - contextLines);
        if (skippedLines > 0) {
          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;
        }

        for (const line of raw.slice(skippedLines)) {
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(` ${lineNum} ${line}`);
          oldLineNum++;
          newLineNum++;
        }
      } else {
        // Skip these context lines entirely
        oldLineNum += raw.length;
        newLineNum += raw.length;
      }

      lastWasChange = false;
    }
  }

  return { diff: output.join("\n"), firstChangedLine };
}
