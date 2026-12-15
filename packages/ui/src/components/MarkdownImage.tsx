import { Image as ImageIcon, ImageOff } from "lucide-react";
import type { ComponentProps } from "react";
import { useEffect, useState } from "react";
import type { ExtraProps } from "streamdown";
import { resolveLinkTarget } from "../link-target.ts";
import { endImageDrag, startImageDrag } from "./attachment-drag.ts";
import { ImagePreviewDialog } from "./ImagePreviewDialog.tsx";
import { useMarkdown } from "./MarkdownActions.tsx";

export function MarkdownImage({ src, alt = "图片预览", node }: ComponentProps<"img"> & ExtraProps) {
  const { onImage, onDownloadImage, workspace } = useMarkdown();
  const original = node?.properties?.dataZpiTarget;
  const target = typeof original === "string" ? original : typeof src === "string" ? src : "";
  const resolved = resolveLinkTarget(target, workspace);
  const path = resolved?.kind === "file" ? resolved.path : undefined;
  const relative = resolved?.kind === "file" && resolved.relative;
  const [local, setLocal] = useState<{ path: string; src?: string; failed?: boolean }>();
  const [status, setStatus] = useState<{ src: string; failed?: boolean }>();
  const [preview, setPreview] = useState<{ items: { src: string; alt: string }[]; index: number }>();
  useEffect(() => {
    if (!path || !onImage) return;
    let active = true;
    void onImage(path, { relative }).then(
      (src) => {
        if (active) setLocal({ path, src });
      },
      () => {
        if (active) setLocal({ path, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [target, path, relative, onImage]);
  const display = path
    ? local?.path === path
      ? local.src
      : undefined
    : resolved?.kind === "web" || /^data:image\//i.test(target)
      ? target
      : undefined;
  const failed = Boolean(
    (!resolved && !/^data:image\//i.test(target)) ||
      (path && ((local?.path === path && local.failed) || !onImage)) ||
      (status?.src === display && status?.failed),
  );
  const loaded = Boolean(display && status?.src === display && !status?.failed);
  if (!target) return null;
  return (
    <>
      <button
        type="button"
        className={`markdown-image-trigger ${loaded ? "" : "pending"}`}
        data-markdown-image-trigger=""
        aria-label={failed ? "图片无法显示" : "打开图片预览"}
        disabled={!loaded}
        onClick={(event) => {
          const group = event.currentTarget.closest(".markdown-image-gallery") ?? event.currentTarget;
          const items = Array.from(group.querySelectorAll<HTMLImageElement>("img"))
            .filter((image) => image.complete && image.naturalWidth)
            .map((image) => ({ src: image.src, alt: image.alt }));
          setPreview({
            items,
            index: Math.max(
              0,
              items.findIndex((item) => item.src === display),
            ),
          });
        }}
      >
        {!loaded && (
          <span role="status">
            <span className="sr-only">{failed ? "图片无法显示" : "正在加载图片"}</span>
            {failed ? <ImageOff size={24} /> : <ImageIcon size={24} />}
          </span>
        )}
        {display && !failed && (
          <img
            key={display}
            src={display}
            alt={alt}
            loading="lazy"
            onDragStart={(event) => startImageDrag(event, path?.split("/").at(-1))}
            onDragEnd={endImageDrag}
            data-streamdown="image"
            data-zpi-copy-image=""
            onLoad={() => setStatus({ src: display })}
            onError={() => setStatus({ src: display, failed: true })}
          />
        )}
      </button>
      {preview && (
        <ImagePreviewDialog
          items={preview.items}
          initialIndex={preview.index}
          onDownloadImage={onDownloadImage}
          onClose={() => setPreview(undefined)}
        />
      )}
    </>
  );
}
