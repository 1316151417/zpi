import { buildMentionMarkdown } from "@zpi-dev/coding-agent/input";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Conversation, RunGroup } from "../src/components/Conversation.tsx";
import {
  createConversationFindIndex,
  useConversationFindTargets,
} from "../src/components/conversation-find.ts";
import { FindDomIndex } from "../src/components/find-dom.ts";
import { Markdown } from "../src/components/Markdown.tsx";
import * as markdownFind from "../src/components/markdown-find.ts";
import type { FindTarget } from "../src/find.ts";
import type { RunView } from "../src/types.ts";

let container: HTMLDivElement, root: Root;
const workspace = { cwd: "/workspace", home: "/home" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  "一段跨**格式**匹配，~~删除~~，~保留~，`代码`，&amp; 😀İ。\n\n第二段。",
  "# 标题\n\n前文\n软换行\n\n> 引用\n>\n> 下一段\n\n- 列表 A\n- **列表 B**\n\n- [x] 完成\n- [ ] 待办\n\n末尾",
  "[链接**文案**](https://example.com/private-url) [文件文案](./notes.md) [引用][r]\n\n[r]: https://example.org\n\n<https://example.net>",
  '文件 :zcode-file-citation{path="src/main.ts"}，`inline`。\n\n```text\nconst a = 1;\n// second\n```\n\n结束。',
  "前文\n\n| 标题一 | 标题二 |\n| --- | --- |\n| 跨**格式** | `代码` |\n| 新行 | [链接](https://example.org) |\n\n末尾",
  "公式 $x^2$，$5 和 $10。\n\n$$\n\\frac{a}{b} = c\n$$\n\n结束。",
  "正文<!-- comment --> <span>内容</span>\n\n<script>private</script>\n\n结尾。",
  "文字 ![图片替代文案](./picture.png) 文字\n\n![another](https://example.org/picture.png)\n\n![last](./last.png)",
  "引用[^n]。\n\n[^n]: 注脚内容。",
  "```js,filename\nconst a=1;\n```",
])("projects exactly the same searchable text as rendered Markdown: %s", async (text) => {
  const projected = markdownFind.createMarkdownFindText(workspace)(text);
  await act(async () =>
    root.render(
      createElement(Markdown, { text, streaming: false, workspace, onLink: vi.fn(), onFile: vi.fn() }),
    ),
  );
  const rendered = new FindDomIndex().target(container, "message").text;
  expect(projected).toBe(rendered);
});

it("keeps dynamic diagrams on the mounted text path", () => {
  const read = markdownFind.createMarkdownFindText(workspace);
  expect(read("```mermaid\ngraph LR\nA --> B\n```")).toBeUndefined();
  expect(read("```\ngraph LR\nA --> B\n```")).toBeUndefined();
  expect(read("```text\nordinary source\n```")).toBeTypeOf("string");
  expect(read("[](./report.pdf)")).toBeUndefined();
  expect(read("<pre>raw preformatted content</pre>")).toBeUndefined();
});

it.each([
  { text: "Read this ", paths: ["/workspace/report.pdf"] },
  {
    text: buildMentionMarkdown("report.pdf", "/workspace/report.pdf"),
    paths: ["/workspace/report.pdf", "/workspace/next.md"],
  },
  { text: "Read ", paths: ["/workspace/a.ts", "/workspace/b.ts"] },
])("projects independent file labels in exactly rendered order: %j", async ({ text, paths }) => {
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: text,
    fileReferences: paths,
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  };
  await act(async () =>
    root.render(
      createElement(RunGroup, {
        run,
        expanded: false,
        onToggle: vi.fn(),
        blocks: {},
        onBlockToggle: vi.fn(),
        onLink: vi.fn(),
        onFile: vi.fn(),
        workspace,
      }),
    ),
  );
  const user = container.querySelector('[data-find-key="run:user"]');
  if (!user) throw new Error("Missing user message");
  expect(createConversationFindIndex(workspace, [], []).read(run)[0].text).toBe(
    new FindDomIndex().target(user, "user").text,
  );
});

