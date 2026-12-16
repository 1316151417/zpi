import { visualizationReply } from "@zpi-dev/builtin-plugins/visualization-references";
import { expect, test } from "vitest";

const path = "/会话目录/with spaces/chart.html";
const title = 'A "quoted" title';
const marker = `::visualize${JSON.stringify({ path, title })}`;

test("suppresses partial references and places each file at its first reference", () => {
  for (let end = 1; end < marker.length; end++)
    expect(visualizationReply(`趋势\n${marker.slice(0, end)}`, true)?.text).toBe("趋势");
  expect(visualizationReply(`趋势\r\n\r\n${marker}\r\n\r\n结论\n${marker}`)).toEqual({
    parts: [
      { kind: "text", text: "趋势", index: 0 },
      { kind: "card", path, title },
      { kind: "text", text: "结论", index: 1 },
    ],
    text: "趋势\n\n结论",
  });
  expect(visualizationReply(marker)?.text).toBe("");
});

test("leaves Markdown examples, prose and neighboring paragraphs intact", () => {
  const examples = [
    `示例 ${marker}`,
    `${marker} 只是文字`,
    `\`${marker}\``,
    `    ${marker}`,
    `\`\`\`text\n${marker}\n\`\`\``,
    `~~~\n${marker}\n~~~`,
    `<pre>\n${marker}\n</pre>`,
    '::visualize{"path":"broken\n下一段',
  ].join("\n");
  expect(visualizationReply(examples)).toBeUndefined();
  expect(visualizationReply(`${examples}\n${marker}`)?.text).toBe(examples);
  expect(visualizationReply("```\n::vis", true)).toBeUndefined();
});

test.each([
  '{"path":"relative.html"}',
  '{"path":"/a.js"}',
  '{"path":"/a.html","extra":1}',
  '{"path":"/a.html","title":false}',
  "{bad}",
])("does not load malformed directive %s", (json) => {
  expect(visualizationReply(`::visualize${json}`)?.parts).toEqual([]);
});
