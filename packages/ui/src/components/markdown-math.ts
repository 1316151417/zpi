// Dollar-delimiter normalization adapted from ZCode; see licenses/third-party-notices.txt.
import { codeRanges } from "@zpi-dev/coding-agent/input";
import { type MarkdownFence, markdownFence } from "../markdown-fence.ts";

const likelyMathSyntaxPattern = /[\\{}^_=+\-*/<>|()[\]∇∂∫∑√∞≈≠≤≥±×÷πΠα-ωΑ-Ω]/u;
const texCommandPattern = /\\[A-Za-z]+/;
const simpleMathIdentifierPattern = /^(?:[A-Za-z]|[a-z][A-Za-z0-9]{1,2}|\d+(?:\.\d+)?)$/;
const compactCurrencyRangePrefixPattern = /^(?:\d[\d,]*(?:\.\d+)?|\.\d+)[+\-*/]$/;
const compactCurrencyAmountStartPattern = /^(?:\d|\.\d)/;

function isEscapedMarkdownCharacter(text: string, index: number): boolean {
  let slashCount = 0;

  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
    slashCount++;
  }

  return slashCount % 2 === 1;
}

function isSingleDollarDelimiter(text: string, index: number): boolean {
  return (
    text[index] === "$" &&
    text[index - 1] !== "$" &&
    text[index + 1] !== "$" &&
    !isEscapedMarkdownCharacter(text, index)
  );
}

function findClosingSingleDollarDelimiter(text: string, startIndex: number): number {
  for (let index = startIndex; index < text.length; index++) {
    if (isSingleDollarDelimiter(text, index)) {
      return index;
    }
  }

  return -1;
}

function isLikelySingleDollarMath(content: string): boolean {
  if (!content || content !== content.trim() || /[\r\n]/.test(content)) {
    return false;
  }

  if (texCommandPattern.test(content) || likelyMathSyntaxPattern.test(content)) {
    return true;
  }

  if (!/\s/.test(content) && simpleMathIdentifierPattern.test(content)) {
    return true;
  }

  return false;
}

function isLikelyCompactCurrencyRangeText(text: string, closingIndex: number, content: string): boolean {
  if (!compactCurrencyRangePrefixPattern.test(content)) {
    return false;
  }

  return compactCurrencyAmountStartPattern.test(text.slice(closingIndex + 1));
}

function normalizeSingleDollarMathInText(text: string): string {
  if (!text.includes("$")) {
    return text;
  }

  let output = "";

  for (let index = 0; index < text.length; index++) {
    if (!isSingleDollarDelimiter(text, index)) {
      output += text[index];
      continue;
    }

    const closingIndex = findClosingSingleDollarDelimiter(text, index + 1);

    if (closingIndex === -1) {
      output += text[index];
      continue;
    }

    const content = text.slice(index + 1, closingIndex);

    if (isLikelyCompactCurrencyRangeText(text, closingIndex, content)) {
      // `$5-$10` 这类紧凑价格区间的第二个 `$` 会被误当成公式闭合符。
      // 只转义当前 `$`，让整段继续按普通文本渲染并保留美元符号。
      output += "\\$";
      continue;
    }

    if (isLikelySingleDollarMath(content)) {
      output += text.slice(index, closingIndex + 1);
      index = closingIndex;
      continue;
    }

    // 开启 singleDollarTextMath 后，`$5 ... $10` / `$HOME ... $PATH`
    // 这类普通文本会被误当成公式。只转义当前 `$`，让后续 `$` 继续按原文本扫描。
    output += "\\$";
  }

  return output;
}

function normalizeSingleDollarMathOutsideInlineCode(line: string): string {
  let output = "";
  let cursor = 0;

  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);

    if (codeStart === -1) {
      output += normalizeSingleDollarMathInText(line.slice(cursor));
      break;
    }

    output += normalizeSingleDollarMathInText(line.slice(cursor, codeStart));

    let codeFenceEnd = codeStart + 1;
    while (line[codeFenceEnd] === "`") {
      codeFenceEnd++;
    }

    const codeMarker = line.slice(codeStart, codeFenceEnd);
    const codeEnd = line.indexOf(codeMarker, codeFenceEnd);

    if (codeEnd === -1) {
      output += normalizeSingleDollarMathInText(line.slice(codeStart));
      break;
    }

    output += line.slice(codeStart, codeEnd + codeMarker.length);
    cursor = codeEnd + codeMarker.length;
  }

  return output;
}