it("reveals a counted interrupted reply at both run and block level", async () => {
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      priority = 0;
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "Question",
    orderedBlocks: [
      { id: "interrupted", messageId: "a", type: "text", text: "UNIQUE_HIDDEN_REPLY", interrupted: true },
      { id: "final", messageId: "b", type: "text", text: "final" },
    ],
    finalAnswerBlockIds: ["final"],
  };
  const onState = vi.fn();
  await act(async () =>
    root.render(
      createElement(Conversation, {
        view: { sessionId: "session", seq: 1, title: "test", runs: [run] },
        onLink: vi.fn(),
        persistReading: false,
        findRequest: { query: "UNIQUE_HIDDEN_REPLY", activeIndex: 0, navigationId: 1 },
        onFindStateChange: onState,
      }),
    ),
  );
  await vi.waitFor(() => {
    expect(onState).toHaveBeenLastCalledWith({ total: 1, activeIndex: 0 });
    expect(
      container.querySelector('[data-testid="interrupted-reply"] button')?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(container.querySelector('[data-find-key="interrupted"]')?.textContent).toContain(
      "UNIQUE_HIDDEN_REPLY",
    );
  });
});

it("indexes only user labels and assistant prose while preserving run navigation and final keys", () => {
  const run: RunView = {
    runId: "run-a",
    status: "completed",
    startedAt: 1,
    userMessage: `请查看 ${buildMentionMarkdown("notes", "/workspace/src/notes.md")} /init @reviewer`,
    orderedBlocks: [
      { id: "thinking", messageId: "a", type: "thinking", text: "private reasoning" },
      { id: "process", messageId: "a", type: "text", text: "过程**正文**" },
      { id: "last", messageId: "b", type: "text", text: "最终**正文**" },
    ],
    finalAnswerBlockIds: ["last"],
  };
  const index = createConversationFindIndex(workspace, [], ["reviewer"]);
  const targets = index.read(run);
  expect(targets.map(({ key, text, runId }) => ({ key, text, runId }))).toEqual([
    { key: "run-a:user", text: "请查看 notes Init reviewer", runId: "run-a" },
    { key: "process", text: "过程正文", runId: "run-a" },
    { key: "run-a:answer", text: "最终正文", runId: "run-a" },
  ]);
  expect(index.read(run)).toBe(targets);
  expect(index.read({ ...run, status: "running" }).filter((target) => target.rendered)).toHaveLength(2);
  expect(index.read({ ...run, kind: "compact" })).toEqual([]);
});

function widgetFixture() {
  // Use an inert document in the DOM suite, which disables iframe navigation.
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const node = create(tag, options);
    if (tag === "iframe") node.setAttribute("srcdoc", "");
    return node;
  }) as typeof document.createElement);
  const a = '::visualize{"path":"/visuals/a.html","title":"A"}';
  const b = '::visualize{"path":"/visuals/b.html","title":"B"}';
  const onCopy = vi.fn(async () => {});
  const previewServices = {
    load: vi.fn(async () => []),
    openFile: vi.fn(),
    openWebsite: vi.fn(),
    openExternal: vi.fn(),
    fileAction: vi.fn(),
  };
  const services = {
    url: "about:blank",
    openLink: vi.fn(),
    interact: vi.fn(),
    showImageMenu: vi.fn(),
    read: vi.fn(async () => "<p>demo</p>"),
  };
  const renderRun = async (run: RunView) => {
    await act(async () =>
      root.render(
        createElement(RunGroup, {
          run,
          sessionId: "session",
          expanded: false,
          onToggle: vi.fn(),
          blocks: {},
          onBlockToggle: vi.fn(),
          onLink: vi.fn(),
          workspace,
          previewServices,
          visualizationServices: services,
          onCopy,
        }),
      ),
    );
    return run;
  };
  const order = () =>
    Array.from(
      container.querySelectorAll(".assistant-message-row > :is(.answer,.visualization-card)"),
      (node) => node.getAttribute("aria-label") ?? node.textContent,
    );
  return { a, b, order, services, previewServices, onCopy, renderRun };
}

