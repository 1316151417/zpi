import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Protocol } from "electron";
import { widgetOrigin, widgetScheme } from "../shared/visualization.ts";

const document = `<!doctype html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/visualize.css">
<style>
:root { background-color: transparent !important; }
body { margin: 0; }
#zpi-widget-root { display: flow-root; padding: 2px; }
#zpi-widget-root [hidden]:not([hidden="until-found" i]) { display: none !important; }
</style></head><body><main inert id="zpi-widget-root"></main><script src="/runtime.global.js"></script></body></html>`;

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
  ["/d3-7.9.0.min.js", "text/javascript; charset=utf-8"],
]);

export function installVisualizationProtocol(protocol: Protocol, directory: string): void {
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
    if (!type) return new Response(document, { headers });
    return new Response(new Uint8Array(await readFile(join(directory, url.pathname.slice(1)))), { headers });
  });
}
