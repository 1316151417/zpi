// Adapted from ZCode (Apache-2.0); imports and host integration changed for ZPI.

import type { SlideHandle } from "@aiden0z/pptx-renderer";
import {
  buildPresentation,
  buildTextIndex,
  materializeSlideNodes,
  parseZipLazyMedia,
  RECOMMENDED_ZIP_LIMITS,
  renderSlide,
} from "@aiden0z/pptx-renderer/browser";
import { logRendererError } from "../error-log.ts";
import { buildPresentationPageElements } from "./element-model.ts";
import type {
  PresentationPageElement,
  PresentationPreviewDocument,
  PresentationPreviewEngine,
  PresentationRenderHandle,
  PresentationRenderOptions,
} from "./types.ts";

interface TextBodyLike {
  paragraphs: Array<{ runs: Array<{ text: string }> }>;
}

type PresentationLike = ReturnType<typeof buildPresentation>;

interface TextIndexEntryLike {
  slideIndex: number;
  nodeId: string;
  nodePath: string;
  textKind: "shape" | "table-cell";
  text: string;
  bounds: { x: number; y: number; w: number; h: number };
}

function readTextBody(textBody: TextBodyLike | undefined) {
  return textBody?.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join("\n")
    .trim();
}

class PptxRendererPreviewDocument implements PresentationPreviewDocument {
  readonly pageCount: number;
  readonly pageSize: { width: number; height: number };

  private readonly activeHandles = new Set<PresentationRenderHandle>();
  private readonly elementCache = new Map<number, readonly PresentationPageElement[]>();
  private disposed = false;

  private readonly presentation: PresentationLike;

  constructor(presentation: PresentationLike) {
    this.presentation = presentation;
    this.pageCount = presentation.slides.length;
    this.pageSize = {
      width: presentation.width,
      height: presentation.height,
    };
  }

  getPageElements(pageIndex: number) {
    if (this.disposed) {
      throw new Error("Presentation preview document has been disposed");
    }
    const cached = this.elementCache.get(pageIndex);
    if (cached) {
      return cached;
    }
    const slide = this.presentation.slides[pageIndex];
    if (!slide) {
      throw new RangeError(`Presentation page index is out of range: ${pageIndex}`);
    }
    materializeSlideNodes(this.presentation, slide);
    // 只为当前页建立 group 文本索引，避免显式选择一页时提前 materialize 整份演示文稿。
    const groupTextIndex = buildTextIndex(
      { ...this.presentation, slides: [slide] },
      {
        includeGroups: true,
        includeShapes: true,
        includeTables: false,
      },
    ) as TextIndexEntryLike[];
    const directNodeIds = new Set(slide.nodes.map((node) => node.id));
    const elements = buildPresentationPageElements({
      slideIndex: pageIndex,
      slidePart: slide.slidePath,
      nodes: slide.nodes.map((node) => ({
        id: node.id,
        name: node.name,
        nodeType: node.nodeType,
        position: node.position,
        size: node.size,
        ...(node.nodeType === "shape" ? { text: readTextBody(node.textBody) } : {}),
        ...(node.nodeType === "table"
          ? {
              columns: node.columns ?? [],
              rows: (node.rows ?? []).map((row) => ({
                height: row.height,
                cells: row.cells.map((cell) => ({
                  gridSpan: cell.gridSpan,
                  rowSpan: cell.rowSpan,
                  hMerge: cell.hMerge,
                  vMerge: cell.vMerge,
                  text: readTextBody(cell.textBody),
                })),
              })),
            }
          : {}),
      })),
      groupTextEntries: groupTextIndex
        .filter(
          (entry) =>
            entry.slideIndex === 0 &&
            entry.textKind === "shape" &&
            entry.nodePath.startsWith("slides/0/nodes/") &&
            !directNodeIds.has(entry.nodeId),
        )
        .map((entry) => ({
          nodeId: entry.nodeId,
          nodePath: entry.nodePath,
          text: entry.text,
          bounds: entry.bounds,
        })),
    });
    this.elementCache.set(pageIndex, elements);
    return elements;
  }

  renderPage(
    pageIndex: number,
    container: HTMLElement,
    options?: PresentationRenderOptions,
  ): PresentationRenderHandle {
    if (this.disposed) {
      throw new Error("Presentation preview document has been disposed");
    }

    const slide = this.presentation.slides[pageIndex];
    if (!slide) {
      throw new RangeError(`Presentation page index is out of range: ${pageIndex}`);
    }

    const upstreamHandle: SlideHandle = renderSlide(this.presentation, slide, {
      onNavigate: options?.onNavigate
        ? (target: { slideIndex?: number; url?: string }) =>
            options.onNavigate?.({
              pageIndex: target.slideIndex,
              url: target.url,
            })
        : undefined,
      onNodeError: options?.onNodeError,
    });
    let handleDisposed = false;
    const handle: PresentationRenderHandle = {
      ready: upstreamHandle.ready,
      dispose: () => {
        if (handleDisposed) {
          return;
        }
        handleDisposed = true;
        this.activeHandles.delete(handle);
        try {
          upstreamHandle.dispose();
        } catch (error) {
          logRendererError("pptx-dispose", error);
        }
        upstreamHandle.element.remove();
      },
    };
    try {
      container.append(upstreamHandle.element);
    } catch (error) {
      // The caller never received a handle to observe readiness or clean it up.
      void handle.ready.catch((reason) => logRendererError("pptx-node", reason));
      handle.dispose();
      throw error;
    }
    this.activeHandles.add(handle);
    return handle;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const handle of this.activeHandles) {
      handle.dispose();
    }
    this.activeHandles.clear();
    this.elementCache.clear();
  }
}

export const pptxRendererPreviewEngine: PresentationPreviewEngine = {
  async open(data) {
    const files = await parseZipLazyMedia(data, RECOMMENDED_ZIP_LIMITS);
    const presentation = buildPresentation(files, { lazySlides: true });
    return new PptxRendererPreviewDocument(presentation);
  },
};
