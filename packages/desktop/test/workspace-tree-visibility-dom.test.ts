import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { FileManagerPane } from "../src/renderer/FileManagerPane.tsx";
import { type FilePaneTab, usePane } from "../src/renderer/pane-store.ts";
import { RightPane } from "../src/renderer/RightPane.tsx";
import type { WorkspaceDirectoryEntry } from "../src/shared/workspace-files.ts";

vi.mock("react-resizable-panels", () => {
  const panel = ({ children }: { children: ReactNode }) => children;
  return {
    Group: panel,
    Panel: panel,
    Separator: () => null,
    useDefaultLayout: () => ({}),
    usePanelRef: () => ({ current: null }),
  };
});
vi.mock("../src/renderer/FilePane.tsx", () => ({ FilePane: () => null }));
vi.mock("../src/renderer/FileDiffPane.tsx", () => ({ FileDiffPane: () => null }));
vi.mock("../src/renderer/TerminalPane.tsx", () => ({ TerminalPane: () => null }));
vi.mock("../src/renderer/PaneTabs.tsx", () => ({ PaneTabs: () => null }));
vi.mock("../src/renderer/PaneTabOverview.tsx", () => ({ PaneTabOverview: () => null }));
vi.mock("../src/renderer/use-workspace.ts", () => ({ useWorkspace: () => undefined }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 28,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 28, size: 28 })),
    scrollToIndex: () => {},
    measureElement: () => {},
  }),
}));

const tabs: FilePaneTab[] = ["one", "two", "three"].map((id) => ({
  id,
  sessionId: id,
  type: "file-manager",
  workspaceName: "project",
  title: "files",
  cwd: id === "three" ? "/other" : "/repo",
}));
const read = vi.fn();
const git = vi.fn();
const watch = vi.fn();
const search = vi.fn();
const cancelSearch = vi.fn();
const registrations = new Map<string, string>();
const listeners = new Map<string, (event: { dirPath: string }) => void>();
let root: Root;
let container: HTMLDivElement;

