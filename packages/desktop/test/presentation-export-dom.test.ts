import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { logRendererError } from "../src/renderer/error-log.ts";
import PptxPreview from "../src/renderer/PptxPreview.tsx";
import { pptxRendererPreviewEngine } from "../src/renderer/presentation/pptx-engine.ts";
import { renderPresentationToPrintHost } from "../src/renderer/presentation/print-export.ts";

vi.mock("../src/renderer/error-log.ts", () => ({ logRendererError: vi.fn() }));
vi.mock("../src/renderer/pane-store.ts", () => ({ openWebLink: vi.fn(), paneTask: vi.fn() }));
vi.mock("../src/renderer/store.ts", () => ({ addConversationSelection: vi.fn() }));
vi.mock("@aiden0z/pptx-renderer/browser", () => ({
  RECOMMENDED_ZIP_LIMITS: {},
  parseZipLazyMedia: async (data: ArrayBuffer) => new Uint8Array(data)[0],
  buildPresentation: (id: number) => ({ width: 960, height: 540, slides: [{ id }] }),
  renderSlide: (_: unknown, slide: { id: number }) => {
    const element = document.createElement("span");
    element.textContent = `Slide ${slide.id}`;
    return { ready: Promise.resolve(), element, dispose: vi.fn() };
  },
}));

let root: Root;
let container: HTMLDivElement;
const print = vi.fn();
const save = vi.fn();
const printHost = () => document.querySelector("[data-zcode-pptx-print-host]");
function exportButton() {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="导出 PDF"]');
  if (!button) throw new Error("Missing PDF export button");
  return button;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "zpi", {
    configurable: true,
    value: { printPageToPdf: print, savePreviewPdf: save },
  });
  save.mockResolvedValue({ ok: true, value: { canceled: false } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("releases every print page and stylesheet when a failed render also fails to dispose", async () => {
  const renderError = new Error("slide failed");
  const cleanupError = new Error("cleanup failed");
  const first = vi.fn();
  const last = vi.fn(() => {
    throw cleanupError;
  });
  const printing = renderPresentationToPrintHost(
    {
      pageCount: 2,
      pageSize: { width: 960, height: 540 },
      getPageElements: () => [],
      renderPage: (index) =>
        index === 0
          ? { ready: Promise.resolve(), dispose: first }
          : { ready: Promise.reject(renderError), dispose: last },
      dispose: vi.fn(),
    },
    document,
    "session",
  );
  await expect(printing).rejects.toBe(renderError);
  expect(logRendererError).toHaveBeenCalledWith("pptx-dispose", cleanupError);
  expect(last).toHaveBeenCalledOnce();
  expect(first).toHaveBeenCalledOnce();
  expect(printHost()).toBeNull();
  expect(document.querySelector("[data-zcode-pptx-print-style]")).toBeNull();
});

test("cancels the print image deadline once decoding finishes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  const host = await renderPresentationToPrintHost(
    {
      pageCount: 1,
      pageSize: { width: 960, height: 540 },
      getPageElements: () => [],
      renderPage: (_, page) => {
        const image = document.createElement("img");
        image.decode = async () => {};
        page.append(image);
        return { ready: Promise.resolve(), dispose: vi.fn() };
      },
      dispose: vi.fn(),
    },
    document,
    "session",
  );
  host.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

async function show(id: number) {
  const open = vi.spyOn(pptxRendererPreviewEngine, "open");
  const preview = { path: `file-${id}.pptx`, bytes: Uint8Array.of(id) };
  await act(async () => root.render(createElement(PptxPreview, { sessionId: "session", preview })));
  await act(async () => vi.dynamicImportSettled());
  expect(container.querySelector(".pptx-page-frame")?.textContent).toBe(`Slide ${id}`);
  const result = open.mock.settledResults.at(-1);
  if (result?.type !== "fulfilled") throw new Error("Presentation did not open");
  return vi.spyOn(result.value, "dispose");
}

test.each(["switch", "close"])(
  "keeps print slides alive across preview %s until printing settles",
  async (action) => {
    const pending = Promise.withResolvers<unknown>();
    print.mockReturnValueOnce(pending.promise);
    const dispose = await show(1);
    await act(async () => exportButton().click());
    try {
      await vi.waitFor(() => expect(print).toHaveBeenCalledWith("session"));
      expect(printHost()?.textContent).toBe("Slide 1");
      if (action === "switch") await show(2);
      else await act(async () => root.render(null));
      expect(printHost()?.textContent).toBe("Slide 1");
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      await act(async () => pending.resolve({ ok: true, value: Uint8Array.of(1) }));
    }
    expect(save).toHaveBeenCalledWith(Uint8Array.of(1), "file-1.pdf");
    expect(dispose).toHaveBeenCalledOnce();
    expect(printHost()).toBeNull();
    expect(document.querySelector("[data-zcode-pptx-print-style]")).toBeNull();
    if (action === "switch") expect(exportButton().disabled).toBe(false);
  },
);

test("reports a late print failure without showing it on a different presentation", async () => {
  const pending = Promise.withResolvers<unknown>();
  print.mockReturnValueOnce(pending.promise);
  const dispose = await show(1);
  await act(async () => exportButton().click());
  const failure = new Error("print failed");
  try {
    await vi.waitFor(() => expect(print).toHaveBeenCalledOnce());
    await show(2);
  } finally {
    await act(async () => pending.reject(failure));
  }
  expect(logRendererError).toHaveBeenCalledWith("pptx-export", failure);
  expect(dispose).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(exportButton().disabled).toBe(false);
  print.mockRejectedValueOnce(failure);
  await act(async () => exportButton().click());
  await act(async () => vi.waitFor(() => expect(print).toHaveBeenCalledTimes(2)));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("导出 PDF 失败。");
});