it("keeps streamed cards in prose order through completion and copies and searches just the Markdown", async () => {
  const { a, b, order, services, previewServices, onCopy, renderRun } = widgetFixture();
  const render = async (text: string, streaming = false) => {
    const run: RunView = {
      runId: "run",
      status: streaming ? "running" : "completed",
      startedAt: 1,
      userMessage: "问题",
      orderedBlocks: [
        { id: "work", type: "text", messageId: "tools", text: "过程提示" },
        { id: "reply", type: "text", messageId: "end", text, streaming },
      ],
      finalAnswerBlockIds: ["reply"],
    };
    return renderRun(run);
  };
  await render("引言", true);
  await render(`引言\n\n${b.slice(0, -3)}`, true);
  expect(order()).toEqual(["引言"]);
  expect(services.read).not.toHaveBeenCalled();
  await render(`引言\n\n${b}`, true);
  const first = container.querySelector("iframe");
  expect(first).not.toBeNull();
  const pending = Promise.withResolvers<string>();
  services.read.mockReturnValueOnce(pending.promise);
  const prose = `引言\n\n${b}\n\n**分析**\n\n${a}\n\n结论`;
  await render(prose, true);
  expect(order()).toEqual(["引言", "B", "分析", "A", "结论"]);
  expect(container.querySelector("iframe")).toBe(first);
  expect(services.read).toHaveBeenCalledTimes(2);
  const run = await render(`${prose}\n\n${b}`);
  await act(async () => pending.resolve("<p>A</p>"));
  expect(container.querySelector("iframe")).toBe(first);
  expect(order()).toEqual(["引言", "B", "分析", "A", "结论"]);
  expect(services.read.mock.calls).toEqual([
    ["session", "run", "/visuals/b.html"],
    ["session", "run", "/visuals/a.html"],
  ]);
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
  expect(previewServices.load).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "过程提示\n\n引言\n\n**分析**\n\n结论" }),
  );
  expect(container.textContent).not.toContain("过程提示");
  const targets = createConversationFindIndex(workspace, [], [], true).read(run).slice(2);
  expect(targets.map((target) => target.text)).toEqual(["引言", "分析", "结论"]);
  for (const target of targets) {
    const el = container.querySelector(`[data-find-key="${target.key}"]`);
    expect(el?.textContent).toBe(target.text);
  }
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.assistant-message-actions [aria-label="复制"]')?.click(),
  );
  expect(onCopy).toHaveBeenCalledWith("引言\n\n**分析**\n\n结论");
  await render(a);
  expect(order()).toEqual(["A"]);
  expect(container.querySelector('.assistant-message-actions [aria-label="复制"]')).toBeNull();
  await render("旧回复");
  expect(order()).toEqual(["旧回复"]);
});

it("retries a failed file read without reloading adjacent cards", async () => {
  const { a, b, services, renderRun } = widgetFixture();
  services.read.mockRejectedValueOnce(new Error("missing"));
  await renderRun({
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "问题",
    orderedBlocks: [{ id: "reply", messageId: "end", type: "text", text: `${a}\n${b}` }],
    finalAnswerBlockIds: ["reply"],
  });
  const sibling = container.querySelector('iframe[title="B"]');
  expect(sibling).not.toBeNull();
  expect(container.querySelector(".visualization-status")?.textContent).toBe("可视化内容不可用");
  await act(async () => container.querySelector<HTMLButtonElement>(".visualization-retry")?.click());
  expect(services.read).toHaveBeenCalledTimes(3);
  expect(container.querySelector('iframe[title="B"]')).toBe(sibling);
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
});

it("indexes a background result heading using the same rendered key", async () => {
  const run: RunView = {
    runId: "background",
    status: "completed",
    startedAt: 1,
    userMessage: "internal notification",
    subagentNotification: { agentId: "task", agentType: "reviewer", description: "后台审查结果" },
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  };
  await act(async () =>
    root.render(
      createElement(RunGroup, {
        run,
        expanded: false,
        onToggle: vi.fn(),
        blocks: {},
        onBlockToggle: vi.fn(),
        onLink: vi.fn(),
      }),
    ),
  );
  const heading = container.querySelector('[data-find-key="background:user"]');
  expect(heading).not.toBeNull();
  expect(createConversationFindIndex(workspace, [], []).read(run)[0].text).toBe(
    heading && new FindDomIndex().target(heading, "background:user").text,
  );
});

