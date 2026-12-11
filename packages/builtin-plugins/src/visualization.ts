// Tool contract adapted from Michaelliv/pi-generative-ui d1abf2c (MIT).
import { Type } from "typebox";

export const visualizationToolName = "show_widget";
export const visualizationMaxBytes = 256 * 1024;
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
    value.title.length <= 120
  )
    return { id: value.id, title: value.title };
}

export function createVisualizationTool(
  publish: (content: VisualizationContent, signal?: AbortSignal) => Promise<VisualizationArtifact>,
) {
  return {
    name: visualizationToolName,
    label: "Show Widget",
    description:
      "Display an interactive HTML or SVG fragment inline in the conversation. Load the zpi-visualize skill for authoring guidance.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 120 }),
      widget_code: Type.String({
        minLength: 1,
        maxLength: visualizationMaxBytes,
        description: "Raw HTML or SVG fragment. Write visible markup first and scripts last.",
      }),
    }),
    async execute(_id: string, input: { title: string; widget_code: string }, signal?: AbortSignal) {
      const title = input.title.trim();
      const html = input.widget_code;
      if (
        !title ||
        !html.trim() ||
        Buffer.byteLength(html, "utf8") > visualizationMaxBytes ||
        /<(?:!doctype\b|\/?(?:html|head|body)(?:\s|>))/iu.test(html)
      )
        throw new Error("Provide a titled HTML or SVG fragment under 256 KiB.");
      const visualization = await publish({ title, html }, signal);
      return {
        content: [{ type: "text" as const, text: `Displayed "${title}" in the conversation.` }],
        details: { visualization },
      };
    },
  };
}
