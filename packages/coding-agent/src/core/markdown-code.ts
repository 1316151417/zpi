export interface MarkdownFence {
  marker: string;
  length: number;
}

/** Return a valid opening or closing fence for the current Markdown code block. */
export function markdownFence(line: string, active: MarkdownFence | null): MarkdownFence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
  if (!match) return null;
  const marker = match[1][0],
    length = match[1].length,
    tail = match[2];
  if (active) {
    if (marker !== active.marker || length < active.length || tail.trim()) return null;
  } else if (marker === "`" && tail.includes("`")) return null;
  return { marker, length };
}

export function codeRanges(content: string, includeInline = true): Array<[number, number]> {
  const blocks: Array<[number, number]> = [];
  let fence: (MarkdownFence & { start: number }) | null = null;
  let lineStart = 0;

  while (lineStart < content.length) {
    const newlineIndex = content.indexOf("\n", lineStart);
    const lineEnd = newlineIndex < 0 ? content.length : newlineIndex + 1;
    const line = content.slice(lineStart, newlineIndex < 0 ? content.length : newlineIndex);
    const marker = markdownFence(line, fence);
    if (marker) {
      if (!fence) {
        fence = {
          ...marker,
          start: lineStart,
        };
      } else {
        blocks.push([fence.start, lineEnd]);
        fence = null;
      }
    }
    if (!fence && /^(?: {4}|\t)/.test(line)) blocks.push([lineStart, lineEnd]);
    lineStart = lineEnd;
  }
  if (fence) blocks.push([fence.start, content.length]);

  if (content.includes("<")) {
    const opening = /<(code|pre)(?=[\s>])/gi;
    const closing = new Map([
      ["code", /<\/code\s*>/gi],
      ["pre", /<\/pre\s*>/gi],
    ]);
    for (let match = opening.exec(content); match; match = opening.exec(content)) {
      const name = match[1].toLowerCase();
      const close = closing.get(name);
      if (!close) continue;
      const end = content.indexOf(">", opening.lastIndex);
      if (end < 0) break;
      close.lastIndex = end + 1;
      if (!close.test(content)) {
        // Later openers of this type cannot close either. Keep looking for the other type.
        closing.delete(name);
        continue;
      }
      blocks.push([match.index, close.lastIndex]);
      opening.lastIndex = close.lastIndex;
    }
  }

  if (!includeInline || !content.includes("`")) return blocks;
  // A closing marker can be inside a later block, then scanning resumes at the opener.
  // Index only the original blocks, preserving overlaps and the public range order.
  const inBlock = blocks.length ? new Uint8Array(content.length) : undefined;
  if (inBlock) for (const [start, end] of blocks) inBlock.fill(1, start, end);
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== "`" || inBlock?.[index]) continue;
    let markerLength = 1;
    while (content[index + markerLength] === "`") markerLength += 1;
    const marker = "`".repeat(markerLength);
    const closingIndex = content.indexOf(marker, index + markerLength);
    if (closingIndex < 0 || inBlock?.[closingIndex]) {
      blocks.push([index, closingIndex < 0 ? content.length : closingIndex]);
      index += markerLength - 1;
      continue;
    }
    blocks.push([index, closingIndex + markerLength]);
    index = closingIndex + markerLength - 1;
  }

  return blocks;
}
