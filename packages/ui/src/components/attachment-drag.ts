import type { DragEvent } from "react";

const imageDragType = "application/x-zpi-image";
// Chromium exposes the original image File at dragstart, but keeps only the URI and HTML
// on an in-window drop. Pass a token through the drag instead of serializing the image again.
let draggedImage: { token: string; file: File } | undefined;

function imageFile(file: File, name?: string) {
  const filename = name || (file.name.includes(".") ? file.name : file.type.replace("/", ".") || file.name);
  return new File([file], filename, { type: file.type });
}

export function startImageDrag(event: DragEvent<HTMLImageElement>, name?: string) {
  const file = event.dataTransfer.files[0];
  if (!file) {
    event.preventDefault();
    return;
  }
  const token = crypto.randomUUID();
  draggedImage = { token, file: imageFile(file, name) };
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData(imageDragType, token);
}

export function endImageDrag() {
  draggedImage = undefined;
}

// A widget lives in a separate document. Cover it during the drag so pointer
// events reach the host even when the user releases over another iframe.
export function startWidgetImageDrag(file: File) {
  const controller = new AbortController();
  const { signal } = controller;
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(imageFile(file));
  const layer = document.createElement("div");
  layer.className = "widget-image-drag";
  layer.tabIndex = -1;
  const preview = new Image();
  preview.hidden = true;
  preview.src = URL.createObjectURL(file);
  layer.append(preview);
  document.body.append(layer);
  layer.focus({ preventScroll: true });

  let target: Element | null = null;
  const dispatch = (type: string) =>
    target?.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  const cancel = () => controller.abort();
  signal.addEventListener(
    "abort",
    () => {
      dispatch("dragleave");
      layer.remove();
      URL.revokeObjectURL(preview.src);
    },
    { once: true },
  );

  const track = (event: PointerEvent) => {
    if (!event.isTrusted || !event.isPrimary) return;
    const released = event.type === "pointerup";
    if (released ? event.button !== 0 : !(event.buttons & 1)) return cancel();
    const { clientX: x, clientY: y } = event;
    const below = document.elementsFromPoint(x, y).find((element) => element !== layer);
    const next = below?.closest("fieldset.composer") ?? null;
    if (next !== target) {
      dispatch("dragleave");
      target = next;
      dispatch("dragenter");
    }
    if (released) {
      dispatch("drop");
      target = null;
      return cancel();
    }
    preview.hidden = false;
    preview.style.transform = `translate(${x + 8}px, ${y + 8}px)`;
  };
  window.addEventListener("pointermove", track, { signal, capture: true });
  window.addEventListener("pointerup", track, { signal, capture: true });
  window.addEventListener("pointercancel", cancel, { signal });
  window.addEventListener("pointerdown", cancel, { signal, capture: true });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    },
    { signal, capture: true },
  );
  return controller;
}

export function hasAttachmentDrag(data: DataTransfer) {
  return (
    data.types.includes(imageDragType) ||
    data.types.includes("Files") ||
    Array.from(data.items).some((item) => item.kind === "file")
  );
}

export function droppedFiles(data: DataTransfer): File[] {
  if (draggedImage && data.getData(imageDragType) === draggedImage.token) {
    const { file } = draggedImage;
    endImageDrag();
    return [file];
  }
  return data.files.length ? Array.from(data.files) : filesFromItems(data.items);
}

export function filesFromItems(items: DataTransferItemList): File[] {
  return Array.from(items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}
