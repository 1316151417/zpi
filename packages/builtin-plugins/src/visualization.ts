// Tool contract adapted from Michaelliv/pi-generative-ui d1abf2c (MIT).
import { Type } from "typebox";

export const visualizationToolName = "show_widget";
export const visualizationMaxBytes = 256 * 1024;
export const visualizationSizeError = "Reduce widget_code to at most 256 KiB of UTF-8.";
const maxTitleLength = 120;
export interface VisualizationContent {
  title: string;
  html: string;
}
export type VisualizationArtifact = {
  id: string;
  title: string;
};
export const visualizationIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export function visualizationArtifact(input: unknown): VisualizationArtifact | undefined {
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
    value.title.length <= maxTitleLength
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

export function validateVisualizationContent({ title, html }: VisualizationContent): void {
  if (!title.trim()) throw new Error("Provide a non-empty widget title.");
  if (title.length > maxTitleLength)
    throw new Error(`Shorten the widget title to ${maxTitleLength} characters.`);
  if (!html.trim()) throw new Error("Provide HTML or SVG content in widget_code.");
  if (html.length > visualizationMaxBytes || new TextEncoder().encode(html).length > visualizationMaxBytes)
    throw new Error(visualizationSizeError);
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
      "Stream an inline HTML or SVG card. Follow the zpi-visualize skill and author the fragment directly in this call once the facts are checked. Call once per independent card.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: maxTitleLength }),
      widget_code: Type.String({
        minLength: 1,
        description:
          "HTML or SVG fragment, up to 256 KiB (UTF-8). Stream the default view as static markup first, including visible diagram connections. Put interaction scripts last.",
      }),
    }),
    async execute(_id: string, input: { title: string; widget_code: string }, signal?: AbortSignal) {
      const content = { title: input.title.trim(), html: input.widget_code };
      validateVisualizationContent(content);
      const visualization = await publish(content, signal);
      return {
        content: [{ type: "text" as const, text: `Saved "${content.title}" for inline display.` }],
        details: { visualization },
      };
    },
  };
}
