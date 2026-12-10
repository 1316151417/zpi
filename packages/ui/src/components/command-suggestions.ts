import { fuzzyScore } from "../fuzzy-search.ts";
import type { InputSuggestion, QueuedInput } from "../types.ts";

const unavailableNames = new Set(["side", "btw"]);
const builtins = new Set(["init", "compact"]);

export function isCommandSuggestion(suggestion: InputSuggestion): boolean {
  return (
    suggestion.group === "命令" &&
    !unavailableNames.has(suggestion.name.toLowerCase()) &&
    (builtins.has(suggestion.name) || suggestion.customCommand === true)
  );
}

export function customCommandNames(suggestions: readonly InputSuggestion[]): string[] {
  return suggestions.filter(isCommandSuggestion).map((suggestion) => suggestion.name);
}

export function subagentNames(suggestions: readonly InputSuggestion[]): string[] {
  return suggestions
    .filter((suggestion) => suggestion.group === "子智能体")
    .map((suggestion) => suggestion.name);
}

export function canGuideMessage(
  input: Pick<QueuedInput, "text" | "attachments" | "subagentNotification">,
  suggestions: readonly InputSuggestion[],
): boolean {
  if (input.attachments.length || input.subagentNotification) return false;
  const invocation = /^\s*([/@])(\S+)/.exec(input.text);
  if (!invocation) return true;
  const [, prefix, name] = invocation;
  if (prefix === "@")
    return !suggestions.some(
      (item) => item.group === "子智能体" && item.name.toLowerCase() === name.toLowerCase(),
    );
  return (
    name !== "compact" &&
    !suggestions.some(
      (item) =>
        item.group === "命令" &&
        (item.customCommand
          ? item.name.toLowerCase() === name.toLowerCase().replaceAll(":", "/")
          : item.name === name),
    )
  );
}

export function slashSuggestionLabel(suggestion: InputSuggestion): string {
  const prefix = suggestion.group === "Skill" ? "$" : suggestion.group === "子智能体" ? "" : "/";
  return `${prefix}${suggestion.name}`;
}

function suggestionScore(suggestion: InputSuggestion, query: string): number {
  const label = slashSuggestionLabel(suggestion);
  return Math.min(
    fuzzyScore(suggestion.name, query),
    fuzzyScore(label + (suggestion.argumentHint ? ` ${suggestion.argumentHint}` : ""), query) + 50,
    fuzzyScore(suggestion.description, query) + 250,
    fuzzyScore(suggestion.argumentHint ?? "", query) + 450,
    fuzzyScore(
      suggestion.group === "子智能体" ? "subagent agent" : suggestion.group === "Skill" ? "skill skills" : "",
      query,
    ) + 450,
  );
}

export function slashSuggestions(suggestions: readonly InputSuggestion[], query: string) {
  const normalized = query.trim().toLowerCase().replaceAll(":", "/");
  const rank = (items: InputSuggestion[]) =>
    normalized
      ? items
          .map((suggestion, index) => ({ suggestion, index, score: suggestionScore(suggestion, normalized) }))
          .filter((item) => Number.isFinite(item.score))
          .sort((a, b) => a.score - b.score || a.index - b.index)
          .map((item) => item.suggestion)
      : items;
  const commands = rank(suggestions.filter(isCommandSuggestion));
  const skills = rank(suggestions.filter((suggestion) => suggestion.group === "Skill"));
  const subagents = rank(suggestions.filter((suggestion) => suggestion.group === "子智能体"));
  const sections = [
    { label: "指令", options: commands, offset: 0 },
    { label: "技能", options: skills, offset: commands.length },
    { label: "子智能体", options: subagents, offset: commands.length + skills.length },
  ].filter((section) => section.options.length > 0);
  return { sections, options: sections.flatMap((section) => section.options) };
}

export function slashTokenEnd(text: string, end: number, query: string, name: string): number {
  if (!query || !name.toLowerCase().startsWith(query.toLowerCase().replaceAll(":", "/"))) return end;
  const tail = /^[^\s@$#¥￥]*/.exec(text.slice(end))?.[0] ?? "";
  const expected = name.slice(query.length);
  const comparable = tail.slice(0, expected.length);
  return comparable && expected.toLowerCase().startsWith(comparable.toLowerCase())
    ? end + comparable.length
    : end;
}
