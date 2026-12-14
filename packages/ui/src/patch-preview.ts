// Adapted from ZCode patchDiffPreview.ts, Apache-2.0.
import { getFiletypeFromFileName, parsePatchFiles } from "@pierre/diffs";

const MAX_PATCH_DIFF_SAFE_LINE_COUNT = 1_200;
const MAX_PATCH_DIFF_SAFE_CHAR_COUNT = 180_000;
const MAX_PATCH_DIFF_SAFE_HUNK_LINE_NUMBER = 1_200;
const MAX_PLAIN_TEXT_FALLBACK_RENDER_LINES = 800;
const PACKAGE_MANAGER_LOCKFILE_NAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);
const PATCH_DIFF_FORCE_PLAIN_TEXT_FILE_TYPES = new Set(["zsh"]);
// Gradle 脚本会被 @pierre/diffs 识别成普通 text。
// 这类 patch 在部分入口或 worker 不可用时继续走 PatchDiff，仍可能同步解析卡住主线程。
// 这里按文件后缀提前降级成轻量 <pre>，避免点击文件 chip 后整屏不可交互。
const PATCH_DIFF_FORCE_PLAIN_TEXT_PATH_SUFFIXES = [".gradle", ".gradle.kts"];

export function isOversizedPatch(patch: string, lineCount: number) {
  return lineCount > MAX_PATCH_DIFF_SAFE_LINE_COUNT || patch.length > MAX_PATCH_DIFF_SAFE_CHAR_COUNT;
}

function countPatchFileDiffs(lines: readonly string[]): number {
  const gitDiffHeaderCount = lines.filter((line) => line.startsWith("diff --git ")).length;
  if (gitDiffHeaderCount > 0) {
    return gitDiffHeaderCount;
  }

  const parseHunkRange = (line: string): { oldLines: number; newLines: number } | null => {
    const match = line.match(/^@@\s-\d+(?:,(\d+))?\s\+\d+(?:,(\d+))?\s@@/);
    if (!match) {
      return null;
    }
    return {
      oldLines: Number(match[1] ?? "1"),
      newLines: Number(match[2] ?? "1"),
    };
  };

  const isFileHeaderPair = (index: number): boolean => {
    return (lines[index]?.startsWith("--- ") ?? false) && (lines[index + 1]?.startsWith("+++ ") ?? false);
  };

  const consumeHunkBody = (start: number, oldLines: number, newLines: number): number | null => {
    let cursor = start;
    let remainingOld = oldLines;
    let remainingNew = newLines;

    while (remainingOld > 0 || remainingNew > 0) {
      const line = lines[cursor];
      if (line === undefined) {
        return null;
      }

      // 没有 `diff --git` 前缀的多文件 patch 里，
      // 下一个文件头是 `--- a/x` 紧跟 `+++ b/x`。这两行恰好以 `-` / `+` 开头，
      // 把它们当成当前 hunk 的删除/新增行消费掉的话——当模型把 hunk 头的行数
      // 写得比正文多（LLM 常见的 off-by-one）时，多出的配额正好"吃掉"下一文件头，
      // 后续 `@@` 又被当成同一文件的下一个 hunk，导致多文件 patch 被误计为单文件。
      // 这里在消费正文时先探测完整的 `---`/`+++` 文件头对：一旦遇到就提前结束当前 hunk，
      // 把控制权交还外层循环去识别新文件，而不是把文件头并进正文。
      if (isFileHeaderPair(cursor)) {
        return cursor;
      }

      if (line.startsWith("\\ ")) {
        cursor += 1;
        continue;
      }

      if (line.startsWith(" ")) {
        remainingOld -= 1;
        remainingNew -= 1;
      } else if (line.startsWith("-")) {
        remainingOld -= 1;
      } else if (line.startsWith("+")) {
        remainingNew -= 1;
      } else {
        return null;
      }

      if (remainingOld < 0 || remainingNew < 0) {
        return null;
      }
      cursor += 1;
    }

    while (lines[cursor]?.startsWith("\\ ")) {
      cursor += 1;
    }
    return cursor;
  };

  let diffCount = 0;
  let cursor = 0;

  while (cursor < lines.length) {
    const oldHeader = lines[cursor];
    const newHeader = lines[cursor + 1];
    if (!oldHeader?.startsWith("--- ") || !newHeader?.startsWith("+++ ")) {
      cursor += 1;
      continue;
    }

    let hunkCursor = cursor + 2;
    let hasHunk = false;
    let sawHunkHeader = false;

    while (hunkCursor < lines.length) {
      const hunkRange = parseHunkRange(lines[hunkCursor] ?? "");
      if (!hunkRange) {
        break;
      }
      sawHunkHeader = true;

      const nextCursor = consumeHunkBody(hunkCursor + 1, hunkRange.oldLines, hunkRange.newLines);
      if (nextCursor === null) {
        break;
      }

      hasHunk = true;
      hunkCursor = nextCursor;
    }

    if (!hasHunk && !sawHunkHeader) {
      cursor += 1;
      continue;
    }

    // hunk 正文允许出现以 `---` / `+++` 开头的真实文本行，
    // 不能仅按 `---/+++` 生数；但当出现 hunk 头后正文被截断时，也应保守按“有一个文件 diff”计数。
    // 这里按 hunk 头声明的行数消费正文，只把成功解析出 hunk 的 `---/+++` 对识别成文件头，
    // 并在截断场景下保守计数，避免把多文件 patch 误判成单文件。
    diffCount += 1;
    cursor = hasHunk ? hunkCursor : cursor + 2;
  }

  return diffCount;
}