it("yields between index batches, reuses stable history and cancels closed or replaced searches", async () => {
  vi.useFakeTimers();
  try {
    const names: string[] = [];
    const runs: RunView[] = Array.from({ length: 20 }, (_, i) => ({
      runId: `run-${i}`,
      status: "completed",
      startedAt: 1,
      userMessage: `Question ${i}`,
      orderedBlocks: [],
      finalAnswerBlockIds: [],
    }));
    let targets: readonly FindTarget[] = [];
    function Harness({
      active,
      sessionId,
      items = runs,
    }: {
      active: boolean;
      sessionId: string;
      items?: RunView[];
    }) {
      targets = useConversationFindTargets({
        runs: items,
        active,
        sessionId,
        workspace,
        commandNames: [...names],
        agentNames: [...names],
      });
      return null;
    }
    const render = async (active: boolean, sessionId = "a", items = runs) => {
      await act(async () => root.render(createElement(Harness, { active, sessionId, items })));
    };
    const step = async () => act(async () => vi.advanceTimersToNextTimerAsync());
    await render(false);
    const empty = targets;
    await render(false, "inactive-session");
    expect(targets).toBe(empty);
    expect(vi.getTimerCount()).toBe(0);
    await render(true);
    expect(targets).toHaveLength(0);
    await step();
    expect(targets).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(1);
    await render(false);
    expect(targets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await render(true);
    await act(async () => vi.runAllTimersAsync());
    expect(targets).toHaveLength(20);
    const initial = targets;
    await render(true, "a", [...runs]);
    await step();
    expect(targets).toBe(initial);
    await render(true, "a", [...runs, { ...runs[0], runId: "new", userMessage: "new message" }]);
    await step();
    expect(targets).toHaveLength(21);
    expect(targets[0]).toBe(initial[0]);
    await render(true, "b", [{ ...runs[0], userMessage: "other session" }]);
    expect(targets).toHaveLength(0);
    await step();
    expect(targets.map((target) => target.text)).toEqual(["other session"]);
    await render(true, "c");
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  } finally {
    vi.useRealTimers();
  }
});

it("initializes the Markdown processor only for the first static prose target", () => {
  const create = vi.spyOn(markdownFind, "createMarkdownFindText");
  const index = createConversationFindIndex(workspace, [], []);
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "Question",
    orderedBlocks: [{ id: "text", messageId: "message", type: "text", text: "**Answer**" }],
    finalAnswerBlockIds: ["text"],
  };
  index.read({ ...run, orderedBlocks: [] });
  index.read({ ...run, status: "running" });
  expect(create).not.toHaveBeenCalled();
  index.read(run);
  index.read({ ...run, runId: "another-run" });
  expect(create).toHaveBeenCalledOnce();
});

it.each(["session", "revision"])("ignores a previous %s's delayed history failure", async (change) => {
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      priority = 0;
    },
  );
  const previous = Promise.withResolvers<void>();
  const load = vi.fn(async () => {}).mockReturnValueOnce(previous.promise);
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "Question",
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  };
  const render = (sessionId: string, hasEarlier: boolean, historyRevision = 0) =>
    root.render(
      createElement(Conversation, {
        view: { sessionId, seq: 0, title: "test", runs: [run] },
        onLink: vi.fn(),
        hasEarlier,
        historyRevision,
        onLoadEarlier: load,
        historyCursor: 10,
        persistReading: false,
        findRequest: { query: "needle", activeIndex: 0, navigationId: 1 },
      }),
    );
  await act(async () => render("a", true));
  expect(load).toHaveBeenCalledOnce();
  if (change === "session") await act(async () => render("b", false));
  else {
    await act(async () => render("a", true, 1));
    expect(load).toHaveBeenCalledTimes(2);
  }
  await act(async () => previous.reject(new Error("late failure from a")));
  expect(container.textContent).not.toContain("late failure from a");
  expect(container.textContent).not.toContain("加载失败");
});

