import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Protocol } from "electron";
import { widgetOrigin, widgetScheme } from "../shared/visualization.ts";

const frame = (components: string) => `<!doctype html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/visualize.css">
<style>
:root {
  background-color: transparent !important;
  --visualize-paint-gutter: 5px;
  --viz-fg: var(--foreground);
  /* ZCode's ZAI light/dark host tokens for the sandboxed document. */
  --color-background-primary: light-dark(#f8f8f8, #161616);
  --color-background-secondary: light-dark(#fff, #2b2b2b);
  --color-background-info: light-dark(#ebf4ff, #001d3d);
  --color-text-primary: light-dark(#171717, #f5f5f5);
  --color-text-secondary: light-dark(rgb(23 23 23 / 70%), rgb(212 212 212 / 60%));
  --color-text-info: light-dark(#000, #fff);
  --color-border-primary: light-dark(rgb(13 13 13 / 10%), rgb(255 255 255 / 10%));
  --color-border-secondary: light-dark(rgb(13 13 13 / 15%), rgb(255 255 255 / 15%));
  --gen-ui-card-border: var(--color-border-primary);
  --gen-ui-border: var(--color-border-primary);
  --gen-ui-border-hover: var(--color-border-secondary);
  --gen-ui-input-border-focused: var(--color-border-secondary);
  --gen-ui-secondary: light-dark(#e6e6e6, #363636);
  --gen-ui-hover: light-dark(rgb(13 13 13 / 5%), rgb(255 255 255 / 5%));
  --gen-ui-selected: light-dark(rgb(13 13 13 / 5%), rgb(255 255 255 / 10%));
}
html, body { scrollbar-width: none !important; }
#widget:not([inert]) img:not([draggable="false" i]) { cursor: grab; }
#widget:not([inert]) img:not([draggable="false" i]):active { cursor: grabbing; }
#widget [hidden]:not([hidden="until-found" i]) { display: none !important; }
</style></head><body><main inert id="widget"></main>
<template id="zpi-components">${components}</template><script src="/runtime.global.js"></script></body></html>`;

const csp = [
  "default-src 'none'",
  `script-src 'unsafe-inline' ${widgetOrigin}`,
  `style-src 'unsafe-inline' ${widgetOrigin}`,
  "img-src data: blob:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const assets = new Map([
  ["/runtime.global.js", "text/javascript; charset=utf-8"],
  ["/visualize.css", "text/css; charset=utf-8"],
  ["/calendar.js", "text/javascript; charset=utf-8"],
  ["/floating-ui-core-1.7.3.min.js", "text/javascript; charset=utf-8"],
  ["/floating-ui-dom-1.7.4.min.js", "text/javascript; charset=utf-8"],
  ["/lucide-1.17.0.js", "text/javascript; charset=utf-8"],
  ["/d3-7.9.0.min.js", "text/javascript; charset=utf-8"],
]);

export function installVisualizationProtocol(protocol: Protocol, directory: string): void {
  let document: string | undefined;
  protocol.handle(widgetScheme, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "runtime" || url.port || url.search || request.method !== "GET")
      return new Response(null, { status: 404 });
    const type = assets.get(url.pathname);
    if (url.pathname !== "/" && !type) return new Response(null, { status: 404 });
    const headers = {
      "Content-Type": type ?? "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (!type) {
      document ??= frame(await readFile(join(directory, "visualize.html"), "utf8"));
      return new Response(document, { headers });
    }
    return new Response(await readFile(join(directory, url.pathname.slice(1))), { headers });
  });
}
