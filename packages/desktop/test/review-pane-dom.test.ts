import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ReviewPane } from "../src/renderer/ReviewPane.tsx";
import type { DesktopBridge, DiffItem } from "../src/shared/bridge.ts";
import type { ReviewSource } from "../src/shared/review.ts";

vi.mock("../src/renderer/use-workspace.ts", () => ({ useWorkspace: () => ({ cwd: "/project" }) }));
vi.mock("../src/renderer/store.ts", () => ({
  report: vi.fn(),
  useStore: (selector: (state: object) => unknown) => selector({}),
}));
vi.mock("../src/renderer/pane-store.ts", () => ({
  openFile: vi.fn(),
  openFileManager: vi.fn(),
  paneTask: vi.fn(),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number }) => ({
    measure: () => {},
    getTotalSize: () => options.count * 32,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({ index, key: index, start: index * 32 })),
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

const getReview = vi.fn<DesktopBridge["getReview"]>();
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("CSS", { ...CSS, highlights: new Map() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getReview.mockReset();
  Object.defineProperty(window, "zpi", { configurable: true, value: { getReview, onEvent: () => () => {} } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("Git watches retain the reference 60-second debounce, stable registrations and hidden-pane cleanup", async () => {
  vi.useFakeTimers();
  let changed!: () => void;
  const watchReviewDirectory = vi.fn(async () => ({ ok: true, value: { id: "watch" } }));
  const unwatchWorkspaceDirectory = vi.fn(async () => ({ ok: true, value: undefined }));
  Object.assign(window.zpi, {
    watchReviewDirectory,
    unwatchWorkspaceDirectory,
    onWorkspaceDirectoryChange: (_id: string, callback: () => void) => {
      changed = callback;
      return vi.fn();
    },
  });
  getReview.mockImplementation(async () => ({
    ok: true,
    value: { entries: [], isRepository: true, watchPaths: ["/project/.git"] },
  }));
  await render("unstaged");
  expect(watchReviewDirectory).toHaveBeenCalledWith("session", "/project/.git");
  await act(async () => {
    changed();
    await vi.advanceTimersByTimeAsync(1000);
    changed();
    await vi.advanceTimersByTimeAsync(59_999);
  });
  expect(getReview).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(getReview).toHaveBeenCalledTimes(2);
  expect(watchReviewDirectory).toHaveBeenCalledTimes(1);
  await render("unstaged", false);
  expect(unwatchWorkspaceDirectory).toHaveBeenCalledWith("watch");
});
async function render(source: ReviewSource, visible = true) {
  await act(async () =>
    root.render(
      createElement(ReviewPane, { sessionId: "session", visible, source, onSourceChange: vi.fn() }),
    ),
  );
}
const entry = (path: string): DiffItem => ({ id: path, path, status: "modified", area: "" });

test("hides old-source files immediately and ignores their late responses", async () => {
  let old!: (value: Awaited<ReturnType<DesktopBridge["getReview"]>>) => void;
  let latest!: typeof old;
  getReview
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          old = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          latest = resolve;
        }),
    );
  await render("unstaged", false);
  expect(getReview).not.toHaveBeenCalled();
  await render("unstaged");
  await render("staged");
  await act(async () => old({ ok: true, value: { entries: [entry("old.txt")], isRepository: true } }));
  expect(container.textContent).not.toContain("old.txt");
  await act(async () => latest({ ok: true, value: { entries: [entry("new.txt")], isRepository: true } }));
  expect(container.textContent).toContain("new.txt");
  getReview.mockResolvedValue({ ok: true, value: { entries: [], isRepository: false } });
  await render("last-turn");
  expect(container.textContent).not.toContain("new.txt");
  expect(container.textContent).toContain("当前任务还没有上一轮文件改动");
});

test("shows a Git failure and lets refresh retry without leaving the selected source", async () => {
  getReview
    .mockRejectedValueOnce(new Error("git timed out"))
    .mockResolvedValueOnce({ ok: true, value: { entries: [entry("retry.txt")], isRepository: true } });
  await render("branch");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("超时");
  await act(async () => container.querySelector<HTMLButtonElement>(".review-refresh")?.click());
  expect(getReview.mock.calls).toEqual([
    ["session", "branch"],
    ["session", "branch"],
  ]);
  expect(container.textContent).toContain("retry.txt");
});

test("source round trips reset expanded files and parent paths retain the reference trailing slash", async () => {
  getReview.mockResolvedValue({
    ok: true,
    value: { entries: [entry("/project/src/file.ts")], isRepository: true },
  });
  Object.assign(window.zpi, {
    readReviewDiff: vi.fn(async () => ({
      ok: true,
      value: {
        path: "/project/src/file.ts",
        availability: "unavailable",
        patch: null,
        beforeContent: null,
        afterContent: null,
        summary: null,
      },
    })),
  });
  await render("unstaged");
  expect(container.querySelector(".review-file-directory")?.textContent).toBe("src/");
  await act(async () => container.querySelector<HTMLButtonElement>(".review-file-row")?.click());
  expect(container.querySelector(".review-file-row")?.getAttribute("aria-expanded")).toBe("true");
  await render("staged");
  await render("unstaged");
  expect(container.querySelector(".review-file-row")?.getAttribute("aria-expanded")).toBe("false");
});

test("search starts at the first file even when a later diff loads first", async () => {
  vi.stubGlobal("Highlight", class extends Set<Range> {});
  const first = Promise.withResolvers<Awaited<ReturnType<DesktopBridge["readReviewDiff"]>>>();
  const diff = (path: string) => ({
    ok: true as const,
    value: {
      path,
      availability: "patch" as const,
      patch: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+needle\n`,
      beforeContent: "",
      afterContent: "needle\n",
      summary: null,
    },
  });
  getReview.mockResolvedValue({
    ok: true,
    value: { entries: ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map(entry), isRepository: true },
  });
  const readReviewDiff = vi
    .fn<DesktopBridge["readReviewDiff"]>()
    .mockReturnValueOnce(first.promise)
    .mockImplementation(async (_id, _source, path) => diff(path));
  Object.assign(window.zpi, { readReviewDiff });
  const onFindStateChange = vi.fn();
  await act(async () =>
    root.render(
      createElement(ReviewPane, {
        sessionId: "session",
        source: "unstaged",
        visible: true,
        onSourceChange: vi.fn(),
        findRequest: { query: "needle", activeIndex: 0, navigationId: 1 },
        onFindStateChange,
      }),
    ),
  );
  const scan = () => act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await scan();
  expect(readReviewDiff).toHaveBeenCalledTimes(4);
  expect(onFindStateChange).toHaveBeenLastCalledWith({ total: 0, activeIndex: -1 });
  await act(async () => first.resolve(diff("a.txt")));
  await scan();
  expect(readReviewDiff).toHaveBeenCalledTimes(5);
  expect(onFindStateChange).toHaveBeenLastCalledWith({ total: 5, activeIndex: 0 });
  expect(container.querySelector('.review-file-row[aria-expanded="true"]')?.textContent).toContain("a.txt");
});