function normalizeDollars(markdown: string): string {
  if (!markdown.includes("$")) {
    return markdown;
  }

  let output = "";
  let cursor = 0;
  let activeFence: MarkdownFence | null = null;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const newline = newlineIndex === -1 ? "" : "\n";
    const fence = markdownFence(line, activeFence);
    output +=
      activeFence || fence || /^(?: {4}|\t)/.test(line)
        ? line + newline
        : normalizeSingleDollarMathOutsideInlineCode(line) + newline;
    if (fence) activeFence = activeFence ? null : fence;

    cursor = lineEnd + newline.length;
  }

  return output;
}

// Markdown consumes backslashes before punctuation. Recognize paired TeX
// delimiters before parsing, without changing the stored message.
function looksLikeTex(body: string): boolean {
  if (!body || /\\[dDsSwWbB](?![a-zA-Z])/.test(body)) return false;
  return (
    texCommandPattern.test(body) ||
    /^[A-Za-z]$|^\d+(?:\.\d+)?$/.test(body) ||
    /[=^∇∂∫∑√∞≈≠≤≥±×÷πΠα-ωΑ-Ω]/u.test(body) ||
    /[a-zA-Z0-9})]\s*[_+*/<>-]\s*[a-zA-Z0-9{(]/.test(body)
  );
}

export function normalizeMath(markdown: string, streaming = false): string {
  const text = normalizeDollars(markdown);
  if (!/\\[[(]/.test(text)) return text;
  const code = new Uint8Array(text.length);
  for (const [start, end] of codeRanges(text)) code.fill(1, start, end);

  let output = "";
  let cursor = 0;
  let opening = -1;
  let display = false;
  let dollars = "";
  for (const match of text.matchAll(/\\[()[\]]|\$+|\n/g)) {
    const index = match.index;
    const token = match[0];
    if (token === "\n") {
      if (!display) opening = -1;
      if (dollars === "$") dollars = "";
      continue;
    }
    if (code[index]) {
      opening = -1;
      continue;
    }
    if (isEscapedMarkdownCharacter(text, index)) continue;
    if (token.startsWith("$")) {
      opening = -1;
      // A price or shell variable must not hide a later TeX pair on this line.
      if (!dollars && token === "$") {
        const end = findClosingSingleDollarDelimiter(text, index + 1);
        if (end < 0 || text.slice(index + 1, end).includes("\n")) {
          output += `${text.slice(cursor, index)}\\$`;
          cursor = index + 1;
          continue;
        }
      }
      if (!dollars || dollars === token) dollars = dollars ? "" : token;
      continue;
    }
    if (dollars) continue;
    if (token === "\\(" || token === "\\[") {
      opening = index;
      display = token === "\\[";
      continue;
    }
    if (opening < 0 || token !== (display ? "\\]" : "\\)")) continue;
    const body = text.slice(opening + 2, index).trim();
    if (looksLikeTex(body) && !body.includes("`") && !/\n\s*\n/.test(body)) {
      output += text.slice(cursor, opening);
      if (display) {
        const before = /\S/.test(text.slice(text.lastIndexOf("\n", opening) + 1, opening));
        const after = !/^[ \t]*(?:\r?\n|$)/.test(text.slice(index + 2));
        output += `${before ? "\n\n" : ""}$$\n${body}\n$$${after ? "\n\n" : ""}`;
      } else {
        // Adjacent inline expressions must not merge into a $$ delimiter.
        if (output.endsWith("$")) output += " ";
        output += `$${body}$`;
        if (text[index + 2] === "$") output += " ";
      }
      cursor = index + 2;
    }
    opening = -1;
  }
  // A lone equals sign in an unfinished formula would turn the preceding
  // lines into a Setext heading until the closing delimiter arrives.
  if (streaming && display && opening >= 0) {
    return (
      output + text.slice(cursor, opening) + text.slice(opening).replace(/^([ ]{0,3})(=+)[ \t]*$/gm, "$1\\$2")
    );
  }
  return output + text.slice(cursor);
}
