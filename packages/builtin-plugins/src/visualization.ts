// Tool contract adapted from Michaelliv/pi-generative-ui d1abf2c (MIT).
import type { ToolResultMessage } from "@zpi-dev/ai";
import { Type } from "typebox";

export const visualizationToolName = "show_widget";
export const visualizationMaxBytes = 256 * 1024;
export const visualizationSizeError = "Reduce widget_code to at most 256 KiB of UTF-8.";
export const visualizationMaxTitleLength = 120;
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
      "Stream an inline HTML or SVG card. Follow the zpi-visualize skill and author the fragment directly in this call once the facts are checked. Call once per independent card. Place each returned ::visualize reference on its own line in the final answer where the card belongs. Do not write a separate HTML file unless requested.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: visualizationMaxTitleLength }),
      widget_code: Type.String({
        minLength: 1,
        description:
          "HTML or SVG fragment, up to 256 KiB (UTF-8). Use one .viz-panel for a self-contained chart or tool. Stream the default view as static markup first, including visible diagram connections. Put interaction scripts last.",
      }),
    }),
    async execute(_id: string, input: { title: string; widget_code: string }, signal?: AbortSignal) {
      const content = { title: input.title.trim(), html: input.widget_code };
      validateVisualizationContent(content);
      const visualization = await publish(content, signal);
      return {
        content: [
          {
            type: "text" as const,
            text: `Place ${JSON.stringify(content.title)} in the final answer by copying this line exactly once:\n::visualize{id="${visualization.id}"}`,
          },
        ],
        details: { visualization },
      };
    },
  };
}
