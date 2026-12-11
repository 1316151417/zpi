// Adapted from ZCode a4b44451, Apache-2.0. See the distributed NOTICE.

import {
  type AssistantMessage,
  calculateContextTokens,
  isModelContextExceededError,
  isModelMediaTooLargeError,
  type Message,
  type Model,
  normalizeContext,
  projectCompactMediaForRetry,
  projectContextForModelMediaPolicy,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from "@zpi-dev/ai";
import {
  buildCompactPrompt,
  formatCompactSummary,
  hasCompactSummaryBlock,
  selectCompactSummaryText,
} from "./compact-prompt.ts";
import { groupByAssistantStartedRounds } from "./compact-rounds.ts";
import { getMessageProvenance } from "./transcript-store.ts";
import { projectUserGuides } from "./user-guidance.ts";

export type CompactTrigger = "manual" | "auto" | "reactive";
export interface CompactDetails {
  readFiles: string[];
  modifiedFiles: string[];
  protocol?: "zcode";
  keptMessageCount?: number;
  summarizedMessageCount?: number;
  postCompactTokenCount?: number;
  truePostCompactTokenCount?: number;
  willRetriggerNextTurn?: boolean;
  trigger?: CompactTrigger;
  threshold?: number;
  reminders?: string[];
  failedAttemptEntryId?: string;
  prefixUsers?: Extract<Message, { role: "user" }>[];
}

export function localCompactTokens(messages: readonly Message[]): number {
  let tokens = 0;
  for (const m of messages) {
    let chars = 0;
    if (typeof m.content === "string") chars += m.content.length;
    else {
      let blocks = 0;
      for (const part of m.content) {
        if (part.type === "toolCall") {
          chars += part.name.length + JSON.stringify(part.arguments ?? {}).length;
          continue;
        }
        const text =
          part.type === "text"
            ? part.text
            : part.type === "thinking"
              ? part.thinking
              : `[Attached ${part.mimeType}]`;
        if (text) {
          chars += text.length + (blocks++ > 0 ? 2 : 0);
        }
      }
    }
    if (m.role === "system" && m.sections)
      for (const section of Object.values(m.sections)) chars += section?.length ?? 0;
    tokens += Math.ceil(chars / 3);
  }
  return tokens;
}

export function compactUsage(messages: Message[], isStale: (m: Message) => boolean) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") continue;
    if (isStale(m)) break;
    const tokens = calculateContextTokens(m.usage);
    if (tokens > 0) return { tokens: tokens + localCompactTokens(messages.slice(i + 1)), anchored: true };
  }
  return { tokens: localCompactTokens(messages), anchored: false };
}

function isCompactPrefix(message: Message) {
  if (message.role === "system") return true;
  if (message.role !== "user" || message.synthetic || message.inputId) return false;
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.find((p) => p.type === "text")?.text;
  return text?.trimStart().startsWith("<system-reminder>") ?? false;
}

export function compactGroups(messages: Message[], trigger: CompactTrigger) {
  const prefix: Message[] = [];
  let start = 0;
  while (start < messages.length && isCompactPrefix(messages[start])) prefix.push(messages[start++]);
  const body = messages.slice(start);
  // The failed provider attempt is a ZPI journal record, outside the conversation sent by ZCode.
  if (trigger === "reactive" && body.at(-1)?.role === "assistant") {
    const last = body.at(-1);
    if (last?.role === "assistant" && last.stopReason === "error") body.pop();
  }
  const groups = groupByAssistantStartedRounds(body, (m) => m.role);
  const preserve = trigger !== "manual" && groups.length > 1 ? 1 : 0;
  const summarize = groups.slice(0, groups.length - preserve);
  const eligible = summarize.flat().filter((message) => !isCompactPrefix(message));
  if (
    groupByAssistantStartedRounds(eligible, (m) => m.role).length < 2 ||
    !eligible.some((m) => m.role === "assistant")
  )
    return;
  const failedAttemptEntryId =
    body.length < messages.length - start
      ? getMessageProvenance(messages[messages.length - 1])?.entryId
      : undefined;
  return { prefix, summarize, keep: groups.slice(summarize.length), failedAttemptEntryId };
}

function tokenGap(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const match = /([\d,]+)\s*tokens?\s*>\s*([\d,]+)/i.exec(text);
  return (match && Number(match[1].replaceAll(",", "")) - Number(match[2].replaceAll(",", ""))) || 0;
}

