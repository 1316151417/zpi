import { widgetImageMaxPixels } from "../shared/visualization.ts";

type WidgetImage = HTMLImageElement | HTMLCanvasElement | SVGSVGElement;

export function widgetImageAt(event: MouseEvent): WidgetImage | undefined {
  // A chart's labels, paths and pointer overlays all belong to the same SVG.
  for (const node of event.composedPath()) {
    if (node instanceof HTMLImageElement && node.complete && node.naturalWidth) return node;
    if (node instanceof HTMLCanvasElement && node.width && node.height) return node;
    if (node instanceof SVGSVGElement && !node.ownerSVGElement) return node;
  }
}

// SVG used as an image has its own document. Carry the live chart's resolved
// theme, line styles and typography into that document without changing the card.
async function svgImage(svg: SVGSVGElement, width: number, height: number) {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const originals = [svg, ...svg.querySelectorAll("*")];
  const clones = [copy, ...copy.querySelectorAll("*")];
  for (const [i, node] of originals.entries()) {
    const clone = clones[i];
    if (!(clone instanceof SVGElement)) continue;
    const style = getComputedStyle(node);
    for (const property of [
      "color",
      "display",
      "visibility",
      "opacity",
      "fill",
      "fill-opacity",
      "fill-rule",
      "stroke",
      "stroke-width",
      "stroke-opacity",
      "stroke-dasharray",
      "stroke-dashoffset",
      "stroke-linejoin",
      "stroke-linecap",
      "vector-effect",
      "text-anchor",
      "dominant-baseline",
      "font-family",
      "font-size",
      "font-weight",
      "font-style",
      "letter-spacing",
      "stop-color",
      "stop-opacity",
    ]) {
      clone.style.setProperty(property, style.getPropertyValue(property));
    }
  }
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));
  copy.style.width = `${width}px`;
  copy.style.height = `${height}px`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  await image.decode();
  return image;
}

export async function widgetImagePng(target: WidgetImage): Promise<ArrayBuffer> {
  const svg = target instanceof SVGSVGElement;
  const width = svg
    ? target.clientWidth
    : target instanceof HTMLImageElement
      ? target.naturalWidth
      : target.width;
  const height = svg
    ? target.clientHeight
    : target instanceof HTMLImageElement
      ? target.naturalHeight
      : target.height;
  if (!width || !height) throw new Error("Empty widget image");
  const scale = Math.min(
    svg ? Math.max(1, devicePixelRatio) : 1,
    Math.sqrt(widgetImageMaxPixels / (width * height)),
    8192 / Math.max(width, height),
  );
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  const source = svg ? await svgImage(target, width, height) : target;
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("Unable to export widget image");
  return png.arrayBuffer();
}
