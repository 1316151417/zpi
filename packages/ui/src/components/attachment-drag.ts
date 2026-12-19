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
