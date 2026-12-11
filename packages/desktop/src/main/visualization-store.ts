// Session directory layout adapted from ZCode genUiPaths.ts at 82a618d4 (Apache-2.0).
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolCall } from "@zpi-dev/ai";
import {
  type VisualizationArtifact,
  type VisualizationContent,
  validateVisualizationContent,
  visualizationArtifact,
  visualizationIdPattern,
  visualizationMaxBytes,
  visualizationToolName,
} from "@zpi-dev/builtin-plugins/visualization";
import type { IndexedSessionEntry } from "@zpi-dev/coding-agent";
import type { RunView, VisualizationDraft } from "@zpi-dev/ui";
import { visualizationToolPreview } from "@zpi-dev/ui/projection";

const checkpointInterval = 1000;
const checkpointLimit = 8 * 1024 * 1024;
interface Checkpoint {
  run: RunView;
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
  return {
    path,
    baseDir: dirname(path),
    name: "zpi-visualize",
    description:
      "Create interactive charts, simulations, calculators, diagrams, and interface previews in the conversation.",
    body: readFileSync(path, "utf8"),
  };
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readBounded(path: string, limit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("invalid_input: 无效的可视化文件");
    const contents = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < contents.length) {
      const { bytesRead } = await file.read(contents, offset, contents.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("storage: 可视化文件读取期间发生变化");
    return new TextDecoder("utf-8", { fatal: true }).decode(contents.subarray(0, offset));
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
function collectDrafts(run: RunView, previous: Map<string, VisualizationDraft>, sample: boolean) {
  const drafts = new Map<string, VisualizationDraft>();
  for (const block of run.orderedBlocks) {
    if (
      block.type !== "tool" ||
      block.name !== visualizationToolName ||
      block.visualization ||
      block.status === "completed"
    )
      continue;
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

function serializeDrafts(drafts: Iterable<VisualizationDraft>): string | undefined {
  const items: string[] = [];
  let available = checkpointLimit - 2; // JSON array brackets.
  for (const draft of drafts) {
    const item = JSON.stringify(draft);
    const bytes = Buffer.byteLength(item) + (items.length ? 1 : 0);
    if (bytes > available) continue;
    items.push(item);
    available -= bytes;
  }
  return items.length ? `[${items.join(",")}]` : undefined;
}

function recordedVisualization(
  entries: Iterable<IndexedSessionEntry>,
  id: string,
): VisualizationContent | undefined {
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
    if (message.role !== "toolResult" || message.toolName !== visualizationToolName || message.isError)
      continue;
    const artifact = visualizationArtifact(message.details);
    if (artifact?.id !== id) continue;
    const input = calls.find((call) => call.id === message.toolCallId)?.arguments;
    if (
      typeof input?.title !== "string" ||
      input.title.trim() !== artifact.title ||
      typeof input.widget_code !== "string"
    )
      break;
    return { title: artifact.title, html: input.widget_code };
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

  async publish(
    directory: string,
    content: VisualizationContent,
    signal?: AbortSignal,
  ): Promise<VisualizationArtifact> {
    signal?.throwIfAborted();
    const id = randomUUID();
    await this.ensure(directory);
    signal?.throwIfAborted();
    await atomicWrite(join(directory, `${id}.html`), content.html);
    return { id, title: content.title };
  }

  async read(directory: string, id: string): Promise<string> {
    if (!visualizationIdPattern.test(id)) throw new Error("invalid_input: 可视化标识无效");
    if (!(await lstat(this.root)).isDirectory() || !(await lstat(directory)).isDirectory())
      throw new Error("storage: 可视化目录不可用");
    return readBounded(join(directory, `${id}.html`), visualizationMaxBytes);
  }

  async restore(directory: string, id: string, entries: Iterable<IndexedSessionEntry>): Promise<string> {
    if (!visualizationIdPattern.test(id)) throw new Error("invalid_input: 可视化标识无效");
    const content = recordedVisualization(entries, id);
    if (!content) throw new Error("not_found: 缺少完整的可视化生成记录");
    validateVisualizationContent(content);
    await this.ensure(directory);
    await atomicWrite(join(directory, `${id}.html`), content.html);
    return this.read(directory, id);
  }

  async readDrafts(directory: string, runId: string): Promise<VisualizationDraft[]> {
    const path = this.draftPath(directory, runId);
    const checkpoint = this.checkpoints.get(path);
    if (checkpoint && checkpoint.run.status !== "running") {
      await checkpoint.writing;
      await this.flush(path, checkpoint);
    }
    try {
      if (!(await lstat(this.root)).isDirectory() || !(await lstat(directory)).isDirectory()) return [];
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
    const drafts = collectDrafts(run, checkpoint?.drafts ?? new Map(), false);
    if (!checkpoint) {
      if (!drafts.size) return;
      checkpoint = { run, drafts, revision: 0, flushed: -1 };
      this.checkpoints.set(path, checkpoint);
    }
    checkpoint.drafts = drafts;
    checkpoint.run = run;
    checkpoint.revision++;
    if (run.status !== "running") {
      this.cancelTimer(checkpoint);
      void this.flush(path, checkpoint);
    } else if (!checkpoint.timer && !checkpoint.writing) {
      const pending = checkpoint;
      pending.timer = setTimeout(
        () => {
          pending.timer = undefined;
          void this.flush(path, pending);
        },
        pending.flushed === -1 ? 0 : checkpointInterval,
      );
      pending.timer.unref();
    }
  }

  private cancelTimer(checkpoint: Checkpoint) {
    clearTimeout(checkpoint.timer);
    checkpoint.timer = undefined;
  }

  private async flush(path: string, checkpoint: Checkpoint): Promise<void> {
    if (checkpoint.writing) return checkpoint.writing;
    if (checkpoint.flushed === checkpoint.revision) return;
    const revision = checkpoint.revision;
    const run = checkpoint.run;
    checkpoint.flushed = revision;
    checkpoint.writing = (async () => {
      checkpoint.drafts = collectDrafts(run, checkpoint.drafts, true);
      const payload = serializeDrafts(checkpoint.drafts.values());
      if (payload === undefined) {
        await rm(path, { force: true });
        return;
      }
      await this.ensure(dirname(path));
      await atomicWrite(path, payload);
    })().catch(this.report);
    const writing = checkpoint.writing;
    await writing;
    if (checkpoint.writing !== writing || this.checkpoints.get(path) !== checkpoint) return;
    checkpoint.writing = undefined;
    if (checkpoint.revision !== revision) {
      if (checkpoint.run.status !== "running") await this.flush(path, checkpoint);
      else this.observe(dirname(path), checkpoint.run);
    } else if (run.status !== "running" || !checkpoint.drafts.size) {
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

  async copy(source: string, destination: string, ids: Iterable<string>) {
    for (const id of ids) {
      if (!visualizationIdPattern.test(id)) continue;
      // Read with the same ownership and size checks used for preview.
      let html: string;
      try {
        html = await this.read(source, id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      await this.ensure(destination);
      await atomicWrite(join(destination, `${id}.html`), html);
    }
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