function groupsForGap(groups: Message[][], gap: number) {
  let total = 0;
  let count = 0;
  for (const group of groups) {
    total += localCompactTokens(group);
    count++;
    if (total >= gap) break;
  }
  return count;
}

export async function summarizeActive(input: {
  selection: NonNullable<ReturnType<typeof compactGroups>>;
  model: Model;
  trigger: CompactTrigger;
  instructions: string;
  request: (context: TranscriptContext, options: SimpleStreamOptions) => Promise<AssistantMessage>;
  options: SimpleStreamOptions;
  tokensBefore: number;
  lastEntryId: string;
  initialOverflow?: string;
}) {
  const { model, options, trigger, selection } = input;
  const prompt: Message = {
    role: "user",
    content: buildCompactPrompt(input.instructions),
    timestamp: Date.now(),
  };
  const marker: Message = {
    role: "user",
    content: "[earlier conversation truncated for compaction retry]",
    timestamp: prompt.timestamp,
  };
  const groups = [...selection.summarize];
  const kept = [...selection.keep];
  let dropped = false;
  let stripped = false;
  let retries = 0;
  const preserve = (gap: number) => {
    let count = groupsForGap(groups.slice().reverse(), gap);
    if (count >= groups.length - 1) count = Math.max(1, Math.floor(groups.length / 2));
    if (groups.length - count < 2) return false;
    kept.unshift(...groups.splice(-count));
    return true;
  };
  if (input.initialOverflow && groups.length + kept.length > 3) {
    const gap = tokenGap(input.initialOverflow) - localCompactTokens(kept.flat());
    if (gap > 0) preserve(gap);
  }
  let summary: string;
  let usage: Usage;
  while (true) {
    options.signal?.throwIfAborted();
    const body = groups.flat();
    let messages = [
      ...selection.prefix,
      ...(dropped && body[0]?.role === "assistant" ? [marker] : []),
      ...body,
      prompt,
    ];
    if (stripped) messages = projectCompactMediaForRetry(messages).messages;
    const context = projectContextForModelMediaPolicy(
      normalizeContext({ messages: projectUserGuides(messages, model) }),
      model,
      { onProjection: options.onMediaProjection },
    );
    try {
      const response = await input.request(context, options);
      if (response.stopReason === "aborted") throw options.signal?.reason ?? new Error("Compaction aborted");
      if (isModelContextExceededError({ reason: response.rawStopReason }))
        throw Object.assign(new Error("Model context window exceeded"), { reason: response.rawStopReason });
      if (response.stopReason === "error")
        throw Object.assign(new Error(response.errorMessage || "Compact model request failed"), {
          code: response.errorDetails?.code,
          reason: response.rawStopReason,
          retryable: response.errorDetails?.retryable,
        });
      const text = selectCompactSummaryText({
        text: "",
        textBlocks: response.content.filter((p) => p.type === "text"),
      });
      summary =
        !response.content.some((p) => p.type === "toolCall") || hasCompactSummaryBlock(text)
          ? formatCompactSummary(text)
          : "";
      if (!summary) throw new Error("Failed to generate compact summary");
      usage = response.usage;
      break;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!stripped && isModelMediaTooLargeError(error)) {
        stripped = true;
        continue;
      }
      if (!isModelContextExceededError(error) || retries++ >= 3) throw error;
      const gap = tokenGap(error);
      if (trigger !== "manual") {
        if (!preserve(gap)) throw error;
      } else {
        if (groups.length < 2) throw error;
        const count = gap > 0 ? groupsForGap(groups, gap) : Math.max(1, Math.floor(groups.length * 0.2));
        groups.splice(0, Math.min(count, groups.length - 1));
        dropped = true;
      }
    }
  }
  const tail = kept.flat();
  const firstKeptEntryId = tail.length ? getMessageProvenance(tail[0])?.entryId : input.lastEntryId;
  if (!firstKeptEntryId) throw new Error("Invalid compact boundary");
  const details: CompactDetails = {
    protocol: "zcode",
    ...(selection.failedAttemptEntryId ? { failedAttemptEntryId: selection.failedAttemptEntryId } : {}),
    readFiles: [],
    modifiedFiles: [],
    keptMessageCount: tail.length,
    summarizedMessageCount: groups.flat().length,
  };
  const prefixUsers = selection.prefix.filter((m) => m.role === "user");
  if (prefixUsers.length) details.prefixUsers = prefixUsers;
  return { summary, usage, firstKeptEntryId, details, tokensBefore: input.tokensBefore, tail };
}
