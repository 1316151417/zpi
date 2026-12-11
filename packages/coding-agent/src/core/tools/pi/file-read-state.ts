import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Message } from "@zpi-dev/ai";
import { readFileBounded } from "../../read-file-bounded.ts";

function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function rangeKey(offset?: number, limit?: number): string {
  return `${offset ?? 1}:${limit ?? ""}`;
}

/** File contents known to the model in one live context; no transcript or disk cache. */
export class FileReadState {
  private files = new Map<string, { hash: string; ranges: Set<string> }>();

  private recent = new Set<string>();

  private touch(path: string) {
    this.recent.delete(path);
    this.recent.add(path);
  }

  async compactFiles(cwd: string, kept: readonly Message[], signal?: AbortSignal) {
    const unchanged = new Set(
      kept.flatMap((m) =>
        m.role === "toolResult" &&
        m.content.some((p) => p.type === "text" && p.text.startsWith("File unchanged"))
          ? [m.toolCallId]
          : [],
      ),
    );
    const excluded = new Set(
      kept.flatMap((m) =>
        m.role === "assistant"
          ? m.content.flatMap((p) =>
              p.type === "toolCall" &&
              !unchanged.has(p.id) &&
              p.name === "read" &&
              typeof p.arguments.path === "string"
                ? [resolve(cwd, p.arguments.path)]
                : [],
            )
          : [],
      ),
    );
    const paths = [...this.recent]
      .reverse()
      .filter(
        (path) =>
          !excluded.has(path) &&
          !/(?:^|\/)(?:\.git\/|\.codex\/memories\/|docs\/superpowers\/plans\/|(?:AGENTS|CLAUDE|MEMORY)\.md$)/.test(
            path.replaceAll("\\", "/"),
          ),
      )
      .slice(0, 5);
    const reminders: string[] = [];
    const restored = new Map<string, string>();
    for (const path of paths) {
      signal?.throwIfAborted();
      try {
        const stat = await lstat(path);
        if (!stat.isFile()) continue;
        const reference = `Previously read file: ${JSON.stringify(path)}. Use read for its current contents.`;
        if (stat.size > 60000) {
          reminders.push(reference);
          continue;
        }
        const bytes = await readFileBounded(path, 60000);
        if (bytes.includes(0)) continue;
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (Math.ceil(text.length / 3) > 5000) {
          reminders.push(reference);
          continue;
        }
        reminders.push(`Previously read file ${JSON.stringify(path)} (current contents):\n${text}`);
        restored.set(path, contentHash(text));
      } catch {
        signal?.throwIfAborted();
      }
    }
    return {
      reminders,
      commit: () => {
        this.clear();
        for (const [path, hash] of [...restored].reverse()) this.recordReadHash(path, hash);
      },
    };
  }

  clear(): void {
    this.files.clear();
    this.recent.clear();
  }

  isUnchanged(path: string, content: string, offset?: number, limit?: number): boolean {
    const entry = this.files.get(path);
    if (!entry?.ranges.has(rangeKey(offset, limit))) return false;
    return entry.hash === contentHash(content);
  }

  /** Reuse an incremental decoded-text hash without retaining the full file. */
  isHashUnchanged(path: string, hash: string, offset?: number, limit?: number): boolean {
    const entry = this.files.get(path);
    if (!entry?.ranges.has(rangeKey(offset, limit))) return false;
    return entry.hash === hash;
  }

  recordRead(path: string, content: string, offset?: number, limit?: number, truncated = false): void {
    this.recordReadHash(path, contentHash(content), offset, limit, truncated);
  }

  recordReadHash(path: string, hash: string, offset?: number, limit?: number, truncated = false): void {
    this.touch(path);
    let entry = this.files.get(path);
    if (entry?.hash !== hash) {
      entry = { hash, ranges: new Set() };
      this.files.set(path, entry);
    }
    // A truncated tool result must remain readable, including its continuation notice.
    if (!truncated) entry.ranges.add(rangeKey(offset, limit));
  }

  recordWrite(path: string, content: string): void {
    this.touch(path);
    this.files.set(path, { hash: contentHash(content), ranges: new Set([rangeKey()]) });
  }

  recordEdit(path: string, before: string, after: string): void {
    // Editing a range does not make the rest of the file known. Line shifts also invalidate old ranges.
    this.touch(path);
    const knewFullFile = this.isUnchanged(path, before);
    this.files.delete(path);
    if (knewFullFile) this.recordWrite(path, after);
  }
}
