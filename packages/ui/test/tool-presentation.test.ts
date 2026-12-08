import { expect, it } from "vitest";
import {
  executionCommand,
  groupSummary,
  patchPreviewLines,
  processItems,
  type ToolGroupView,
  type ToolView,
  toolFile,
  toolGroupKind,
} from "../src/components/tool-presentation.ts";
import type { ViewBlock } from "../src/types.ts";

const tool = (id: string, name = "read", args: Record<string, unknown> = { path: "src/a.ts" }): ToolView => ({
  id,
  messageId: "message",
  type: "tool",
  toolCallId: id,
  name,
  argsText: JSON.stringify(args),
  status: "completed",
  output: "",
});
const thought = (text: string): ViewBlock => ({ id: text, messageId: "message", type: "thinking", text });

it.each([
  ["/bin/zsh -lc 'rg foo src && ls src'", "explore"],
  ['pwsh -NoProfile -Command "Get-Content src/a.ts"', "explore"],
  ["git status && git diff", "explore"],
  ["sed -n '1,10p' src/a.ts", "explore"],
  ["ls src > result.txt", "execute"],
  ["rg foo src && rm src/a.ts", "execute"],
  ["git diff; git checkout -- src/a.ts", "execute"],
  ["npm test", "execute"],
])("matches ZCode's exploration classification: %s", (command, kind) => {
  expect(toolGroupKind(tool("bash", "bash", { command }))).toBe(kind);
});

it("groups the second adjacent tool and preserves identity as children arrive", () => {
  const a = tool("a"),
    b = tool("b"),
    c = tool("c");
  expect(processItems([a], true)).toEqual([{ kind: "block", id: a.id, block: a }]);
  expect(processItems([a, thought(" \n"), b], true)).toEqual([
    { kind: "explore", id: "explore:a", children: [a, b], running: true },
  ]);
  expect(processItems([a, b, c], false)).toEqual([
    { kind: "explore", id: "explore:a", children: [a, b, c], running: false },
  ]);
});

it("ends groups at visible work boundaries, even before late child results arrive", () => {
  const a = tool("a"),
    b = { ...tool("b"), status: "running" as const };
  const boundary = thought("下一步");
  const items = processItems([a, b, boundary, tool("edit", "edit"), tool("c")], true);
  expect(items[0]).toMatchObject({ id: "explore:a", running: false });
  expect(items.slice(1).map((item) => item.id)).toEqual([boundary.id, "edit", "c"]);
});

it("hides unfinished shell parameters without splitting adjacent exploration", () => {
  const pending = { ...tool("pending", "bash"), argsText: '{"command":', status: "preparing" as const };
  expect(processItems([tool("a"), pending, tool("b")], true)[0]).toMatchObject({
    kind: "explore",
    children: [tool("a"), tool("b")],
  });
  expect(toolGroupKind(tool("write", "write"))).toBeUndefined();
});

it("counts tool calls by bucket and terminal failures", () => {
  const group: ToolGroupView = {
    kind: "explore",
    id: "group",
    running: false,
    children: [
      tool("a"),
      tool("b", "bash", { command: "bash -lc 'ls src; rg foo src'" }),
      tool("c", "bash", { command: "find src" }),
    ],
  };
  expect(groupSummary(group)).toBe("1 搜索, 1 列表, 1 文件");
  expect(
    groupSummary({
      ...group,
      kind: "execute",
      children: [tool("a", "bash"), { ...tool("b", "bash"), status: "error" }],
    }),
  ).toBe("2 个命令, 1 个失败");
});

it("renders a leaf chip and workspace-relative directory, preserving the open destination", () => {
  expect(toolFile(tool("a", "read", { path: "/project/src/a.ts" }), "/project/")).toEqual({
    path: "/project/src/a.ts",
    name: "a.ts",
    directory: "src/",
  });
  expect(toolFile(tool("a", "read", { path: "C:\\project\\src\\a.ts" }), "C:\\project")).toMatchObject({
    directory: "src/",
  });
  expect(executionCommand("/bin/bash -lc 'printf hello'")).toBe("'printf hello'");
});

it("keeps actual patch content that looks like headers and displays metadata-only changes", () => {
  expect(patchPreviewLines("--- a/a.sql\n+++ b/a.sql\n@@ -1 +1 @@\n--- comment\n+++ comment\n\n")).toEqual([
    { kind: "removed", text: "-- comment", lineNumber: 1 },
    { kind: "added", text: "++ comment", lineNumber: 1 },
  ]);
  expect(patchPreviewLines("diff --git a/a b/a\nold mode 100644\nnew mode 100755\n")).toEqual([
    { kind: "context", text: "old mode 100644" },
    { kind: "context", text: "new mode 100755" },
  ]);
  expect(patchPreviewLines("@@\n")).toEqual([]);
});

it("keeps distant Java imports and test bodies in separate hunks at their source coordinates", () => {
  const patch = [
    "--- Test.java",
    "+++ Test.java",
    "@@ -18 +18,2 @@",
    "+import ContractSubPeriodDto;",
    " import CostItemsEnum;",
    "@@ -91,2 +92,2 @@ public class Test {",
    " \t\trule.check(HOUSE_CODE);",
    "-\t\toldCheck();",
    "+\t\tnewCheck();",
    "\\ No newline at end of file",
  ].join("\r\n");
  expect(patchPreviewLines(patch)).toEqual([
    { kind: "added", text: "import ContractSubPeriodDto;", lineNumber: 18 },
    { kind: "context", text: "import CostItemsEnum;", lineNumber: 19 },
    { kind: "separator", text: "省略了 72 行未改动代码" },
    { kind: "context", text: "\t\trule.check(HOUSE_CODE);", lineNumber: 92 },
    { kind: "removed", text: "\t\toldCheck();", lineNumber: 92 },
    { kind: "added", text: "\t\tnewCheck();", lineNumber: 93 },
    { kind: "context", text: "\\ No newline at end of file" },
  ]);
});

it("separates streamed edit fragments while their file positions are unknown", () => {
  expect(patchPreviewLines("@@\n-old\n+new\n@@\n-before\n+after")).toEqual([
    { kind: "removed", text: "old" },
    { kind: "added", text: "new" },
    { kind: "separator", text: "下一处变更" },
    { kind: "removed", text: "before" },
    { kind: "added", text: "after" },
  ]);
});

it("accounts for zero-length ranges between a pure deletion and a pure insertion", () => {
  expect(patchPreviewLines("@@ -5 +4,0 @@\n-old\n@@ -12,0 +12 @@\n+new")).toEqual([
    { kind: "removed", text: "old", lineNumber: 5 },
    { kind: "separator", text: "省略了 7 行未改动代码" },
    { kind: "added", text: "new", lineNumber: 12 },
  ]);
});

it("limits huge inline patches to ZCode's head, omitted count, and tail", () => {
  const patch = `@@ -7,0 +8,1000 @@\n${Array.from({ length: 1000 }, (_, i) => `+line${i}`).join("\n")}\n`;
  const lines = patchPreviewLines(patch);
  expect(lines).toHaveLength(800);
  expect(lines[0]).toEqual({ kind: "added", text: "line0", lineNumber: 8 });
  expect(lines[400]).toEqual({ kind: "truncated", text: "Diff 预览已截断：省略了 201 行。" });
  expect(lines.at(-1)).toEqual({ kind: "added", text: "line999", lineNumber: 1007 });
});
