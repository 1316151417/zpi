import { expect, it } from "vitest";
import {
  slashSuggestionLabel,
  slashSuggestions,
  slashTokenEnd,
  subagentNames,
} from "../src/components/command-suggestions.ts";
import { displayReferences, referenceStyle } from "../src/components/Reference.tsx";
import { filterSubagentSuggestions } from "../src/components/skill-suggestions.ts";
import type { InputSuggestion } from "../src/types.ts";

const skill = (name: string): InputSuggestion => ({
  name,
  description: "Skill description",
  insert: `[$${name}](/skills/${name}/SKILL.md) `,
  group: "Skill",
});

it("offers only built-in commands before skills", () => {
  const catalog = [skill("writing")];
  expect(slashSuggestions(catalog, "").options.map((item) => item.name)).toEqual([
    "init",
    "compact",
    "writing",
  ]);
});

it("ranks fuzzy matches within each group and keeps matching commands first", () => {
  const catalog = [skill("initial")];
  const result = slashSuggestions(catalog, " InIt ");
  expect(result.options.map((item) => item.name)).toEqual(["init", "initial"]);
  expect(slashSuggestions(catalog, "cmpt").options.map((item) => item.name)).toEqual(["compact"]);
  expect(slashSuggestions(catalog, "missing").options).toEqual([]);
});

it("replaces only a matching unfinished suffix and preserves ordinary following text", () => {
  expect(slashTokenEnd("/review after", 4, "rev", "review")).toBe(7);
  expect(slashTokenEnd("/正文", 1, "", "review")).toBe(1);
  expect(slashTokenEnd("/rev正文", 4, "rev", "review")).toBe(4);
  expect(slashTokenEnd("/rev  after", 4, "rev", "review")).toBe(4);
});

const agent = (name: string, description = "Workspace · Code review"): InputSuggestion => ({
  name,
  description,
  insert: `@${name} `,
  group: "子智能体",
});

it("at mentions search only agents, rank names before descriptions and keep all agents for an empty query", () => {
  const agents = [
    agent("other", "Review sources"),
    agent("code-review", ""),
    agent("review-code", ""),
    agent("review-docs", ""),
  ];
  const catalog = [skill("review"), ...agents];
  expect(filterSubagentSuggestions(catalog, "")).toEqual(agents);
  expect(filterSubagentSuggestions(catalog, " REVIEW ").map((item) => item.name)).toEqual([
    "review-code",
    "review-docs",
    "code-review",
    "other",
  ]);
  expect(filterSubagentSuggestions(catalog, "crvw").map((item) => item.name)).toEqual(["code-review"]);
  expect(filterSubagentSuggestions(catalog, "missing")).toEqual([]);
  const chinese = [agent("browser", "浏览器操作")];
  expect(filterSubagentSuggestions(chinese, "浏览器")).toEqual(chinese);
  expect(filterSubagentSuggestions(chinese, "浏器")).toEqual([]);
});

it("omits empty sections and keeps option offsets in display order", () => {
  const catalog = [agent("Explore"), skill("review"), agent("reviewer")];
  const result = slashSuggestions(catalog, "");
  expect(result.options.map((item) => item.group)).toEqual(["命令", "命令", "Skill", "子智能体", "子智能体"]);
  expect(result.sections.map(({ label, offset }) => ({ label, offset }))).toEqual([
    { label: "指令", offset: 0 },
    { label: "技能", offset: 2 },
    { label: "子智能体", offset: 3 },
  ]);
  expect(subagentNames(catalog)).toEqual(["Explore", "reviewer"]);
  expect(result.options.map(slashSuggestionLabel)).toEqual([
    "/init",
    "/compact",
    "$review",
    "Explore",
    "reviewer",
  ]);
  const emptySkills = slashSuggestions([agent("Explore")], "");
  expect(
    emptySkills.sections.map((section) => [section.label, section.offset, section.options.length]),
  ).toEqual([
    ["指令", 0, 2],
    ["子智能体", 2, 1],
  ]);
  expect(slashSuggestions(catalog, "explore").sections).toEqual([
    { label: "子智能体", offset: 0, options: [catalog[0]] },
  ]);
});

it("keeps subagent matches after skills with canonical insertion", () => {
  const result = slashSuggestions([skill("code-review"), agent("Review")], "rev");
  expect(result.options.map((item) => item.name)).toEqual(["code-review", "Review"]);
  expect(result.options[1].insert).toBe("@Review ");
  expect(slashSuggestions([agent("Explore")], "agent").options.map(slashSuggestionLabel)).toEqual([
    "/init",
    "Explore",
  ]);
  expect(slashTokenEnd("/Review rest", 4, "Rev", "Review")).toBe(7);
});

it("renders catalog-aware Bot chips without file semantics and preserves the canonical @ mention", () => {
  const text = "@Explore investigate @unknown user@example.com @Explore/path /init";
  const references = displayReferences(text, ["Explore"]);
  expect(references.map((item) => item.markdown)).toEqual(["@Explore", "/init"]);
  expect(references[0]).toMatchObject({ kind: "subagent", label: "Explore", path: "", start: 0, end: 8 });
  expect(displayReferences("@explore", ["Explore"])[0]).toMatchObject({
    label: "Explore",
    markdown: "@explore",
    kind: "subagent",
  });
  expect(displayReferences("@Explore", [])).toEqual([]);
  expect(displayReferences("[quoted @Explore name](/file)", ["Explore"])).toHaveLength(1);
  expect(String(referenceStyle("subagent", "")["--mention-mask" as keyof React.CSSProperties])).toContain(
    "data:image/svg+xml",
  );
});
