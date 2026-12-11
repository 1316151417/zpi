import * as Menu from "@radix-ui/react-dropdown-menu";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PreviewEditorButton } from "../src/renderer/PreviewEditorButton.tsx";
import { WorkspaceEditorSubmenu } from "../src/renderer/WorkspaceEditorSubmenu.tsx";
import type { Result } from "../src/shared/bridge.ts";
import type { EditorInfo } from "../src/shared/editors.ts";

const editors: EditorInfo[] = [
  { id: "vscode", name: "VS Code", iconDataUrl: "data:image/png;base64,code" },
  { id: "finder", name: "Finder", iconDataUrl: "data:image/png;base64,finder" },
  { id: "idea", name: "IntelliJ IDEA", iconDataUrl: "data:image/png;base64,idea" },
];
const getInstalledEditors = vi.fn<() => Promise<Result<EditorInfo[]>>>();
const openInEditor = vi.fn<() => Promise<Result<void>>>();
const fileAction = vi.fn<() => Promise<Result<void>>>();
const logError = vi.fn();
let root: Root;
let container: HTMLDivElement;

function query<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  expect(element, selector).not.toBeNull();
  return element as T;
}
const taskMenu = () => query<HTMLButtonElement>("button[aria-label=任务菜单]");
const trigger = () => query<HTMLElement>('[role="menuitem"][aria-haspopup="menu"]');
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
};
const key = async (target: EventTarget, value: string) => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
    // Roving focus defers movement so React can finish the current key event.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // FocusScope restores the trigger in a task after the closed content unmounts.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
