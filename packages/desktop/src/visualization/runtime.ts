import DOMPurify from "dompurify";
import { applyHTML, runScripts } from "./morph.ts";

const root = document.getElementById("zpi-widget-root");
if (!root) throw new Error("Missing visualization root");

let finalized = false;
let previousHeight = 0;
const measure = () => {
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (height === previousHeight) return;
  previousHeight = height;
  parent.postMessage({ type: "zpi:widget:height", height }, "*");
};
new ResizeObserver(measure).observe(root);

window.addEventListener("message", (event) => {
  if (event.source !== parent || event.data?.type !== "zpi:widget:update") return;
  const { html, final, theme } = event.data;
  document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
  if (finalized || typeof html !== "string" || html.length > 256 * 1024) return;
  if (final === true) {
    finalized = true;
    applyHTML(root, html);
    void runScripts(root).catch(() => {
      parent.postMessage({ type: "zpi:widget:error" }, "*");
    });
  } else {
    // Morph only inert markup until the tool's durable success result arrives.
    applyHTML(
      root,
      DOMPurify.sanitize(html, {
        FORCE_BODY: true,
        FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "base", "meta", "link"],
      }),
    );
  }
  measure();
});
