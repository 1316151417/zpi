// Adapted from ZCode 82a618d4 (Apache-2.0). See packages/desktop/NOTICE.
import { CircleMinus, CirclePlus, X } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type DiagramPoint,
  type DiagramViewportTransform,
  fitDiagramToViewport,
  panDiagram,
  zoomDiagramAtPoint,
} from "./diagram-viewport.ts";

const ZOOM_IN = 1.18;
const ZOOM_OUT = 0.85;

type Gesture = {
  center: DiagramPoint;
  distance?: number;
  transform: DiagramViewportTransform;
};

function measurePinch(pointers: Map<number, DiagramPoint>) {
  const [first, second] = pointers.values();
  if (!first || !second) return;
  return {
    center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
    distance: Math.hypot(first.x - second.x, first.y - second.y),
  };
}

function getViewportPoint(container: HTMLDivElement, clientX: number, clientY: number): DiagramPoint {
  const rect = container.getBoundingClientRect();
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

export function DiagramPreviewDialog({ svg, onClose }: { svg: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, DiagramPoint>());
  const gesture = useRef<Gesture | null>(null);
  const [transform, setTransform] = useState<DiagramViewportTransform>({
    scale: 1,
    translateX: 0,
    translateY: 0,
  });

  const centerDiagram = useCallback((mode: "fit" | "reset" = "fit") => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    const root = content?.querySelector("svg");
    if (!viewport || !content || !root) return;
    const viewBox = root.viewBox.baseVal;
    const width = viewBox.width || root.width.baseVal.value || root.clientWidth;
    const height = viewBox.height || root.height.baseVal.value || root.clientHeight;
    if (!width || !height) return;
    content.style.width = `${width}px`;
    content.style.height = `${height}px`;
    Object.assign(root.style, { width: "100%", height: "100%", maxWidth: "none" });
    // Root getBBox includes nested group translations in the SVG coordinate system.
    let bounds = { x: viewBox.x, y: viewBox.y, width, height };
    try {
      const box = root.getBBox();
      if (box.width > 0 && box.height > 0) bounds = box;
    } catch {
      /* Fall back to the viewBox during layout. */
    }
    const { width: viewportWidth, height: viewportHeight } = viewport.getBoundingClientRect();
    setTransform(
      fitDiagramToViewport({
        mode,
        diagramX: bounds.x - viewBox.x,
        diagramY: bounds.y - viewBox.y,
        diagramWidth: bounds.width,
        diagramHeight: bounds.height,
        viewportWidth,
        viewportHeight,
      }),
    );
  }, []);

  useLayoutEffect(() => {
    const el = dialog.current;
    const viewport = viewportRef.current;
    if (!el || !viewport) return;
    el.showModal();
    const fit = () => centerDiagram();
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey) {
        const point = getViewportPoint(viewport, event.clientX, event.clientY);
        const factor = Math.exp(-event.deltaY * 0.01);
        setTransform((current) => zoomDiagramAtPoint(current, point, current.scale * factor));
      } else {
        const delta = { x: -event.deltaX, y: -event.deltaY };
        setTransform((current) => panDiagram(current, delta));
      }
    };
    window.addEventListener("resize", fit);
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => {
      window.removeEventListener("resize", fit);
      viewport.removeEventListener("wheel", wheel);
      el.close();
    };
  }, [centerDiagram]);

  // Refit after React replaces the sanitized SVG, without closing the modal.
  useLayoutEffect(() => {
    if (svg) centerDiagram();
  }, [svg, centerDiagram]);

  function zoom(factor: number, absolute = false) {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const center = { x: rect.width / 2, y: rect.height / 2 };
    setTransform((current) =>
      zoomDiagramAtPoint(current, center, absolute ? factor : current.scale * factor),
    );
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const center = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, center);
    gesture.current = { transform, ...(measurePinch(pointers.current) ?? { center }) };
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const start = gesture.current;
    if (!start || !pointers.current.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    let center = point;
    let next = start.transform;
    if (start.distance !== undefined) {
      const pinch = measurePinch(pointers.current);
      if (!pinch) return;
      center = pinch.center;
      const factor = start.distance > 0 ? pinch.distance / start.distance : 1;
      const anchor = getViewportPoint(event.currentTarget, center.x, center.y);
      next = zoomDiagramAtPoint(next, anchor, next.scale * factor);
    }
    setTransform(panDiagram(next, { x: center.x - start.center.x, y: center.y - start.center.y }));
  }

  function handlePointerEnd(event: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(event.pointerId);
    gesture.current = null;
  }

  return (
    <dialog
      ref={dialog}
      className="mermaid-preview"
      aria-label="图表预览"
      data-find-ignore
      onCancel={onClose}
      onKeyDown={(event) => {
        if (event.key === "+" || event.key === "=" || event.key === "-") {
          event.preventDefault();
          zoom(event.key === "-" ? ZOOM_OUT : ZOOM_IN);
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mermaid-toolbar">
        <span>Mermaid 图表</span>
        <button type="button" aria-label="缩小" title="缩小" onClick={() => zoom(ZOOM_OUT)}>
          <CircleMinus size={14} />
        </button>
        <select
          aria-label="缩放比例"
          value=""
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value === "fit" || value === "reset") centerDiagram(value);
            else zoom(Number(value), true);
          }}
        >
          <option hidden value="">
            {Math.round(transform.scale * 100)}%
          </option>
          {[0.5, 1, 2].map((scale) => (
            <option key={scale} value={scale}>
              {scale * 100}%
            </option>
          ))}
          <option value="fit">适应窗口</option>
          <option value="reset">重置缩放</option>
        </select>
        <button type="button" aria-label="放大" title="放大" onClick={() => zoom(ZOOM_IN)}>
          <CirclePlus size={14} />
        </button>
        <button type="button" aria-label="关闭图表预览" title="关闭图表预览" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div
        ref={viewportRef}
        className="mermaid-viewport"
        onPointerCancel={handlePointerEnd}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
      >
        <div
          ref={contentRef}
          role="img"
          aria-label="Mermaid 图表预览"
          style={{
            transform: `translate(${transform.translateX}px, ${transform.translateY}px) scale(${transform.scale})`,
          }}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Reuse the strict-mode sanitized Mermaid SVG.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </dialog>
  );
}
