import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown.tsx";
import { normalizeMath } from "../src/components/markdown-math.ts";
import { tableCsv, tableMarkdown } from "../src/components/markdown-table-text.ts";

describe("Markdown table export", () => {
  it("preserves columns, pipes, backslashes and multiline cells", () => {
    expect(tableMarkdown([["Name", "Value"], ["a|b", "c\\d\ne"], ["last"]])).toBe(
      "| Name | Value |\n| --- | --- |\n| a\\|b | c\\\\d<br>e |\n| last |  |",
    );
    expect(tableMarkdown([])).toBe("");
  });
  it("exports Chinese UTF-8 CSV and quotes commas, newlines and spreadsheet formulas", () => {
    expect(
      tableCsv([
        ["名称", "内容"],
        ["a,b", '"quoted"\nline'],
        [" =SUM(A1)", "@command"],
      ]),
    ).toBe('\uFEFF名称,内容\r\n"a,b","""quoted""\nline"\r\n\' =SUM(A1),\'@command');
    for (const value of ["+1", "-1", "\tformula", "\rformula", "\nformula"])
      expect(tableCsv([[value]])).toContain(`'${value}`);
  });
});

describe("inline math", () => {
  it("renders math without treating prices and environment variables as formulas", () => {
    expect(normalizeMath("$x^2$ and $\\alpha$; $5 to $10; $HOME and $PATH")).toBe(
      "$x^2$ and $\\alpha$; \\$5 to \\$10; \\$HOME and $PATH",
    );
    expect(normalizeMath("$5-$10")).toBe("\\$5-$10");
  });
  it("leaves escaped dollars, code spans, fenced code and display math intact", () => {
    const text = "`$HOME $PATH` \\$5\n```sh\necho $HOME $PATH\n```\n$$x^2$$\n$x$";
    expect(normalizeMath(text)).toBe(text);
  });
  it("keeps code literal until a matching closing fence without trailing text", () => {
    for (const code of [
      "```text\n``` not a closing fence\n$HOME $PATH\n```",
      "````sh\n```\n$HOME $PATH\n````",
      "~~~sh\n```\n$HOME $PATH\n~~~",
      "    echo $HOME $PATH\n\techo $HOME $PATH",
    ])
      expect(normalizeMath(`${code}\n\n$5 to $10`)).toBe(`${code}\n\n\\$5 to $10`);
  });
});

describe("TeX delimiters in chat replies", () => {
  const attention = String.raw`\[
\boxed{
\operatorname{Attention}(Q,K,V)
=
\operatorname{softmax}\left(\frac{QK^T}{\sqrt{d_k}}\right)V
}
\]`;

  it("renders the Attention equation and inline math in a table through Streamdown", () => {
    const source = `${attention}\n\n| 计算 | 含义 |\n|---|---|\n| \\(QK^T\\) | 打分 |`;
    const html = renderToStaticMarkup(
      createElement(Markdown, { text: source, streaming: false, onLink() {} }),
    );
    expect(html).toContain('class="katex-display"');
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<h1|katex-error/);
  });

  it("keeps partial equations out of headings and resolves them when closed", () => {
    const partial = attention.slice(0, -2);
    expect(normalizeMath(partial)).toBe(partial);
    expect(normalizeMath(partial, true)).not.toContain("\n=\n");
    expect(normalizeMath(attention, true)).toBe(normalizeMath(attention));
    expect(normalizeMath(String.raw`\(x`, true)).toBe(String.raw`\(x`);
  });

  it("supports mixed delimiters and prose around a display", () => {
    expect(normalizeMath(String.raw`$x$ 与 \(y\)，\[E=mc^2\]结束`)).toBe(
      "$x$ 与 $y$，\n\n$$\nE=mc^2\n$$\n\n结束",
    );
    expect(normalizeMath(String.raw`\(\sqrt{d_k}\) 和 \(\times V\)`)).toBe("$\\sqrt{d_k}$ 和 $\\times V$");
  });

  it("preserves literal escapes, code, regexes and existing math", () => {
    for (const source of [
      String.raw`\[INFO\] \[可选参数\] \(optional\) \(\d+\) \\(x^2\\)`,
      String.raw`$\text{\(x\)}$`,
      `\`\\(x\\)\`\n\n    \\[x^2\\]\n~~~tex\n${attention}\n~~~`,
      "``a\n\\(x\\)\nb``",
    ])
      expect(normalizeMath(source)).toBe(source);
  });
});

it("keeps prices literal and adjacent TeX expressions separate", () => {
  const html = renderToStaticMarkup(
    createElement(Markdown, {
      text: String.raw`价格 $5，公式 \(x\)\(y\)`,
      streaming: false,
      onLink() {},
    }),
  );
  expect(html).toContain("价格 $5");
  expect(html.match(/class="katex"/g)).toHaveLength(2);
  expect(html).not.toContain("katex-error");
});
