import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { readFileBounded } from "@zpi-dev/coding-agent";
import type { DiffItem } from "../shared/bridge.ts";
import type { ReviewDiffData, ReviewSnapshot, ReviewSource } from "../shared/review.ts";
import { isPathInside } from "./path-bounds.ts";
import { workspaceGitChanges, workspaceGitWatchPaths } from "./workspace-directory.ts";
import { runGit } from "./workspace-files.ts";

const previewBytes = 1024 * 1024;

async function comparison(cwd: string, source: ReviewSource): Promise<string[]> {
  if (source === "staged") return ["--cached"];
  if (source !== "branch") return [];
  try {
    // 与 ZCode 相同：比较上游分支的 merge-base 与 HEAD，不混入工作区改动。
    const upstream = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"])).replace(/\n$/, "");
    return [`${upstream}...HEAD`];
  } catch {
    return [];
  }
}

function parseStats(output: string, root: string): DiffItem[] {
  const records = output.split("\0");
  const entries: DiffItem[] = [];
  const statuses = new Map<string, DiffItem["status"]>();
  for (let i = 0; i < records.length; i++) {
    if (records[i].startsWith(":")) {
      const flag = records[i].split(" ").at(-1)?.[0];
      let path = records[++i];
      if (flag === "R" || flag === "C") path = records[++i];
      statuses.set(
        resolve(root, path),
        flag === "A"
          ? "created"
          : flag === "D"
            ? "deleted"
            : flag === "R" || flag === "C"
              ? "renamed"
              : "modified",
      );
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[i]);
    if (!match) continue;
    let path = match[3];
    let oldPath: string | undefined;
    if (!path) {
      oldPath = resolve(root, records[++i]);
      path = records[++i];
    }
    const binary = match[1] === "-";
    const added = Number(match[1]) || 0;
    const removed = Number(match[2]) || 0;
    entries.push({
      id: `file:${resolve(root, path)}`,
      path: resolve(root, path),
      oldPath,
      status: statuses.get(resolve(root, path)) ?? "modified",
      area: "",
      added,
      removed,
      patchAvailable: !binary,
      ...(binary ? { reason: "无法预览二进制 Diff" } : {}),
    });
  }
  return [...new Map(entries.map((entry) => [entry.path, entry])).values()];
}

export async function gitReview(
  cwd: string,
  source: ReviewSource,
  onlyPath?: string,
): Promise<ReviewSnapshot> {
  return (await loadReview(cwd, source, onlyPath)).snapshot;
}

async function loadReview(cwd: string, source: ReviewSource, onlyPath?: string) {
  let untracked: { text: string; added: number } | undefined;
  if (onlyPath && !isPathInside(resolve(cwd), resolve(onlyPath)))
    throw new Error("invalid_input: 文件不在当前工作区内");
  const { status, root } = await workspaceGitChanges(cwd);
  if (!status.summary.isRepository)
    return {
      snapshot: {
        entries: [],
        isRepository: false,
        ...(!status.summary.isGitAvailable ? { isGitAvailable: false } : {}),
      },
      root: cwd,
      refs: [],
    };
  const watchPaths = onlyPath ? undefined : await workspaceGitWatchPaths(cwd);
  const refs = await comparison(cwd, source);
  if (source === "branch" && !refs.length)
    return { snapshot: { entries: [], isRepository: true, watchPaths }, root, refs };
  let entries = parseStats(
    await runGit(cwd, [
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--raw",
      "--numstat",
      "-z",
      "--find-renames",
      ...refs,
      "--",
      ".",
    ]),
    root,
  );
  const changes = source === "staged" ? status.stagedChanges : status.unstagedChanges;
  const changesByPath = new Map(changes.map((change) => [change.path, change]));
  if (source === "staged") entries = entries.filter((entry) => !changesByPath.get(entry.path)?.isConflicted);
  for (const entry of entries) {
    const change = changesByPath.get(entry.path);
    if (source !== "branch" && change) {
      entry.area = change.isConflicted ? "conflicted" : source;
      if (change.isConflicted) {
        entry.added = 0;
        entry.removed = 0;
      }
    }
  }
  if (source === "unstaged") {
    for (const change of changes.filter(
      (change) => change.isUntracked && (!onlyPath || change.path === onlyPath),
    )) {
      // ZCode excludes untracked entries with no reviewable text (empty, binary, too large or unreadable).
      const text = await workingContent(change.path);
      if (!text) continue;
      let added = text.endsWith("\n") ? 0 : 1;
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) added++;
      // Keep just the selected file so its counts, patch and full text come from one read.
      if (onlyPath) untracked = { text, added };
      entries.push({
        id: `file:${change.path}`,
        path: change.path,
        status: "created",
        area: "untracked",
        added,
        removed: 0,
        patchAvailable: true,
      });
    }
  }
  const snapshot: ReviewSnapshot = {
    entries: entries
      .filter((entry) => !onlyPath || entry.path === onlyPath)
      .sort((a, b) => {
        const rank = (entry: DiffItem) =>
          entry.area === "conflicted" ? 2 : entry.area === "untracked" ? 1 : 0;
        return rank(a) - rank(b) || a.path.localeCompare(b.path);
      }),
    isRepository: true,
    watchPaths,
  };
  return { snapshot, root, refs, untracked };
}