export function getPatchPreviewLineContent(line: string): string {
  if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
    return line.slice(1);
  }

  return line;
}

function isPatchHunkHeaderLine(line: string): boolean {
  return line === "@@" || line.startsWith("@@ ");
}

function getMaxHunkLineNumber(lines: readonly string[]): number {
  let maxLineNumber = 0;

  for (const line of lines) {
    if (!line.startsWith("@@ ")) {
      continue;
    }

    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) {
      continue;
    }

    const oldStart = Number.parseInt(match[1] ?? "0", 10);
    const oldCount = Number.parseInt(match[2] ?? "1", 10);
    const newStart = Number.parseInt(match[3] ?? "0", 10);
    const newCount = Number.parseInt(match[4] ?? "1", 10);
    const oldEnd = oldStart + Math.max(0, Number.isNaN(oldCount) ? 1 : oldCount) - 1;
    const newEnd = newStart + Math.max(0, Number.isNaN(newCount) ? 1 : newCount) - 1;

    maxLineNumber = Math.max(maxLineNumber, oldEnd, newEnd);
  }

  return maxLineNumber;
}

type PreviewRow = { index: number; line: string } | { index: number; omitted: number };

/** 搜索索引使用完整正文，只对挂载的行做截取，始终保留原始行号。 */
export function plainTextPreviewRows(lines: readonly string[], focus?: number): PreviewRow[] {
  const rows = (start: number, end: number) =>
    lines.slice(start, end).map((line, offset) => ({ index: start + offset, line }));
  if (lines.length <= MAX_PLAIN_TEXT_FALLBACK_RENDER_LINES) return rows(0, lines.length);

  const keep = MAX_PLAIN_TEXT_FALLBACK_RENDER_LINES - 1;
  const head = Math.ceil(keep / 2);
  const tail = lines.length - (keep - head);
  if (focus !== undefined && focus >= head && focus < tail) {
    const start = focus - (head - 1);
    const end = start + keep - 1;
    return [{ index: 0, omitted: start }, ...rows(start, end), { index: end, omitted: lines.length - end }];
  }
  return [...rows(0, head), { index: head, omitted: tail - head }, ...rows(tail, lines.length)];
}

function getPatchContentFileName(lines: readonly string[]): string | null {
  for (const line of lines) {
    if (!line.startsWith("--- ") && !line.startsWith("+++ ")) {
      continue;
    }

    // 标准 unified diff 头部允许在路径后追加 tab 分隔的时间戳。
    // 如果不先剥离时间戳，`.gradle` 这类按后缀降级的规则会被 `test.gradle\t...` 绕过。
    const fileName = line.slice(4).trim().split("\t", 1)[0]?.trim() ?? "";
    if (!fileName || fileName === "/dev/null") {
      continue;
    }

    return fileName;
  }

  return null;
}

function shouldForcePlainTextPatchPreview(fileName: string | null): boolean {
  if (!fileName) return false;
  const path = fileName.replace(/^([ab])\//, "").toLocaleLowerCase();
  return (
    PACKAGE_MANAGER_LOCKFILE_NAMES.has(path.split("/").at(-1) ?? "") ||
    PATCH_DIFF_FORCE_PLAIN_TEXT_PATH_SUFFIXES.some((suffix) => path.endsWith(suffix)) ||
    PATCH_DIFF_FORCE_PLAIN_TEXT_FILE_TYPES.has(getFiletypeFromFileName(fileName))
  );
}

function collectPatchMetadataPreviewLines(lines: readonly string[]): string[] {
  return lines.filter((line) => {
    const trimmedLine = line.trim();
    if (!trimmedLine) {
      return false;
    }

    return (
      !line.startsWith("diff --git ") &&
      !line.startsWith("index ") &&
      !line.startsWith("--- ") &&
      !line.startsWith("+++ ")
    );
  });
}

export function getPlainTextPatchFallbackLines(patch: string, patchOnly: boolean): string[] | null {
  const lines = patch.split(/\r?\n/);
  const fileName = getPatchContentFileName(lines);
  const singleSide = lines.includes("--- /dev/null") || lines.includes("+++ /dev/null");
  // 结构化文件新增或删除时，有完整快照即可用全文渲染。只有补丁时仍走轻量预览。
  if (singleSide && !patchOnly && (!fileName || getFiletypeFromFileName(fileName) !== "text")) return null;

  const firstHunk = lines.findIndex(isPatchHunkHeaderLine);
  const metadata = firstHunk < 0 ? collectPatchMetadataPreviewLines(lines) : undefined;
  if (
    !singleSide &&
    !metadata?.length &&
    !isOversizedPatch(patch, lines.length) &&
    getMaxHunkLineNumber(lines) <= MAX_PATCH_DIFF_SAFE_HUNK_LINE_NUMBER &&
    !shouldForcePlainTextPatchPreview(fileName) &&
    countPatchFileDiffs(lines) === 1
  ) {
    try {
      // 正文中的 SQL 注释可能被渲染器误识为第二个文件。直接预检，避免 getSingularPatch 记录源码。
      const parsed = parsePatchFiles(patch, undefined, true);
      if (parsed.length === 1 && parsed[0]?.files.length === 1) return null;
    } catch {
      // 解析失败的补丁仍可显示原始正文。
    }
  }

  // 保留正文里的 --- / +++ 行。重命名、权限等无 hunk 的补丁显示元数据。
  const body = metadata ?? lines.slice(firstHunk + 1).filter((line) => !isPatchHunkHeaderLine(line));
  while (body.at(-1) === "") body.pop();
  return body.length ? body : [""];
}
