// Shared attachment and Markdown gallery layout follows ZCode 82a618d4 (Apache-2.0).
import { ChevronLeft, ChevronRight, Download, Minus, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { MarkdownPreview, type MarkdownServices } from "./MarkdownActions.tsx";

export function ImagePreviewDialog({
  items,
  initialIndex = 0,
  onClose,
  onDownloadImage,
  error,
  caption,
}: {
  items: { src?: string; alt: string }[];
  initialIndex?: number;
  onClose: () => void;
  onDownloadImage?: MarkdownServices["onDownloadImage"];
  error?: string;
  caption?: string;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [downloadError, setDownloadError] = useState("");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const imageRef = useRef<HTMLImageElement>(null);
  const pointer = useRef<{ x: number; y: number; pan: typeof pan } | undefined>(undefined);
  const item = items[index];
  if (!item) return null;
  function endDrag() {
    pointer.current = undefined;
  }
  function change(next: number) {
    setIndex(next);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setDownloadError("");
  }
  return (
    <MarkdownPreview title="图片预览" className="markdown-image-preview" hideTitle onClose={onClose}>
      <div className="markdown-image-preview-toolbar">
        {caption && (
          <span className="image-preview-caption" title={caption}>
            {caption}
          </span>
        )}
        {items.length > 1 && (
          <>
            <button
              type="button"
              className="markdown-action"
              aria-label="上一张图片"
              disabled={index === 0}
              onClick={() => change(index - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <span>
              {index + 1} / {items.length}
            </span>
            <button
              type="button"
              className="markdown-action"
              aria-label="下一张图片"
              disabled={index === items.length - 1}
              onClick={() => change(index + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </>
        )}
        <button
          type="button"
          className="markdown-action"
          aria-label="缩小"
          disabled={zoom <= 0.25}
          onClick={() => {
            setZoom((value) => Math.max(0.25, value - 0.25));
            setPan({ x: 0, y: 0 });
          }}
        >
          <Minus size={16} />
        </button>
        <button
          type="button"
          className="markdown-action"
          aria-label="放大"
          disabled={zoom >= 4}
          onClick={() => setZoom((value) => Math.min(4, value + 0.25))}
        >
          <Plus size={16} />
        </button>
        {item.src && (
          <a
            className="markdown-action"
            aria-label="下载图片"
            title="下载图片"
            href={item.src}
            download={item.alt || "image"}
            onClick={async (event) => {
              if (!onDownloadImage || !item.src) return;
              event.preventDefault();
              setDownloadError("");
              try {
                await onDownloadImage(item.src);
              } catch {
                setDownloadError("图片下载失败，请重试");
              }
            }}
          >
            <Download size={16} />
          </a>
        )}
      </div>
      {downloadError && (
        <p role="alert" className="run-error">
          {downloadError}
        </p>
      )}
      <div
        className="markdown-image-canvas"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if (event.target === event.currentTarget) {
            onClose();
            return;
          }
          event.currentTarget.setPointerCapture(event.pointerId);
          pointer.current = { x: event.clientX, y: event.clientY, pan };
        }}
        onPointerMove={(event) => {
          const start = pointer.current;
          const image = imageRef.current;
          if (!start || !image) return;
          const canvas = event.currentTarget;
          const maxX = Math.max(0, (image.clientWidth * zoom - canvas.clientWidth) / 2);
          const maxY = Math.max(0, (image.clientHeight * zoom - canvas.clientHeight) / 2);
          const x = Math.max(-maxX, Math.min(maxX, start.pan.x + event.clientX - start.x));
          const y = Math.max(-maxY, Math.min(maxY, start.pan.y + event.clientY - start.y));
          setPan((current) => (current.x === x && current.y === y ? current : { x, y }));
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {item.src ? (
          <img
            ref={imageRef}
            src={item.src}
            alt={item.alt}
            draggable={false}
            data-zpi-copy-image=""
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          />
        ) : (
          <span role="status">{error || "加载图片…"}</span>
        )}
      </div>
    </MarkdownPreview>
  );
}
