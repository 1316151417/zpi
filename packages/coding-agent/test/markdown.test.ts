import { expect, test } from "vitest";
import { matchMarkdownFrontmatter, parseMarkdownFrontmatter } from "../src/core/markdown.ts";
import { codeRanges } from "../src/core/markdown-code.ts";

test("keeps overlapping block ranges in order when an inline closer falls inside a later fence", () => {
  const text = "``a\n<pre>\n    `x`\n</pre>\n~~~\n``\n~~~\n`z`";
  const blocks = [
    [10, 18], // indented line inside <pre>
    [25, 36], // fence containing the first double-backtick closer
    [4, 24], // HTML blocks follow Markdown blocks
  ];
  expect(codeRanges(text, false)).toEqual(blocks);
  expect(codeRanges(text)).toEqual([...blocks, [0, 29], [36, 39]]);
});

test("an unclosed HTML code tag leaves other tags and later inline code discoverable", () => {
  const text = "<code <PRE class=unclosed> `a` </pRe > `b` <code";
  expect(codeRanges(text).map(([start, end]) => text.slice(start, end))).toEqual([
    "<PRE class=unclosed> `a` </pRe >",
    "`b`",
  ]);
});

test.each(["\n", "\r\n"])(
  "parses BOM and spaced fences with %j newlines without rewriting the body",
  (newline) => {
    const text = [
      "\uFEFF--- \t",
      "name: review",
      "description: Review code",
      "nested: {enabled: true}",
      "---\t ",
      "",
      "  Literal {{body}}  ",
      "",
    ].join(newline);
    const parsed = parseMarkdownFrontmatter(text);
    expect(parsed?.fields).toEqual({ name: "review", description: "Review code", nested: { enabled: true } });
    expect(parsed?.body).toBe("Literal {{body}}");
    expect(text.slice(parsed?.bodyOffset)).toBe(["", "  Literal {{body}}  ", ""].join(newline));
  },
);

test.each(["Plain Markdown", "---\ndescription: Unclosed", "# Intro\n---\nname: embedded\n---\nBody"])(
  "leaves frontmatter policy to the caller for %j",
  (text) => {
    expect(parseMarkdownFrontmatter(text)).toBeUndefined();
    expect(matchMarkdownFrontmatter(text)).toBeUndefined();
  },
);

test("matches a closed bounded prefix without requiring its body or parsing YAML", () => {
  const text = "---\ninvalid: [\n---\n";
  expect(matchMarkdownFrontmatter(text)?.bodyOffset).toBe(text.length);
  expect(() => parseMarkdownFrontmatter(text)).toThrow();
});

test.each(["name: first\nname: second", "- one\n- two", "null", "42", "loop: &loop {self: *loop}"])(
  "rejects duplicate keys and non-JSON mappings: %j",
  (yaml) => {
    expect(() => parseMarkdownFrontmatter(`---\n${yaml}\n---\nBody`)).toThrow();
  },
);

test("bounds YAML alias expansion", () => {
  const aliases = Array(25).fill("*item").join(", ");
  expect(() =>
    parseMarkdownFrontmatter(`---\nitem: &item [one, two]\nitems: [${aliases}]\n---\nBody`),
  ).toThrow();
});
