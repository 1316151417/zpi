// Adapted from Michaelliv/pi-generative-ui d1abf2c, runtime/morph.ts (MIT).
import morphdom from "morphdom";

// Only the exact versions supplied with the skill resolve locally. CSP stays offline.
const bundledScripts = new Map([
  ["https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js", "/d3-7.9.0.min.js"],
  [
    "https://unpkg.com/@floating-ui/core@1.7.3/dist/floating-ui.core.umd.min.js",
    "/floating-ui-core-1.7.3.min.js",
  ],
  [
    "https://unpkg.com/@floating-ui/dom@1.7.4/dist/floating-ui.dom.umd.min.js",
    "/floating-ui-dom-1.7.4.min.js",
  ],
  ["https://unpkg.com/lucide@1.17.0/dist/umd/lucide.js", "/lucide-1.17.0.js"],
]);

/**
 * Apply an HTML fragment to a root element by morphing — preserves DOM
 * identity across updates (no script re-execution, no focus/scroll loss).
 *
 * Scripts inside the fragment are inert until `runScripts()` is called,
 * which clones each <script> in #root into a fresh element so the browser
 * actually executes it. Call once on the final chunk only.
 */

export function applyHTML(root: HTMLElement, html: string): void {
  const next = root.cloneNode(false) as HTMLElement;
  next.innerHTML = html;

  morphdom(root, next, {
    onBeforeElUpdated: (from, to) => !from.isEqualNode(to),
  });
}

/**
 * Activate scripts in document order. Wait for external dependencies such as
 * D3 before inserting the next script. Inline modules run on the browser's
 * module queue and do not fire a load event.
 */
export async function runScripts(root: HTMLElement): Promise<void> {
  for (const old of root.querySelectorAll("script")) {
    // An earlier script can remove a later one before its turn.
    if (!root.contains(old)) continue;
    const s = document.createElement("script");
    for (const attr of old.attributes) s.setAttribute(attr.name, attr.value);
    const local = bundledScripts.get(s.src);
    if (local) s.src = local;
    // Chromium skips classic nomodule fallbacks without dispatching load or error.
    if (s.noModule && s.type.trim().toLowerCase() !== "module") continue;
    if (!s.src) {
      s.textContent = old.textContent;
      old.replaceWith(s);
      continue;
    }
    const loaded = new Promise<void>((resolve, reject) => {
      s.addEventListener("load", () => resolve(), { once: true });
      s.addEventListener("error", () => reject(new Error(`Failed to load ${s.src}`)), { once: true });
    });
    old.replaceWith(s);
    await loaded;
  }
}
