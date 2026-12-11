import { createVisualizationTool, visualizationMaxBytes } from "@zpi-dev/builtin-plugins/visualization";
import { expect, test, vi } from "vitest";

function fixture() {
  const publish = vi.fn(async () => ({ id: "95a053b7-b1ab-4d6e-ad69-c6bead0143b1", title: "HTML" }));
  return { publish, tool: createVisualizationTool(publish) };
}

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