it.each(["keep", "session", "close", "latest", "query", "wheel up", "wheel down", "nested wheel"])(
  "only a current find hit may scroll after expanding a message (%s)",
  async (action) => {
    vi.useFakeTimers();
    vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
    vi.stubGlobal("Highlight", class extends Set<Range> {});
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
    const runs: RunView[] = [
      {
        runId: "same",
        status: "completed",
        startedAt: 1,
        userMessage: "search needle",
        orderedBlocks: [],
        finalAnswerBlockIds: [],
      },
    ];
    const render = (sessionId: string, query: string) =>
      act(async () =>
        root.render(
          createElement(Conversation, {
            view: { sessionId, seq: 0, title: "test", runs },
            onLink: vi.fn(),
            persistReading: false,
            findRequest: query ? { query, activeIndex: 0, navigationId: 1 } : undefined,
          }),
        ),
      );
    const frame = () =>
      act(async () => {
        await vi.advanceTimersToNextFrame();
      });
    try {
      await render("a", "needle");
      const viewport = container.querySelector<HTMLElement>(".conversation");
      if (!viewport) throw new Error("missing conversation");
      await act(async () => {
        viewport.scrollTop = 120;
        viewport.dispatchEvent(new Event("scroll"));
        await vi.advanceTimersByTimeAsync(0);
      });
      await frame();
      expect(container.querySelector(".user-message-body")?.getAttribute("data-expanded")).toBe("true");
      expect(scroll).not.toHaveBeenCalled();
      if (action === "session") await render("b", "needle");
      if (action === "close") await render("a", "");
      if (action === "query") await render("a", "other");
      if (action.includes("wheel")) {
        const nested = action === "nested wheel";
        const target = nested ? viewport.appendChild(document.createElement("div")) : viewport;
        if (nested) target.style.overflowY = "auto";
        const deltaY = action === "wheel up" ? -80 : 80;
        await act(async () => {
          target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
          target.scrollTop += deltaY;
          target.dispatchEvent(new Event("scroll"));
        });
      }
      if (action === "latest") {
        const latest = container.querySelector<HTMLButtonElement>(".latest");
        if (!latest) throw new Error("missing latest");
        await act(async () => latest.click());
      }
      await frame();
      expect(scroll).toHaveBeenCalledTimes(action === "keep" || action === "nested wheel" ? 1 : 0);
      if (action === "latest") expect(viewport.scrollTop).toBe(1000);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([1, 60])("keeps a clamped pixel bookmark until content can restore it (%i runs)", async (count) => {
  vi.useFakeTimers();
  const key = "zpi.reading.delayed-layout";
  const saved = JSON.stringify({ top: 1200, following: false, cursor: 0 });
  localStorage.setItem(key, saved);
  let height = 600;
  let resize = () => {};
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(node: Element) {
        if (node.classList.contains("conversation")) resize = this.callback;
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  try {
    await act(async () =>
      root.render(
        createElement(Conversation, {
          view: {
            sessionId: "delayed-layout",
            seq: 0,
            title: "test",
            runs: Array.from(
              { length: count },
              (_, i): RunView => ({
                runId: `run-${i}`,
                status: "completed",
                startedAt: 1,
                userMessage: "Question",
                orderedBlocks: [],
                finalAnswerBlockIds: [],
              }),
            ),
          },
          onLink: vi.fn(),
        }),
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(localStorage.getItem(key)).toBe(saved);
    height = 4000;
    await act(async () => resize());
    const conversation = container.querySelector<HTMLElement>(".conversation");
    expect(conversation?.scrollTop).toBe(1200);
    await act(async () => conversation?.dispatchEvent(new Event("scroll", { bubbles: true })));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(JSON.parse(localStorage.getItem(key) ?? "null")?.top).toBe(1200);
  } finally {
    localStorage.removeItem(key);
    vi.useRealTimers();
  }
});

it("retries background directory hydration without showing a history error", async () => {
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const loadAll = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue("not-enough");
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "Question",
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  };
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        createElement(Conversation, {
          view: { sessionId: "retry-directory", seq: 0, title: "test", runs: [run] },
          onLink: vi.fn(),
          hasEarlier: true,
          historyCursor: 10,
          onLoadEarlier: vi.fn(),
          onLoadAllEarlier: loadAll,
          persistReading: false,
        }),
      ),
    );
    expect(loadAll).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(loadAll).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("temporary");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("aligns a navigator jump and corrects its destination when virtual rows change height", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const scrollTo = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  let messageTop = 120;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top =
      this.dataset.findKey === "second:user" ? messageTop : this.dataset.historyRun === "second" ? 80 : 0;
    return { top, bottom: top + 10, height: 10, left: 0, right: 10, width: 10, x: 0, y: top, toJSON() {} };
  });
  const runs: RunView[] = ["first", "second"].map((runId) => ({
    runId,
    status: "completed",
    startedAt: 1,
    userMessage: runId,
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  }));
  await act(async () =>
    root.render(
      createElement(Conversation, {
        view: { sessionId: "jump", seq: 0, title: "test", runs },
        onLink: vi.fn(),
        persistReading: false,
      }),
    ),
  );
  const button = container.querySelector<HTMLButtonElement>('[aria-label="跳转到第 2 条问题"]');
  expect(button).not.toBeNull();
  await act(async () => button?.click());
  await act(async () => {
    for (const frame of frames.splice(0)) frame(0);
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 200, behavior: "auto" }));
  messageTop = 160;
  await act(async () => {
    for (const frame of frames.splice(0)) frame(16);
  });
  expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 240, behavior: "auto" }));
});

