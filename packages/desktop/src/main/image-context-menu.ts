import { type BrowserWindow, ipcMain, Menu } from "electron";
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
}