async function render(path = "README.md") {
  await act(async () => {
    root.render(
      createElement(
        "div",
        null,
        createElement(
          Menu.Root,
          null,
          createElement(Menu.Trigger, { "aria-label": "任务菜单" }, "任务菜单"),
          createElement(
            Menu.Content,
            null,
            createElement(WorkspaceEditorSubmenu, { sessionId: "workspace-session" }),
          ),
        ),
        createElement(PreviewEditorButton, { sessionId: "preview-session", path }),
      ),
    );
  });
}
async function openTaskMenu() {
  await key(taskMenu(), "ArrowDown");
  await act(async () => window.dispatchEvent(new Event("storage")));
}
async function openApps() {
  await openTaskMenu();
  await key(trigger(), "ArrowRight");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getInstalledEditors.mockReset().mockResolvedValue({ ok: true, value: editors });
  openInEditor.mockReset().mockResolvedValue({ ok: true, value: undefined });
  fileAction.mockReset().mockResolvedValue({ ok: true, value: undefined });
  logError.mockReset();
  window.localStorage.clear();
  Object.defineProperty(window, "zpi", {
    configurable: true,
    value: { platform: "darwin", getInstalledEditors, openInEditor, fileAction, logError },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("lists other installed apps in a task submenu and returns focus to its trigger", async () => {
  await render();
  await openApps();
  expect(trigger().textContent).toBe("用其他应用打开");
  expect(items().map((item) => item.textContent)).toEqual(["VS Code", "IntelliJ IDEA"]);
  for (const item of items()) expect(item.firstElementChild?.tagName).toBe("IMG");
  expect(openInEditor).not.toHaveBeenCalled();
  await key(items()[0], "ArrowLeft");
  expect(items()).toHaveLength(0);
  expect(document.activeElement).toBe(trigger());
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

test("opens the task workspace with the selected app and remembers it when the menu reopens", async () => {
  await render();
  await openApps();
  await click(items()[1]);
  expect(openInEditor).toHaveBeenCalledExactlyOnceWith("workspace-session", ".", "idea");
  expect(window.localStorage.getItem("zpi-last-editor-id")).toBe("idea");
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await click(query('button[aria-label="使用默认程序打开"]'));
  expect(fileAction).toHaveBeenCalledExactlyOnceWith("preview-session", "README.md", "open");
  await openApps();
  expect(query('[role="menuitemradio"][aria-checked="true"]').textContent).toBe("IntelliJ IDEA");
  await click(items()[1]);
  expect(openInEditor).toHaveBeenCalledTimes(2);
});

test("disables the submenu when Finder is the only installed app", async () => {
  getInstalledEditors.mockResolvedValue({ ok: true, value: editors.filter((app) => app.id === "finder") });
  await render();
  await openTaskMenu();
  expect(trigger().getAttribute("aria-disabled")).toBe("true");
});

test.each(["README.md", "src/订单 #1.java"])(
  "preview opens %s with the system default even when VS Code is the stored project editor",
  async (path) => {
    window.localStorage.setItem("zpi-last-editor-id", "vscode");
    await render(path);
    const button = query<HTMLButtonElement>('button[aria-label="使用默认程序打开"]');
    expect(button.title).toBe("使用默认程序打开");
    await click(button);
    expect(fileAction).toHaveBeenCalledExactlyOnceWith("preview-session", path, "open");
    expect(openInEditor).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("zpi-last-editor-id")).toBe("vscode");
  },
);

test("preview opening does not depend on ZPI discovering an installed editor", async () => {
  getInstalledEditors.mockResolvedValue({ ok: true, value: [] });
  await render();
  const button = query<HTMLButtonElement>('button[aria-label="使用默认程序打开"]');
  expect(button.disabled).toBe(false);
  await click(button);
  expect(openInEditor).not.toHaveBeenCalled();
  expect(fileAction).toHaveBeenCalledExactlyOnceWith("preview-session", "README.md", "open");
});

test("preview opening is disabled without a file path", async () => {
  await render("");
  const button = query<HTMLButtonElement>('button[aria-label="使用默认程序打开"]');
  expect(button.disabled).toBe(true);
  await click(button);
  expect(fileAction).not.toHaveBeenCalled();
});

test("default preview opening failures reach the existing error log", async () => {
  window.localStorage.setItem("zpi-last-editor-id", "vscode");
  fileAction.mockResolvedValue({ ok: false, error: { code: "storage", message: "Editor unavailable" } });
  await render();
  await click(query('button[aria-label="使用默认程序打开"]'));
  expect(logError).toHaveBeenCalledWith(
    expect.objectContaining({
      source: "open-default-file",
      message: expect.stringContaining("Editor unavailable"),
    }),
  );
});

test("keyboard navigation selects with Enter and outside dismissal never opens an application", async () => {
  await render();
  await openApps();
  expect(document.activeElement).toBe(items()[0]);
  await key(items()[0], "Enter");
  expect(openInEditor).toHaveBeenCalledExactlyOnceWith("workspace-session", ".", "vscode");
  await openApps();
  // Radix installs its outside pointer listener on the next task.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await act(async () => {
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  });
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(openInEditor).toHaveBeenCalledTimes(1);
});

test("asynchronous discovery preserves the stored preference without opening anything", async () => {
  let resolve!: (value: Result<EditorInfo[]>) => void;
  getInstalledEditors.mockReturnValue(new Promise((done) => (resolve = done)));
  window.localStorage.setItem("zpi-last-editor-id", "idea");
  await render();
  await openTaskMenu();
  expect(trigger().getAttribute("aria-disabled")).toBe("true");
  await act(async () => resolve({ ok: true, value: editors }));
  await key(trigger(), "ArrowRight");
  expect(query('[role="menuitemradio"][aria-checked="true"]').textContent).toBe("IntelliJ IDEA");
  expect(openInEditor).not.toHaveBeenCalled();
});

test("an unavailable preference falls back without overwriting it and open errors reach the existing log", async () => {
  window.localStorage.setItem("zpi-last-editor-id", "missing-editor");
  openInEditor.mockResolvedValue({
    ok: false,
    error: { code: "configuration", message: "Editor unavailable" },
  });
  await render();
  await openApps();
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')).toBeNull();
  expect(window.localStorage.getItem("zpi-last-editor-id")).toBe("missing-editor");
  await click(items()[0]);
  expect(logError).toHaveBeenCalledWith(
    expect.objectContaining({
      source: "open-in-editor",
      message: expect.stringContaining("Editor unavailable"),
    }),
  );
});