it("rescans a previously incomplete directory after its history revision changes", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const loadAll = vi.fn().mockResolvedValue("not-enough");
  const run: RunView = {
    runId: "run",
    status: "completed",
    startedAt: 1,
    userMessage: "Question",
    orderedBlocks: [],
    finalAnswerBlockIds: [],
  };
  const render = (historyRevision: number) =>
    root.render(
      createElement(Conversation, {
        view: { sessionId: "revision-directory", seq: 0, title: "test", runs: [run] },
        onLink: vi.fn(),
        hasEarlier: true,
        historyCursor: 10,
        historyRevision,
        onLoadEarlier: vi.fn(),
        onLoadAllEarlier: loadAll,
        persistReading: false,
      }),
    );
  await act(async () => render(1));
  expect(loadAll).toHaveBeenCalledTimes(1);
  await act(async () => render(1));
  expect(loadAll).toHaveBeenCalledTimes(1);
  await act(async () => render(2));
  expect(loadAll).toHaveBeenCalledTimes(2);
});

it("background results respect the reading position until returning to latest or sending", async () => {
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  let height = 1000;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  const runs: RunView[] = [];
  const append = (runId: string, background = false) =>
    act(async () => {
      runs.push({
        runId,
        userMessage: runId,
        status: "completed",
        orderedBlocks: [],
        finalAnswerBlockIds: [],
        startedAt: 1,
        subagentNotification: background
          ? { agentId: "agent", agentType: "reviewer", description: "result" }
          : undefined,
      });
      height += 100;
      root.render(
        createElement(Conversation, {
          view: { sessionId: "reading", seq: runs.length, title: "reading", runs: [...runs] },
          persistReading: false,
          onLink: vi.fn(),
        }),
      );
    });
  await append("question");
  const viewport = container.querySelector<HTMLElement>(".conversation");
  if (!viewport) throw new Error("missing conversation");
  const read = () =>
    act(async () => {
      viewport.scrollTop = 125;
      viewport.dispatchEvent(new Event("scroll"));
    });
  await read();
  await append("notification", true);
  expect(viewport.scrollTop).toBe(125);
  const latest = container.querySelector<HTMLButtonElement>(".latest");
  if (!latest) throw new Error("missing latest");
  await act(async () => latest.click());
  await append("followed notification", true);
  expect(viewport.scrollTop).toBe(height);
  await read();
  await append("new question");
  expect(viewport.scrollTop).toBe(height);
});

it("preserves the latest reading position when the user scrolls during a pending history page", async () => {
  vi.stubGlobal("CSS", { highlights: new Map(), escape: (value: string) => value });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  let offset = 500;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const scroll = container.querySelector<HTMLElement>(".conversation");
    const y =
      this.dataset.historyRun === "anchor"
        ? offset - (scroll?.scrollTop ?? 0)
        : this.dataset.historyRun === "tail"
          ? offset + 100 - (scroll?.scrollTop ?? 0)
          : 0;
    return { top: y, bottom: y + 100, height: 100, left: 0, right: 600, width: 600, x: 0, y, toJSON() {} };
  });
  const run = (runId: string): RunView => ({
    runId,
    userMessage: runId,
    status: "completed",
    orderedBlocks: [],
    finalAnswerBlockIds: [],
    startedAt: 1,
  });
  const runs = [run("anchor"), run("tail")];
  let finish!: () => void;
  const load = () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  const render = (cursor: number) =>
    root.render(
      createElement(Conversation, {
        view: { sessionId: "scroll-pending", seq: 1, title: "test", runs },
        onLink: vi.fn(),
        historyCursor: cursor,
        hasEarlier: true,
        onLoadEarlier: load,
        persistReading: false,
      }),
    );
  await act(async () => render(20));
  const scroll = container.querySelector<HTMLElement>(".conversation");
  if (!scroll) throw new Error("missing conversation");
  scroll.scrollTop = 200;
  await act(async () => container.querySelector<HTMLButtonElement>(".load-history")?.click());
  await act(async () => {
    scroll.scrollTop = 400;
    scroll.dispatchEvent(new Event("scroll"));
  });
  offset = 700;
  await act(async () => {
    render(10);
    finish();
  });
  expect(scroll.scrollTop).toBe(600);
});
