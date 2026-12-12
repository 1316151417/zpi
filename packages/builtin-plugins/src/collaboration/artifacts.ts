// Local agent output and resultBudget behavior follow ZCode (Apache-2.0).
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isJsonObject, type JsonValue } from "@zpi-dev/ai";
import { openTaskOutput, outputIdentity } from "../background/output.ts";
import type { SubagentTask } from "../types.ts";
import {
  completedAgentOutput,
  formatCompactFileSize,
  formatGenericPersistedOutputContent,
  formatPersistedOutputEnvelope,
  providerTaskStatus,
} from "./protocol.ts";

async function openArtifact(path: string) {
  const artifact = await openTaskOutput(path);
  if (artifact.stat.nlink === 1n) return artifact;
  await artifact.file.close();
  throw new Error("子智能体输出文件存在其他硬链接");
}

function allowMissing(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") return undefined;
  throw error;
}
const version = (path: string) => lstat(path, { bigint: true }).catch(allowMissing);

function unchanged(before: BigIntStats | undefined, after: BigIntStats | undefined) {
  if (!before || !after) return before === after;
  return (
    after.isFile() &&
    after.nlink === 1n &&
    outputIdentity(before) === outputIdentity(after) &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function writeArtifact(path: string, text: string, previous: BigIntStats | undefined) {
  if (previous && (!previous.isFile() || previous.nlink !== 1n))
    throw new Error("子智能体输出路径被其他文件占用");
  // Stage beside the destination so a late link replacement cannot redirect a truncating write.
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  const staged = await open(temporary, "wx", 0o600);
  try {
    await staged.writeFile(text);
    const [written, source, target] = await Promise.all([
      staged.stat({ bigint: true }),
      version(temporary),
      version(path),
    ]);
    if (!unchanged(written, source) || !unchanged(previous, target))
      throw new Error("写入期间子智能体输出文件已变化");
    await rename(temporary, path);
  } catch (error) {
    const current = await version(temporary);
    if (current && outputIdentity(current) === outputIdentity(await staged.stat({ bigint: true })))
      await rm(temporary, { force: true });
    throw error;
  } finally {
    await staged.close();
  }
}

export const textResult = (text: string, output?: unknown, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: output === undefined ? undefined : (JSON.parse(JSON.stringify(output)) as JsonValue),
  ...(isError ? { isError: true } : {}),
});

export class SubagentArtifacts {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }
  paths(parentId: string, agentId: string, runId?: string) {
    const dir = join(this.root, parentId, agentId);
    const outputDir = runId ? join(dir, "runs", runId) : dir;
    return {
      outputFile: join(outputDir, "output.txt"),
      taskOutputFile: join(outputDir, "task.output"),
      metadataFile: join(dir, "metadata.json"),
    };
  }
  async metadata(task: SubagentTask, profile?: unknown) {
    if (!task.metadataFile) return;
    await mkdir(dirname(task.metadataFile), { recursive: true });
    const previous = await openArtifact(task.metadataFile).catch(allowMissing);
    let profileSnapshot = profile;
    if (previous) {
      try {
        const data: unknown = JSON.parse(await previous.file.readFile("utf8"));
        if (!isJsonObject(data)) throw new Error("子智能体元数据无效");
        profileSnapshot ??= data.profileSnapshot;
      } finally {
        await previous.file.close();
      }
    }
    await writeArtifact(
      task.metadataFile,
      `${JSON.stringify(
        {
          agentId: task.agentId,
          childSessionId: task.childSessionId,
          createdAt: new Date(task.startedAt).toISOString(),
          cwd: task.cwd,
          description: task.description,
          metadataFile: task.metadataFile,
          outputFile: task.outputFile,
          parentSessionId: task.parentSessionId,
          parentToolUseId: task.parentToolCallId,
          profileId: task.agentType,
          profileSnapshot,
          prompt: task.prompt ?? "",
          status:
            task.status === "aborted" || task.status === "interrupted" ? "stopped" : providerTaskStatus(task),
          taskOutputFile: task.taskOutputFile,
          updatedAt: new Date().toISOString(),
          workspaceRoot: task.cwd,
          ...(task.error ? { error: task.error } : {}),
          ...(task.endedAt === undefined
            ? {}
            : {
                completedAt: new Date(task.endedAt).toISOString(),
                ...(task.status === "completed"
                  ? {
                      totalDurationMs: Math.max(0, task.endedAt - task.startedAt),
                      totalToolUseCount: task.totalToolUseCount,
                    }
                  : {}),
              }),
          ...(task.status === "completed" && task.tokensReported ? { totalTokens: task.totalTokens } : {}),
          ...(task.status === "completed" && task.usage ? { usage: task.usage } : {}),
        },
        null,
        2,
      )}\n`,
      previous?.stat,
    );
  }
  async finish(task: SubagentTask) {
    const content =
      task.status === "completed"
        ? completedAgentOutput(task)
            .content.map((part) => part.text)
            .join("\n\n")
        : task.status === "aborted"
          ? "Background agent task stopped.\n"
          : (task.error ?? "");
    for (const path of [task.outputFile, task.taskOutputFile]) {
      if (!path) continue;
      await mkdir(dirname(path), { recursive: true });
      await writeArtifact(path, content, await version(path));
    }
    await this.metadata(task);
  }
  async read(outputFile: string | undefined, signal?: AbortSignal): Promise<string> {
    if (!outputFile) return "";
    signal?.throwIfAborted();
    try {
      const { file: handle, size } = await openArtifact(outputFile);
      try {
        const buffer = Buffer.allocUnsafe(Math.min(size, 8 * 1024 * 1024));
        const start = size - buffer.length;
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, start + bytesRead);
          if (!result.bytesRead) break;
          bytesRead += result.bytesRead;
        }
        signal?.throwIfAborted();
        const content = buffer.subarray(0, bytesRead).toString("utf8");
        return size > bytesRead
          ? `[${Math.round((size - bytesRead) / 1024)}KB of earlier output omitted]\n${content}`
          : content;
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      return "";
    }
  }
  async result(parentId: string, _callId: string, name: string, text: string, output?: unknown) {
    const limit =
      name === "Agent" ? 120000 : name === "TaskOutput" ? 400000 : name === "TaskStop" ? 100000 : 4096;
    const originalBytes = Buffer.byteLength(text, "utf8");
    const characterBudget = name === "TaskOutput" && text.length > 100000;
    if (originalBytes <= limit && !characterBudget) return textResult(text, output);
    const artifact = name === "Agent" || name === "TaskOutput";
    if (artifact) {
      // Providers may reuse a call ID in later turns. Keep each historical
      // envelope bound to its own bytes, independent of the supplied ID.
      const path = join(this.root, parentId, "tool-results", `${name}-${randomUUID()}.txt`);
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text, { mode: 0o600, flag: "wx" });
        return textResult(
          name === "TaskOutput"
            ? formatPersistedOutputEnvelope({
                content: text,
                formatBytes: formatCompactFileSize,
                originalBytes: text.length,
                persistedPath: path,
                previewChars: 2000,
              })
            : formatGenericPersistedOutputContent({ content: text, originalBytes, persistedPath: path }),
          output,
        );
      } catch {
        if (characterBudget) return textResult(text, output);
      }
    }
    const suffix = `\n\n[Tool output truncated by resultBudget: originalBytes=${originalBytes}, maxModelBytes=${limit}, strategy=${artifact ? "artifact" : "truncate"}]`;
    const bytes = Buffer.from(text);
    let prefix = bytes.subarray(0, Math.max(0, limit - Buffer.byteLength(suffix))).toString("utf8");
    if (prefix.endsWith("\uFFFD")) prefix = prefix.slice(0, -1);
    return textResult(`${prefix}${suffix}`, output);
  }
}
