import { type BrowserWindow, clipboard, ipcMain, Menu, nativeImage } from "electron";
import { widgetImageMaxBytes, widgetImageMaxPixels } from "../shared/visualization.ts";

// Widgets have no preload. The widget runtime renders the target to PNG so we
// can copy its original pixels even if the card moves while the menu is open.
function widgetImage(bytes: unknown) {
  const invalid = () => new Error("invalid_input: 无效的可视化图片");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 24 || bytes.byteLength > widgetImageMaxBytes)
    throw invalid();
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (png.readBigUInt64BE() !== 0x89504e470d0a1a0an || png.toString("latin1", 12, 16) !== "IHDR")
    throw invalid();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height || width * height > widgetImageMaxPixels) throw invalid();
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) throw invalid();
  return image;
}

export function installImageContextMenu(window: BrowserWindow) {
  const contents = window.webContents;
  const showImageMenu = (copy: () => void) => {
    Menu.buildFromTemplate([
      {
        label: "复制图片",
        click: () => {
          if (!contents.isDestroyed()) copy();
        },
      },
    ]).popup({ window });
  };
  ipcMain.on("zpi:image-context-menu", (event, x: number, y: number) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return;
    const [width, height] = window.getContentSize();
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) return;
    showImageMenu(() => contents.copyImageAt(x, y));
  });
  return (bytes: unknown) => {
    const image = widgetImage(bytes);
    showImageMenu(() => clipboard.writeImage(image));
  };
}