async function show(active?: string) {
  await act(async () =>
    root.render(
      tabs.map((tab) => createElement(FileManagerPane, { key: tab.id, tab, visible: tab.id === active })),
    ),
  );
}
function emitChange(dirPath: string) {
  for (const [id, path] of registrations) if (path === dirPath) listeners.get(id)?.({ dirPath });
}
function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const item = container.querySelector<T>(selector);
  if (!item) throw new Error(`Missing file manager element ${selector}`);
  return item;
}
function counts() {
  return {
    read: read.mock.calls.length,
    git: git.mock.calls.length,
    watch: watch.mock.calls.length,
    active: [...registrations.values()].sort(),
    listeners: listeners.size,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.useFakeTimers();
  let nextId = 0;
  read.mockReset().mockResolvedValue({ ok: true, value: [] });
  git.mockReset().mockResolvedValue({
    ok: true,
    value: {
      summary: { isGitAvailable: true, isRepository: false },
      stagedChanges: [],
      unstagedChanges: [],
    },
  });
  watch.mockReset().mockImplementation(async (_sessionId: string, path: string) => {
    const id = String(++nextId);
    registrations.set(id, path);
    return { ok: true, value: { id } };
  });
  search
    .mockReset()
    .mockResolvedValue({ ok: true, value: { entries: [], truncated: false, incomplete: false } });
  cancelSearch.mockReset().mockResolvedValue({ ok: true, value: undefined });
  Object.defineProperty(window, "zpi", {
    configurable: true,
    value: {
      platform: "darwin",
      setVisibleSideChat: async () => ({ ok: true, value: undefined }),
      getInstalledEditors: async () => ({ ok: true, value: [] }),
      readWorkspaceDirectory: read,
      workspaceGitStatus: git,
      watchWorkspaceDirectory: watch,
      ignoredWorkspacePaths: async () => ({ ok: true, value: [] }),
      searchWorkspaceFiles: search,
      cancelWorkspaceFileSearch: cancelSearch,
      unwatchWorkspaceDirectory: async (id: string) => {
        registrations.delete(id);
        return { ok: true, value: undefined };
      },
      onWorkspaceDirectoryChange: (id: string, listener: (event: { dirPath: string }) => void) => {
        listeners.set(id, listener);
        return () => listeners.delete(id);
      },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  usePane.setState(usePane.getInitialState(), true);
  container.remove();
  localStorage.removeItem("zpi.fileManagerNavigation");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(registrations.size).toBe(0);
  expect(listeners.size).toBe(0);
});

test("only the visible file manager watches, reads and refreshes after a burst of directory events", async () => {
  await show("one");
  expect.soft(counts()).toEqual({ read: 1, git: 1, watch: 1, active: ["/repo"], listeners: 1 });
  for (let i = 0; i < 100; i++) emitChange("/repo");
  await act(async () => vi.advanceTimersByTimeAsync(301));
  expect.soft(counts()).toEqual({ read: 2, git: 2, watch: 1, active: ["/repo"], listeners: 1 });
  emitChange("/repo");
  await show("three");
  await act(async () => vi.advanceTimersByTimeAsync(301));
  expect.soft(counts()).toEqual({ read: 3, git: 3, watch: 2, active: ["/other"], listeners: 1 });
  await show();
  emitChange("/repo");
  emitChange("/other");
  await act(async () => vi.advanceTimersByTimeAsync(301));
  expect.soft(counts()).toEqual({ read: 3, git: 3, watch: 2, active: [], listeners: 0 });
  await show("one");
  expect(counts()).toEqual({ read: 4, git: 4, watch: 3, active: ["/repo"], listeners: 1 });
});

test("collapsing the directory cancels pending search and returns a late watcher, reopening preserves the query", async () => {
  const pending = deferred<{ ok: true; value: { id: string } }>();
  watch.mockReturnValueOnce(pending.promise);
  await show("one");
  const input = () => element<HTMLInputElement>('input[aria-label="搜索文件"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), "notes");
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => element('button[aria-label="收起文件导航"]').click());
  await act(async () => {
    registrations.set("late", "/repo");
    pending.resolve({ ok: true, value: { id: "late" } });
    await vi.advanceTimersByTimeAsync(301);
  });
  expect.soft(counts()).toEqual({ read: 1, git: 1, watch: 1, active: [], listeners: 0 });
  expect.soft(search).not.toHaveBeenCalled();
  await act(async () => element('button[aria-label="显示文件导航"]').click());
  await act(async () => vi.advanceTimersByTimeAsync(301));
  expect(input().value).toBe("notes");
  expect(search).toHaveBeenCalledTimes(1);
  expect(counts()).toEqual({ read: 2, git: 2, watch: 2, active: ["/repo"], listeners: 1 });
  await show();
  expect(cancelSearch).toHaveBeenCalledExactlyOnceWith(search.mock.calls[0][1].requestId);
});

test("resuming a tree refreshes its expanded directories and ignores a late pre-hide read", async () => {
  const previous = deferred<{ ok: true; value: WorkspaceDirectoryEntry[] }>();
  const dir = { name: "src", path: "/repo/src", type: "directory" };
  const file = (name: string): WorkspaceDirectoryEntry => ({ name, path: `/repo/src/${name}`, type: "file" });
  read.mockImplementation(async (_sessionId: string, path: string) => ({
    ok: true,
    value: path === "/repo" ? [dir, { name: "a", path: "/repo/a", type: "file" }] : [file("new")],
  }));
  await show("one");
  const row = () => element('[data-path="/repo/src"]');
  read.mockReturnValueOnce(previous.promise);
  await act(async () => row().click());
  expect.soft([...registrations.values()].sort()).toEqual(["/repo", "/repo/src"]);
  await show();
  expect.soft(counts()).toEqual({ read: 2, git: 1, watch: 2, active: [], listeners: 0 });
  await show("one");
  await act(async () => previous.resolve({ ok: true, value: [file("stale")] }));
  expect(row().getAttribute("aria-expanded")).toBe("true");
  expect(row().getAttribute("aria-selected")).toBe("true");
  expect(container.querySelector('[data-path="/repo/src/stale"]')).toBeNull();
  expect(container.querySelector('[data-path="/repo/src/new"]')).toBeTruthy();
  expect(counts()).toEqual({ read: 4, git: 2, watch: 4, active: ["/repo", "/repo/src"], listeners: 2 });
});

test("a pending watch cannot block the next activation or replace its listener", async () => {
  const pending = deferred<{ ok: true; value: { id: string } }>();
  watch.mockReturnValueOnce(pending.promise);
  await show("one");
  await show();
  await show("one");
  expect.soft(counts()).toEqual({ read: 2, git: 2, watch: 2, active: ["/repo"], listeners: 1 });
  await act(async () => {
    registrations.set("old", "/repo");
    pending.resolve({ ok: true, value: { id: "old" } });
  });
  expect(registrations.has("old")).toBe(false);
  emitChange("/repo");
  await act(async () => vi.advanceTimersByTimeAsync(301));
  expect(counts()).toEqual({ read: 3, git: 3, watch: 2, active: ["/repo"], listeners: 1 });
});

test("the settings overlay suspends the selected tree without unmounting the file manager", async () => {
  usePane.setState({ tabs, active: "one", open: true });
  const render = async (workspaceVisible: boolean) => {
    await act(async () =>
      root.render(
        createElement(RightPane, {
          available: 1000,
          sessionId: "one",
          workspaceVisible,
          onSettings: () => {},
        }),
      ),
    );
  };
  await render(true);
  const panel = element("[data-file-manager-pane]");
  expect(counts()).toEqual({ read: 1, git: 1, watch: 1, active: ["/repo"], listeners: 1 });
  await render(false);
  expect(counts()).toEqual({ read: 1, git: 1, watch: 1, active: [], listeners: 0 });
  await render(true);
  expect(element("[data-file-manager-pane]")).toBe(panel);
  expect(counts()).toEqual({ read: 2, git: 2, watch: 2, active: ["/repo"], listeners: 1 });
});
