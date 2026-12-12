// Adapted from Pi c20cb09772bf4e2590a316cb54514cef76df4293.
// Copyright (c) 2025 Mario Zechner. MIT license: licenses/third-party-notices.txt.

import { mkdir as fsMkdir, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "typebox";
import type { ToolContext, ToolDefinition } from "../../types.ts";
import { type MutationTarget, withFileMutationQueue } from "./file-mutation-queue.ts";
import type { FileReadState } from "./file-read-state.ts";
import { resolveToCwd } from "./path-utils.ts";
import { throwIfAborted, writeRegularFile } from "./utils/write-file.ts";

const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
  content: Type.String({ description: "Content to write to the file" }),
});

export const writeToolSystemPromptContribution = {
  snippet: "Create or overwrite files",
  guidelines: ["Use write only for new files or complete rewrites."],
} as const;

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
  /** Write content to a file */
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  /** Create directory recursively */
  mkdir: (dir: string) => Promise<void>;
}

export interface WriteToolOptions {
  /** Shared knowledge of file contents in the current model context. */
  fileReadState?: FileReadState;
  /** Custom operations for file writing. Default: local filesystem */
  operations?: WriteOperations;
}

export function createWriteToolDefinition(cwd: string, options?: WriteToolOptions) {
  return buildWriteToolDefinition(cwd, options);
}

export function buildWriteToolDefinition(
  cwd: string,
  options?: WriteToolOptions,
  observeWrite?: (target: MutationTarget, content: string) => Promise<void>,
) {
  const ops = options?.operations;
  return {
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: writeToolSystemPromptContribution.snippet,
    promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
    parameters: writeSchema,
    async execute(
      _toolCallId,
      { path, content }: { path: string; content: string },
      signal?: AbortSignal,
      _onUpdate?,
      ctx?: Partial<ToolContext>,
    ) {
      const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);
      const dir = dirname(absolutePath);
      return withFileMutationQueue(absolutePath, async (target) => {
        throwIfAborted(signal);
        // Create parent directories if needed.
        if (ops) await ops.mkdir(dir);
        else {
          await target.check();
          throwIfAborted(signal);
          await fsMkdir(dir, { recursive: true });
        }
        throwIfAborted(signal);

        // Write the file contents.
        if (observeWrite) await observeWrite(target, content);
        else if (ops) await ops.writeFile(absolutePath, content);
        else {
          // Standalone definitions do not read a preimage. Capture the version
          // here, before rechecking the alias, without reading the file body.
          const expected = await lstat(target.path, { bigint: true }).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          await writeRegularFile(target, content, expected, signal);
        }
        options?.fileReadState?.recordWrite(absolutePath, content);

        return {
          content: [{ type: "text", text: `Successfully wrote to ${path}` }],
          details: undefined,
        };
      });
    },
  } satisfies ToolDefinition<typeof writeSchema, undefined>;
}