function untrackedPatch(root: string, path: string, content: string, added: number): string | null {
  const file = relative(root, path).replaceAll(sep, "/");
  const header = `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${added} @@\n`;
  const suffix = content.endsWith("\n") ? "" : "\n\\ No newline at end of file\n";
  const bytes = Buffer.from(content.replaceAll("\r\n", "\n"));
  if (Buffer.byteLength(header) + bytes.length + added + suffix.length > previewBytes) return null;
  // Prefix each line directly. Even a sub-MiB file can have hundreds of thousands of lines.
  const body = Buffer.allocUnsafe(bytes.length + added);
  let offset = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (!i || bytes[i - 1] === 10) body[offset++] = 43; // '+'
    body[offset++] = bytes[i];
  }
  return header + body.toString("utf8", 0, offset) + suffix;
}

async function reviewPatch(root: string, refs: string[], entry: DiffItem): Promise<string> {
  const file = relative(root, entry.path);
  return runGit(root, [
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--find-renames",
    ...refs,
    "--",
    file,
    ...(entry.oldPath ? [relative(root, entry.oldPath)] : []),
  ]);
}

async function gitBlob(cwd: string, ref: string, path: string): Promise<string | null> {
  try {
    const text = await runGit(cwd, ["show", `${ref}:${path}`]);
    return Buffer.byteLength(text) <= previewBytes && !text.includes("\0") ? text : null;
  } catch {
    return null;
  }
}
async function workingContent(path: string): Promise<string | null> {
  try {
    // A tracked directory may now be a symlink. Git stores the link itself as a blob.
    const parent = dirname(path);
    if ((await realpath(parent)) !== parent) return null;
    const info = await lstat(path);
    if (info.isSymbolicLink()) return await readlink(path);
    if (!info.isFile() || info.size > previewBytes) return null;
    const text = (await readFileBounded(path, previewBytes, { noFollow: true })).toString("utf8");
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}
export async function gitReviewDiff(
  cwd: string,
  source: ReviewSource,
  path: string,
): Promise<ReviewDiffData> {
  const { snapshot, root, refs, untracked } = await loadReview(cwd, source, path);
  const entry = snapshot.entries.find((entry) => entry.path === path);
  const empty: ReviewDiffData = {
    path,
    availability: "unavailable",
    patch: null,
    beforeContent: null,
    afterContent: null,
    summary: entry?.reason ?? null,
  };
  if (!entry) return empty;
  if (entry.reason)
    return {
      ...empty,
      availability:
        entry.reason === "Diff 已裁剪"
          ? "truncated"
          : entry.reason.includes("二进制")
            ? "binary"
            : "unavailable",
    };
  if (untracked) {
    const patch = untrackedPatch(root, path, untracked.text, untracked.added);
    return patch === null
      ? { ...empty, availability: "truncated" }
      : { ...empty, availability: "patch", patch, beforeContent: "", afterContent: untracked.text };
  }
  let patch: string;
  try {
    patch = await reviewPatch(root, refs, entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      return { ...empty, availability: "truncated" };
    return { ...empty, summary: "无法读取此文件的 Git diff" };
  }
  if (!patch) return empty;
  if (Buffer.byteLength(patch) > previewBytes) return { ...empty, availability: "truncated" };
  const file = relative(root, path).replaceAll(sep, "/");
  const beforeFile = relative(root, entry.oldPath ?? path).replaceAll(sep, "/");
  let before: string | null;
  let after: string | null;
  if (source === "branch") {
    const base = (await runGit(cwd, ["merge-base", "@{upstream}", "HEAD"])).trim();
    [before, after] = await Promise.all([gitBlob(root, base, beforeFile), gitBlob(root, "HEAD", file)]);
  } else if (source === "staged") {
    [before, after] = await Promise.all([gitBlob(root, "HEAD", beforeFile), gitBlob(root, "", file)]);
  } else {
    [before, after] = await Promise.all([
      gitBlob(root, "", beforeFile),
      entry.status === "deleted" ? null : workingContent(path),
    ]);
  }
  // ZCode 只有两侧全文都可用时才启用 MultiFileDiff；缺一侧保留正确 patch，不补造空文件。
  const complete = before !== null && after !== null;
  return {
    ...empty,
    availability: "patch",
    patch,
    beforeContent: complete ? before : null,
    afterContent: complete ? after : null,
  };
}
