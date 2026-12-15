import type { VisualizationAction } from "@zpi-dev/ui";
import DOMPurify from "dompurify";
import { widgetImageAt, widgetImagePng } from "./image.ts";
import { applyHTML, runScripts } from "./morph.ts";

const root = document.getElementById("widget");
const components = document.querySelector<HTMLTemplateElement>("#zpi-components");
if (!components) throw new Error("Missing visualization components");
const helpers = document.createElement("div");
helpers.hidden = true;
helpers.innerHTML = components.innerHTML;
components.replaceWith(helpers);
if (!root) throw new Error("Missing visualization root");

let finalized = false;
let previousPreview: string | undefined;
let sendAction: ((action: VisualizationAction, options?: StructuredSerializeOptions) => void) | undefined;
let previousSize: { height: number; viewport: number; width: number } | undefined;
let reportedHeight = 0;
const measure = () => {
  if (!root.hasChildNodes()) return;
  const height = Math.ceil(document.body.getBoundingClientRect().height);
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
new ResizeObserver(measure).observe(document.body);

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
  // Register the calendar before any fragment script assigns its events.
  const calendar = finalized && /\bviz-calendar\b/i.test(html) ? '<script src="/calendar.js"></script>' : "";
  applyHTML(root, calendar + markup);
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
  if (finalized) {
    // Release the host's preview limit with the first *final* measurement,
    // even if the style rules already produced the same height while streaming.
    previousSize = undefined;
    reportedHeight = 0;
    // Initialize shared controls once, after the fragment has populated its DOM.
    void runScripts(root)
      .then(() => runScripts(helpers))
      .then(() => {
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

// A native drag can't reach the composer across the sandbox boundary. Keep
// the latest pointer position because dragstart reports the original press.
let pointer: { id: number; x: number; y: number } | undefined;
let dragged = false;
window.addEventListener(
  "pointerdown",
  (event) => {
    if (!event.isTrusted || !event.isPrimary) return;
    dragged = false;
    pointer =
      event.button === 0 && widgetImageAt(event) instanceof HTMLImageElement
        ? { id: event.pointerId, x: event.clientX, y: event.clientY }
        : undefined;
  },
  true,
);
window.addEventListener(
  "dragstart",
  (event) => {
    if (!event.isTrusted || !finalized || root.inert || !sendAction || !pointer) return;
    const image = widgetImageAt(event);
    const file = event.dataTransfer?.files[0];
    if (!(image instanceof HTMLImageElement) || !file?.type.startsWith("image/")) return;
    event.preventDefault();
    dragged = true;
    sendAction({ type: "dragstart", file, x: pointer.x, y: pointer.y });
  },
  true,
);
// Electron can keep sending the gesture to the pressed frame even when the
// pointer has crossed its bounds. Only forward real events for that gesture.
function trackImagePointer(event: PointerEvent) {
  if (!event.isTrusted || pointer?.id !== event.pointerId) return;
  const { clientX: x, clientY: y } = event;
  if (event.type === "pointermove" && event.buttons & 1) {
    pointer.x = x;
    pointer.y = y;
    if (dragged) sendAction?.({ type: "dragmove", x, y });
    return;
  }
  pointer = undefined;
  if (!dragged) return;
  if (event.type === "pointerup" && event.button === 0) sendAction?.({ type: "drop", x, y });
  else sendAction?.({ type: "dragcancel" });
}
window.addEventListener("pointermove", trackImagePointer, true);
window.addEventListener("pointerup", trackImagePointer, true);
window.addEventListener("pointercancel", trackImagePointer, true);
window.addEventListener(
  "click",
  (event) => {
    // Releasing a drag inside a zoom button must not also activate the button.
    if (!dragged || !event.isTrusted || !event.detail) return;
    dragged = false;
    event.preventDefault();
    event.stopImmediatePropagation();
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
