// Tool contract adapted from Michaelliv/pi-generative-ui d1abf2c (MIT).
import type { ToolResultMessage } from "@zpi-dev/ai";
import { Type } from "typebox";

export const visualizationToolName = "show_widget";
export const visualizationMaxBytes = 256 * 1024;
export const visualizationSizeError = "Reduce widget_code to at most 256 KiB of UTF-8.";
export const visualizationMaxTitleLength = 120;
export const visualizationMaxIntroLength = 8192;
export interface VisualizationContent {
  title: string;
  html: string;
}
export type VisualizationArtifact = {
  id: string;
  title: string;
};
export const visualizationIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export function visualizationArtifact(
  input: unknown,
  result?: Pick<ToolResultMessage, "toolName" | "isError">,
): VisualizationArtifact | undefined {
  if (result && (result.toolName !== visualizationToolName || result.isError)) return;
  if (!input || typeof input !== "object" || !("visualization" in input)) return;
  const value = input.visualization;
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    visualizationIdPattern.test(value.id) &&
    "title" in value &&
    typeof value.title === "string" &&
    value.title.length <= visualizationMaxTitleLength
  )
    return { id: value.id, title: value.title };
}

function startsWithDocument(html: string): boolean {
  let markup = html.trimStart();
  while (markup.startsWith("<!--")) {
    const end = markup.indexOf("-->");
    if (end < 0) return false;
    markup = markup.slice(end + 3).trimStart();
  }
  return /^<(?:!doctype\b|\/?(?:html|head|body)(?=[\s/>]))/iu.test(markup);
}

export function fitsVisualizationSize(html: string): boolean {
  // A UTF-16 code unit needs at most three UTF-8 bytes. Most streamed frames
  // fit without allocating and encoding the entire string to measure it.
  return (
    html.length * 3 <= visualizationMaxBytes ||
    (html.length <= visualizationMaxBytes && new TextEncoder().encode(html).length <= visualizationMaxBytes)
  );
}

export function validateVisualizationContent({ title, html }: VisualizationContent): void {
  if (!title.trim()) throw new Error("Provide a non-empty widget title.");
  if (title.length > visualizationMaxTitleLength)
    throw new Error(`Shorten the widget title to ${visualizationMaxTitleLength} characters.`);
  if (!html.trim()) throw new Error("Provide HTML or SVG content in widget_code.");
  if (!fitsVisualizationSize(html)) throw new Error(visualizationSizeError);
  if (startsWithDocument(html))
    throw new Error(
      "Send the HTML or SVG fragment in widget_code. Remove the doctype and document wrappers.",
    );
}

export function createVisualizationTool(
  publish: (content: VisualizationContent, signal?: AbortSignal) => Promise<VisualizationArtifact>,
) {
  return {
    name: visualizationToolName,
    label: "Show Widget",
    description:
      "Stream an inline card following the visualize skill. Write the answer paragraph introducing this card in text_before FIRST, then the title and widget_code. Call once per card in reading order. Each returned ::visualize line places both the paragraph and card in the final answer. Do not write a separate HTML file unless requested.",
    parameters: Type.Object({
      text_before: Type.Optional(
        Type.String({
          maxLength: visualizationMaxIntroLength,
          description:
            "Markdown shown immediately before this card. Write the actual opening or transition (including any story or instructions) here before generating the markup. Omit for a standalone card. No progress updates, references or repeats.",
        }),
      ),
      title: Type.String({ minLength: 1, maxLength: visualizationMaxTitleLength }),
      widget_code: Type.String({
        minLength: 1,
        description:
          "HTML or SVG fragment, up to 256 KiB (UTF-8). Use one .viz-panel for a self-contained chart or tool. Stream essential layout styles and explicit icon dimensions before the elements that need them. Render the default view in markup. Put interaction scripts last.",
      }),
    }),
    async execute(
      _id: string,
      input: { text_before?: string; title: string; widget_code: string },
      signal?: AbortSignal,
    ) {
      const content = { title: input.title.trim(), html: input.widget_code };
      validateVisualizationContent(content);
      const visualization = await publish(content, signal);
      return {
        content: [
          {
            type: "text" as const,
            text: `Place ${JSON.stringify(content.title)}${input.text_before?.trim() ? " with its already displayed text_before (do not repeat the paragraph)" : ""} in the final answer by copying this line exactly once:\n::visualize{id="${visualization.id}"}`,
          },
        ],
        details: { visualization },
      };
    },
  };
}
