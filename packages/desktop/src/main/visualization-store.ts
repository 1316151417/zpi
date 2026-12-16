// Session directory layout adapted from ZCode genUiPaths.ts at 82a618d4 (Apache-2.0).

import { createHash } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMarkdownFrontmatter } from "@zpi-dev/coding-agent";
import { visualizationMaxBytes } from "../shared/visualization.ts";
import { readFileSnapshot } from "./file-changes.ts";
import { readBytes } from "./read-bytes.ts";

export function visualizationSkill() {
  const installed = new URL("./skills/visualize/SKILL.md", import.meta.url);
  const source = new URL("../../../builtin-plugins/assets/skills/visualize/SKILL.md", import.meta.url);
  const path = fileURLToPath(existsSync(installed) ? installed : source);
  const body = readFileSync(path, "utf8");
  const { name, description } = parseMarkdownFrontmatter(body)?.fields ?? {};
  if (typeof name !== "string" || !name.trim() || typeof description !== "string" || !description.trim())
    throw new Error(`Missing skill name or description in ${path}`);
  return { path, baseDir: dirname(path), name, description, body };
}

function fragment(bytes: Buffer) {
  const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const markup = html.replace(/^(?:\s|<!--[\s\S]*?-->)+/u, "");
  if (!markup || /^<(?:!doctype\b|\/?(?:html|head|body)(?=[\s/>]))/iu.test(markup))
    throw new Error("invalid_input: 需要 HTML 片段");
  return html;
}

export class VisualizationStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  directory(workspace: string, sessionId: string): string {
    const key = createHash("sha256")
      .update(JSON.stringify([workspace, sessionId]))
      .digest("hex");
    return join(this.root, key);
  }

  isFile(path: string): boolean {
    const directory = dirname(path);
    return (
      dirname(directory) === this.root &&
      /^[a-f0-9]{64}$/u.test(basename(directory)) &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u.test(basename(path)) &&
      path === join(directory, basename(path))
    );
  }

  async read(directory: string, path: string, snapshot?: { file: string; root: string }): Promise<string> {
    if (!this.isFile(path)) throw new Error("invalid_input: 无效的可视化路径");
    // A fork retains its own file snapshots. Never open another session's directory.
    if (directory !== dirname(path)) {
      if (snapshot)
        return fragment(await readFileSnapshot(snapshot.file, snapshot.root, visualizationMaxBytes));
      throw new Error("not_found: 可视化不属于此会话");
    }
    if (!(await lstat(this.root)).isDirectory() || !(await lstat(directory)).isDirectory())
      throw new Error("storage: 可视化目录不可用");
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > visualizationMaxBytes)
        throw new Error("invalid_input: 无效的可视化文件");
      const contents = await readBytes(file, info.size + 1);
      if (contents.length !== info.size) throw new Error("storage: 可视化文件读取期间发生变化");
      return fragment(contents);
    } finally {
      await file.close();
    }
  }

  async remove(directory: string): Promise<void> {
    try {
      if (!(await lstat(this.root)).isDirectory()) throw new Error("storage: 可视化目录不可用");
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
