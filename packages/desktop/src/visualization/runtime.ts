import DOMPurify from "dompurify";
import { widgetImageAt, widgetImagePng } from "./image.ts";
import { applyHTML, runScripts } from "./morph.ts";

const root = document.getElementById("zpi-widget-root");
if (!root) throw new Error("Missing visualization root");

let finalized = false;
let previousPreview: string | undefined;
let sendAction:
  | ((action: string | ArrayBuffer | File, options?: StructuredSerializeOptions) => void)
  | undefined;
let previousSize: { height: number; viewport: number; width: number } | undefined;
let reportedHeight = 0;
const measure = () => {
  if (!root.hasChildNodes()) return;
  const height = Math.ceil(root.getBoundingClientRect().height);
  const previous = previousSize;
  previousSize = { height, viewport: innerHeight, width: innerWidth };
  if (previous && previous.width === innerWidth) {
    const contentDelta = height - previous.height;
    // A 100vh child follows the iframe resize. Feeding that delta back into
    // the host would add any header or padding again on every frame.
    if (contentDelta === 0 || contentDelta === innerHeight - previous.viewport) return;
  }
  if (height === reportedHeight) return;
  reportedHeight = height;
  parent.postMessage({ type: "zpi:widget:height", height, preview: !finalized }, "*");
};
new ResizeObserver(measure).observe(root);

let reportedError = false;
function reportScriptError() {
  if (!finalized || reportedError) return;
  reportedError = true;
  if (root) root.inert = true;
  parent.postMessage({ type: "zpi:widget:error" }, "*");
}
// Exceptions in inserted inline scripts and their later event handlers are
// dispatched on window. They do not reject runScripts().
window.addEventListener(
  "error",
  (event: Event) => {
    // Resizing an SVG inside a ResizeObserver can defer a height notification
    // until the next frame. Chromium reports that as a window error.
    if (
      event instanceof ErrorEvent &&
      !event.error &&
      event.message === "ResizeObserver loop completed with undelivered notifications."
    )
      return;
    if (event instanceof ErrorEvent || event.target instanceof HTMLScriptElement) reportScriptError();
  },
  true,
);
window.addEventListener("unhandledrejection", reportScriptError);

function sizeCalculatorResults(container: HTMLElement, live: boolean) {
  for (const display of container.querySelectorAll(".viz-calculator-display")) {
    const update = () => {
      for (const result of display.querySelectorAll("output")) {
        const columns = (result.textContent?.trim().length ?? 0) + 1;
        result.style.setProperty("--viz-result-columns", String(columns));
      }
    };
    update();
    if (live)
      new MutationObserver(update).observe(display, { childList: true, characterData: true, subtree: true });
  }
}

window.addEventListener("message", (event) => {
  if (!event.isTrusted || event.source !== parent) return;
  if (event.data?.type === "zpi:widget:hello") {
    parent.postMessage({ type: "zpi:widget:ready" }, "*");
    return;
  }
  if (event.data?.type === "zpi:widget:appearance") {
    const { theme, fontSize } = event.data;
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
    if (Number.isFinite(fontSize) && fontSize > 0)
      document.documentElement.style.setProperty("--font-text-md-size", `${fontSize}px`);
    return;
  }
  if (event.data?.type === "zpi:widget:action-channel") {
    // Keep the port private to the runtime so only trusted input reaches the host.
    event.stopImmediatePropagation();
    const [port] = event.ports;
    if (port && !sendAction && !finalized) sendAction = port.postMessage.bind(port);
    return;
  }
  if (event.data?.type !== "zpi:widget:update") return;
  const { html, final } = event.data;
  if (finalized || typeof html !== "string" || html.length > 256 * 1024) return;
  finalized = final === true;
  // Morph only inert markup until the tool succeeds.
  const markup = finalized
    ? html
    : DOMPurify.sanitize(html, {
        FORCE_BODY: true,
        // A template's contents live in a separate fragment that morphdom does
        // not update. Install templates from the completed fragment before scripts run.
        FORBID_TAGS: ["script", "template", "iframe", "object", "embed", "base", "meta", "link"],
        // Keep form layout inside the inert root. The iframe sandbox and CSP
        // disable submission in both phases; previews also omit destinations.
        FORBID_ATTR: ["action", "formaction"],
      });
  // Chunks inside an unfinished script can all sanitize to the same visible frame.
  if (!finalized && markup === previousPreview) return;
  applyHTML(root, markup);
  if (!finalized) {
    // Until the author's CSS arrives an unsized SVG takes the full row width.
    // Give icon-sized viewBoxes intrinsic dimensions only in the inert preview.
    // Author CSS takes precedence and the final morph restores the original SVG.
    for (const svg of root.querySelectorAll<SVGSVGElement>("svg[viewBox]:not([width]):not([height])")) {
      const box = svg.viewBox.baseVal;
      if (box.width > 0 && box.height > 0 && Math.max(box.width, box.height) <= 64)
        svg.setAttribute("width", String(box.width));
    }
  }
  previousPreview = finalized ? undefined : markup;
  sizeCalculatorResults(root, finalized);
  if (finalized) {
    // Release the host's preview limit with the first *final* measurement,
    // even if the style rules already produced the same height while streaming.
    previousSize = undefined;
    reportedHeight = 0;
    void runScripts(root).then(() => {
      if (!reportedError) root.inert = false;
    }, reportScriptError);
  }
  measure();
});

function openAnchor(event: MouseEvent) {
  if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
  const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!anchor) return;
  const href = anchor.getAttribute("href")?.trim();
  if (!href || href.startsWith("#")) return;
  event.preventDefault();
  if (
    !root?.inert &&
    finalized &&
    event.isTrusted &&
    navigator.userActivation.isActive &&
    !anchor.hasAttribute("download") &&
    /^https?:\/\//i.test(href)
  )
    sendAction?.(href);
}

window.addEventListener("click", openAnchor);
window.addEventListener("auxclick", openAnchor);

// Pointer and keyboard events do not bubble out of a sandboxed frame.
function acknowledge(event: Event) {
  if (event.isTrusted) sendAction?.("interaction");
}
window.addEventListener("pointerdown", acknowledge, true);
window.addEventListener("keydown", acknowledge, true);
// Chromium keeps a native drag inside this sandboxed frame. Hand the original
// File to the host, which alone can determine where the user releases the mouse.
window.addEventListener(
  "dragstart",
  (event) => {
    if (!event.isTrusted || !finalized || root.inert || !sendAction) return;
    const image = widgetImageAt(event);
    const file = event.dataTransfer?.files[0];
    if (!(image instanceof HTMLImageElement) || !file?.type.startsWith("image/")) return;
    event.preventDefault();
    sendAction(file);
  },
  true,
);
window.addEventListener(
  "contextmenu",
  (event) => {
    if (!event.isTrusted || !sendAction) return;
    const target = widgetImageAt(event);
    if (!target) return;
    event.preventDefault();
    void widgetImagePng(target).then(
      (png) => sendAction?.(png, { transfer: [png] }),
      () => sendAction?.("image-error"),
    );
  },
  true,
);
