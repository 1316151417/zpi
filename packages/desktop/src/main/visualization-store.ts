// Session directory layout adapted from ZCode genUiPaths.ts at 82a618d4 (Apache-2.0).

import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants, existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolCall } from "@zpi-dev/ai";
import {
  validateVisualizationContent,
  visualizationArtifact,
  visualizationIdPattern,
  visualizationMaxBytes,
  visualizationToolName,
} from "@zpi-dev/builtin-plugins/visualization";
import type { IndexedSessionEntry } from "@zpi-dev/coding-agent";
import { parseMarkdownFrontmatter } from "@zpi-dev/coding-agent";
import type { RunView, ViewBlock, VisualizationDraft } from "@zpi-dev/ui";
import { completeToolInput, isVisualizationBlock, visualizationToolPreview } from "@zpi-dev/ui/projection";
import { readBytes } from "./read-bytes.ts";

const checkpointInterval = 1000;
const checkpointLimit = 8 * 1024 * 1024;
type Widget = Extract<ViewBlock, { type: "tool" }>;
interface Checkpoint {
  running: boolean;
  blocks?: Widget[];
  drafts: Map<string, VisualizationDraft>;
  revision: number;
  flushed: number;
  timer?: ReturnType<typeof setTimeout>;
  writing?: Promise<void>;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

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

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  let owner: BigIntStats | undefined;
  const ownedFile = async () => {
    const current = await lstat(temporary, { bigint: true });
    return owner?.dev === current.dev && owner.ino === current.ino ? current : undefined;
  };
  try {
    try {
      owner = await file.stat({ bigint: true });
      await file.writeFile(content);
    } finally {
      await file.close();
    }
    const staged = await ownedFile();
    if (staged?.nlink !== 1n || staged.size !== BigInt(Buffer.byteLength(content)))
      throw new Error("storage: 可视化临时文件被替换或写入不完整");
    await rename(temporary, path);
  } catch (error) {
    // The temporary name may have been reused. Never clean it after a successful rename.
    if (await ownedFile().catch(() => undefined)) await rm(temporary, { force: true });
    throw error;
  }
}

async function readBounded(path: string, limit: number): Promise<string> {
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("invalid_input: 无效的可视化文件");
    const contents = await readBytes(file, info.size + 1);
    if (contents.length !== info.size) throw new Error("storage: 可视化文件读取期间发生变化");
    return new TextDecoder("utf-8", { fatal: true }).decode(contents);
  } finally {
    await file.close();
  }
}

function isDraft(value: unknown): value is VisualizationDraft {
  return (
    !!value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    "toolCallId" in value &&
    typeof value.toolCallId === "string" &&
    "title" in value &&
    typeof value.title === "string" &&
    "html" in value &&
    typeof value.html === "string" &&
    Buffer.byteLength(value.html, "utf8") <= visualizationMaxBytes
  );
}

// Sample existing calls at checkpoint time. Capture a new call's first usable frame
// immediately so an oversized next chunk cannot erase it before the timer fires.
function collectDrafts(blocks: Widget[], previous: Map<string, VisualizationDraft>, sample: boolean) {
  const drafts = new Map<string, VisualizationDraft>();
  for (const block of blocks) {
    // Some providers supply the tool call ID only after the first delta.
    const blockKey = `block:${block.id}`;
    const key = block.toolCallId ? `call:${block.toolCallId}` : blockKey;
    const earlier = previous.get(key) ?? previous.get(blockKey);
    const preview = sample || !earlier ? visualizationToolPreview(block) : undefined;
    // A terminal error may carry a shorter prefix than the last saved frame.
    const content =
      block.isError && earlier && preview && earlier.html.startsWith(preview.html)
        ? earlier
        : (preview ?? earlier);
    if (content)
      drafts.set(key, {
        id: block.id,
        toolCallId: block.toolCallId,
        title: content.title,
        html: content.html,
      });
  }
  return drafts;
}

