import type { SessionView, UserQuestionRequest } from "@zpi-dev/ui";
import { emptySession } from "@zpi-dev/ui";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AppBoundary } from "../src/renderer/AppBoundary.tsx";
import { BackgroundTaskPane } from "../src/renderer/BackgroundTaskPane.tsx";
import { logRendererError } from "../src/renderer/error-log.ts";
import { SubagentPane } from "../src/renderer/SubagentPane.tsx";

const state = vi.hoisted(() => ({
  views: new Map<string, SessionView>(),
  historyCursors: new Map(),
  historyLoading: new Set(),
}));
vi.mock("../src/renderer/store.ts", () => ({
  useStore: (select: (state: object) => unknown) => select(state),
  questionDrafts: new Map(),
  report: vi.fn(),
  loadEarlier: vi.fn(),
  loadAllEarlier: vi.fn(),
  historyRevision: () => 0,
}));
vi.mock("../src/renderer/pane-store.ts", () => ({
  paneTask: vi.fn(),
  openFileDiff: vi.fn(),
  openFile: vi.fn(),
  openWebLink: vi.fn(),
}));
vi.mock("../src/renderer/use-workspace.ts", () => ({ useWorkspace: () => ({ cwd: "/repo" }) }));
vi.mock("../src/renderer/error-log.ts", () => ({ logRendererError: vi.fn() }));
vi.mock("@zpi-dev/ui", async (original) => ({
  ...(await original<typeof import("@zpi-dev/ui")>()),
  Conversation: vi.fn(() => null),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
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

test("background output polling resumes after a transient read failure and stops at completion", async () => {
  vi.useFakeTimers();
  const task = { taskId: "task", command: "work", status: "running", outputPath: "/log" };
  const read = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporary failure"))
    .mockResolvedValueOnce({ ok: true, value: { task, output: "working" } })
    .mockResolvedValueOnce({
      ok: true,
      value: { task: { ...task, status: "completed" }, output: "finished" },
    });
  Object.defineProperty(window, "zpi", { configurable: true, value: { readBackgroundTask: read } });
  await act(async () =>
    root.render(createElement(BackgroundTaskPane, { sessionId: "s", taskId: "task", visible: true })),
  );
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.querySelector("pre")?.textContent).toBe("working");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(container.querySelector("pre")?.textContent).toBe("finished");
  expect(read).toHaveBeenCalledTimes(3);
});

test("the root boundary displays a recoverable error and records a shell render exception", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new Error("shell render failed");
  function Broken(): never {
    throw error;
  }
  try {
    await act(async () => root.render(createElement(AppBoundary, null, createElement(Broken))));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("无法显示窗口");
    expect(container.querySelector("button")?.textContent).toBe("重新加载");
    expect(logRendererError).toHaveBeenCalledWith("app-render", error);
  } finally {
    warning.mockRestore();
  }
});

test("a hidden subagent question suspends focus and countdown updates without losing its draft", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(60_000);
  const snoozeQuestion = vi.fn().mockResolvedValue({ ok: true });
  Object.defineProperty(window, "zpi", { configurable: true, value: { snoozeQuestion } });
  state.views.set("child", {
    ...emptySession("child"),
    question: {
      id: "countdown",
      autoResolution: { phase: "visibleCountdown", startedAt: 0, visibleAt: 60_000, deadlineAt: 90_000 },
      questions: [
        {
          header: "Choice",
          question: "Which ones?",
          multiSelect: true,
          options: [
            { label: "A", description: "first" },
            { label: "B", description: "second" },
          ],
        },
      ],
    },
  });
  const render = async (visible: boolean) => {
    await act(async () =>
      root.render(
        createElement(SubagentPane, {
          visible,
          tab: { type: "subagent", id: "tab", sessionId: "parent", childSessionId: "child", title: "Child" },
        }),
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(50));
  };
  container.tabIndex = 0;
  container.focus();
  await render(false);
  expect(document.activeElement).toBe(container);
  expect(vi.getTimerCount()).toBe(0);
  await render(true);
  expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  expect(vi.getTimerCount()).toBe(1);
  const option = container.querySelector<HTMLButtonElement>('[data-question-option="0"]');
  await act(async () => option?.click());
  expect(snoozeQuestion).toHaveBeenCalledOnce();
  await render(false);
  expect(vi.getTimerCount()).toBe(0);
  container.focus();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(document.activeElement).toBe(container);
  await render(true);
  expect(option?.dataset.selected).toBe("true");
  expect(container.querySelector(".question-countdown")?.textContent).toBe("24秒");
});

test("switching a subagent question resets its question index and answer draft", async () => {
  const question = (text: string) => ({
    question: text,
    header: "Choice",
    multiSelect: false,
    options: [
      { label: "A", description: "first" },
      { label: "B", description: "second" },
    ],
  });
  const render = async (request: UserQuestionRequest) => {
    state.views.set("child", { ...emptySession("child"), question: request });
    await act(async () =>
      root.render(
        createElement(SubagentPane, {
          tab: { type: "subagent", id: "tab", sessionId: "parent", childSessionId: "child", title: "Child" },
        }),
      ),
    );
  };
  await render({ id: "first", questions: [question("old first"), question("old second")] });
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="下一题"]')?.click());
  expect(container.querySelector(".question-title")?.textContent).toBe("old second");
  await render({ id: "next", questions: [question("new first")] });
  expect(container.querySelector(".question-title")?.textContent).toBe("new first");
  expect(container.querySelector('[aria-label="问题导航"]')?.textContent).toContain("1 / 1");
});
