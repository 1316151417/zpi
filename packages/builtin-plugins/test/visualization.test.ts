import { createVisualizationTool, visualizationMaxBytes } from "@zpi-dev/builtin-plugins/visualization";
import { visualizationReply } from "@zpi-dev/builtin-plugins/visualization-references";
import { expect, test, vi } from "vitest";

function fixture() {
  const publish = vi.fn(async () => ({ id: "95a053b7-b1ab-4d6e-ad69-c6bead0143b1", title: "HTML" }));
  return { publish, tool: createVisualizationTool(publish) };
}

test("places the published ID in a reusable final answer reference without the fragment", async () => {
  const { tool } = fixture();
  const result = await tool.execute("call", { title: "HTML", widget_code: "<p>private fragment</p>" });
  const id = result.details.visualization.id;
  const marker = `::visualize{id="${id}"}`;
  expect(result.content[0].text.split("\n").at(-1)).toBe(marker);
  expect(result.content[0].text).not.toContain("private fragment");
  const before = "趋势";
  for (let end = 1; end < marker.length; end++)
    expect(visualizationReply(`${before}\n${marker.slice(0, end)}`, true)?.text).toBe(before);
  expect(visualizationReply(`${before}\r\n\r\n${marker}\r\n\r\n结论`, true)).toEqual({
    parts: [
      { kind: "text", text: before, index: 0 },
      { kind: "card", id },
      { kind: "text", text: "结论", index: 1 },
    ],
    text: "趋势\n\n结论",
  });
  expect(visualizationReply(marker)?.text).toBe("");
});

test("only treats standalone references outside Markdown examples as placements", () => {
  const marker = '::visualize{id="95a053b7-b1ab-4d6e-ad69-c6bead0143b1"}';
  const examples = [
    `示例 ${marker}`,
    `${marker} 只是文字`,
    `\`${marker}\``,
    `    ${marker}`,
    `\`\`\`text\n${marker}\n\`\`\``,
    `~~~\n${marker}\n~~~`,
    `<pre>\n${marker}\n</pre>`,
    '::visualize{path="/tmp/chart.html"}',
    '::visualize{id="invalid"}',
    "::visualize{id=",
  ].join("\n");
  expect(visualizationReply(examples)).toBeUndefined();
  expect(visualizationReply(`${examples}\n${marker}`)?.text).toBe(examples);
  expect(visualizationReply("```\n::vis", true)).toBeUndefined();
});

test("publishes a fragment that uses document tag names as literal text", async () => {
  const { tool, publish } = fixture();
  const html = [
    "<!-- Example: <html> -->",
    '<style>code::before { content: "<head>" }</style>',
    '<code id="tag" title="<html>"></code>',
    '<script>document.getElementById("tag").textContent = "<body>";</script>',
  ].join("\n");
  const signal = new AbortController().signal;
  await tool.execute("call", { title: " HTML ", widget_code: html }, signal);
  expect(publish).toHaveBeenCalledExactlyOnceWith({ title: "HTML", html }, signal);
});

test.each([
  "<!DOCTYPE html><html><body>Example</body></html>",
  "\uFEFF<!-- first -->\n<!-- second -->\n<HTML lang='en'>",
  "<head><title>Example</title></head>",
  "<BODY class=example>Example</BODY>",
])("identifies a document wrapper before publishing %s", async (html) => {
  const { tool, publish } = fixture();
  await expect(tool.execute("call", { title: "HTML", widget_code: html })).rejects.toThrow(
    /document wrappers/,
  );
  expect(publish).not.toHaveBeenCalled();
});

test("reports the specific invalid field and measures fragment size in UTF-8 bytes", async () => {
  const { tool, publish } = fixture();
  const invoke = (title: string, widget_code: string) => tool.execute("call", { title, widget_code });
  await expect(invoke("  ", "<svg/>")).rejects.toThrow(/non-empty widget title/);
  await expect(invoke("a".repeat(121), "<svg/>")).rejects.toThrow(/120 characters/);
  await expect(invoke("HTML", "\n ")).rejects.toThrow(/content in widget_code/);
  const limit = `<p>${"é".repeat((visualizationMaxBytes - 8) / 2)}x</p>`;
  expect(Buffer.byteLength(limit)).toBe(visualizationMaxBytes);
  await expect(invoke("HTML", `${limit}é`)).rejects.toThrow(/256 KiB of UTF-8/);
  expect(publish).not.toHaveBeenCalled();
  await invoke("HTML", limit);
  expect(publish).toHaveBeenCalledOnce();
});