function serializeDrafts(drafts: Map<string, VisualizationDraft>, final: boolean): string | undefined {
  const items: string[] = [];
  let available = checkpointLimit - 2; // JSON array brackets.
  for (const [key, draft] of drafts) {
    const item = JSON.stringify(draft);
    const bytes = Buffer.byteLength(item) + (items.length ? 1 : 0);
    if (bytes > available) {
      if (final) drafts.delete(key);
      continue;
    }
    items.push(item);
    available -= bytes;
  }
  return items.length ? `[${items.join(",")}]` : undefined;
}

function validatedContent(title: string, input: Record<string, unknown> | undefined) {
  if (typeof input?.title !== "string" || input.title.trim() !== title) return;
  if (input.widget_code === undefined) return { title, html: undefined };
  if (typeof input.widget_code !== "string") return;
  const content = { title, html: input.widget_code };
  validateVisualizationContent(content);
  return content;
}

// A live tool may finish before its result is appended to history. Use only
// the host's successful, complete call, never a partial preview or a draft.
export function publishedVisualization(run: RunView, id: string) {
  for (const block of run.orderedBlocks) {
    if (
      isVisualizationBlock(block) &&
      block.status === "completed" &&
      !block.isError &&
      block.visualization?.id === id
    )
      return validatedContent(block.visualization.title, completeToolInput(block))?.html;
  }
}

function recordedVisualization(entries: Iterable<IndexedSessionEntry>, id: string) {
  let calls: ToolCall[] = [];
  for (const { entry } of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      calls = message.content.filter(
        (part): part is ToolCall => part.type === "toolCall" && part.name === visualizationToolName,
      );
      continue;
    }
    if (message.role !== "toolResult") continue;
    const artifact = visualizationArtifact(message.details, message);
    if (artifact?.id !== id) continue;
    const input = calls.find((call) => call.id === message.toolCallId)?.arguments;
    return validatedContent(artifact.title, input);
  }
}

export class VisualizationStore {
  private readonly checkpoints = new Map<string, Checkpoint>();
  private readonly root: string;
  private readonly report: (error: unknown) => void;

  constructor(root: string, report: (error: unknown) => void) {
    this.root = root;
    this.report = report;
  }

  directory(workspace: string, sessionId: string): string {
    return join(this.root, digest([workspace, sessionId]));
  }

  private async ensure(directory: string): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.root)).isDirectory()) throw new Error("storage: 可视化目录不可用");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error("storage: 可视化目录不可用");
  }

  private async checkDirectory(directory: string): Promise<void> {
    if (!(await lstat(this.root)).isDirectory() || !(await lstat(directory)).isDirectory())
      throw new Error("storage: 可视化目录不可用");
  }

  async readLegacy(directory: string, id: string): Promise<string> {
    if (!visualizationIdPattern.test(id)) throw new Error("invalid_input: 可视化标识无效");
    await this.checkDirectory(directory);
    return readBounded(join(directory, `${id}.html`), visualizationMaxBytes);
  }

  async restore(directory: string, id: string, entries: Iterable<IndexedSessionEntry>): Promise<string> {
    if (!visualizationIdPattern.test(id)) throw new Error("invalid_input: 可视化标识无效");
    const content = recordedVisualization(entries, id);
    if (!content) throw new Error("not_found: 缺少完整的可视化生成记录");
    if (content.html !== undefined) return content.html;
    // Older sessions may only have the fragment in the original sidecar.
    const html = await this.readLegacy(directory, id);
    validateVisualizationContent({ title: content.title, html });
    return html;
  }

  async readDrafts(directory: string, runId: string): Promise<VisualizationDraft[]> {
    const path = this.draftPath(directory, runId);
    const checkpoint = this.checkpoints.get(path);
    if (checkpoint && !checkpoint.running) {
      await checkpoint.writing;
      await this.flush(path, checkpoint);
      // A persistent write failure leaves an older file on disk, even after a withdrawal.
      if (!checkpoint.running && checkpoint.flushed !== checkpoint.revision) {
        if (this.checkpoints.get(path) !== checkpoint) return [];
        return Array.from(checkpoint.drafts.values(), (draft) => ({ ...draft }));
      }
    }
    try {
      await this.checkDirectory(directory);
      const value: unknown = JSON.parse(await readBounded(path, checkpointLimit));
      return Array.isArray(value) ? value.filter(isDraft) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.report(error);
      return [];
    }
  }

  private draftPath(directory: string, runId: string) {
    return join(directory, `${digest(runId)}.draft.json`);
  }

  observe(directory: string, run: RunView): void {
    const path = this.draftPath(directory, run.runId);
    let checkpoint = this.checkpoints.get(path);
    const running = run.status === "running";
    const blocks = run.orderedBlocks.filter(
      (block): block is Widget =>
        isVisualizationBlock(block) && !block.visualization && block.status !== "completed",
    );
    const previous = checkpoint?.blocks;
    if (
      previous &&
      checkpoint?.running === running &&
      blocks.length === previous.length &&
      blocks.every((block, i) => previous[i] === block)
    )
      return;
    const drafts = collectDrafts(blocks, checkpoint?.drafts ?? new Map(), false);
    if (!checkpoint) {
      if (!drafts.size) return;
      checkpoint = { running, blocks, drafts, revision: 0, flushed: -1 };
      this.checkpoints.set(path, checkpoint);
    }
    checkpoint.drafts = drafts;
    checkpoint.blocks = blocks;
    checkpoint.running = running;
    checkpoint.revision++;
    this.schedule(path, checkpoint);
  }

  private schedule(path: string, checkpoint: Checkpoint) {
    if (!checkpoint.running) {
      this.cancelTimer(checkpoint);
      void this.flush(path, checkpoint);
    } else if (!checkpoint.timer && !checkpoint.writing) {
      checkpoint.timer = setTimeout(
        () => {
          checkpoint.timer = undefined;
          void this.flush(path, checkpoint);
        },
        checkpoint.revision === 1 ? 0 : checkpointInterval,
      );
      checkpoint.timer.unref();
    }
  }

  private cancelTimer(checkpoint: Checkpoint) {
    clearTimeout(checkpoint.timer);
    checkpoint.timer = undefined;
  }

  private async flush(path: string, checkpoint: Checkpoint): Promise<void> {
    if (this.checkpoints.get(path) !== checkpoint) return;
    if (checkpoint.writing) return checkpoint.writing;
    if (checkpoint.flushed === checkpoint.revision) return;
    const revision = checkpoint.revision;
    checkpoint.writing = (async () => {
      if (checkpoint.blocks) {
        checkpoint.drafts = collectDrafts(checkpoint.blocks, checkpoint.drafts, true);
        // Retain only the budgeted final drafts for retries, not the entire tool calls.
        if (!checkpoint.running) checkpoint.blocks = undefined;
      }
      const payload = serializeDrafts(checkpoint.drafts, !checkpoint.running);
      if (payload === undefined) {
        try {
          await this.checkDirectory(dirname(path));
          await rm(path, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      } else {
        await this.ensure(dirname(path));
        await atomicWrite(path, payload);
      }
      // A failed write or withdrawal stays pending for the next read, update or close.
      checkpoint.flushed = revision;
    })().catch(this.report);
    const writing = checkpoint.writing;
    await writing;
    if (checkpoint.writing !== writing || this.checkpoints.get(path) !== checkpoint) return;
    checkpoint.writing = undefined;
    if (checkpoint.revision !== revision) {
      if (!checkpoint.running) await this.flush(path, checkpoint);
      else this.schedule(path, checkpoint);
    } else if (checkpoint.flushed === revision && (!checkpoint.running || !checkpoint.drafts.size)) {
      this.checkpoints.delete(path);
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.checkpoints].map(async ([path, checkpoint]) => {
        this.cancelTimer(checkpoint);
        await checkpoint.writing;
        this.cancelTimer(checkpoint);
        await this.flush(path, checkpoint);
      }),
    );
  }

  async remove(directory: string): Promise<void> {
    for (const [path, checkpoint] of this.checkpoints) {
      if (dirname(path) !== directory) continue;
      this.cancelTimer(checkpoint);
      this.checkpoints.delete(path);
      await checkpoint.writing;
      this.cancelTimer(checkpoint);
    }
    try {
      if (!(await lstat(this.root)).isDirectory()) throw new Error("storage: 可视化目录不可用");
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
