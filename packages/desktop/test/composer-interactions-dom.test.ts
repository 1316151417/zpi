import { readFileSync } from "node:fs";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as composerInput from "@zpi-dev/coding-agent/input";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatComposer, Conversation } from "../../ui/src/components/Conversation.tsx";
import { ConversationQueuePanel } from "../../ui/src/components/ConversationQueuePanel.tsx";
import { SelectionReferenceChip } from "../../ui/src/components/ConversationSelections.tsx";
import { useComposerCommand } from "../../ui/src/components/composer-commands.ts";
import { ComposerDraftStore } from "../../ui/src/components/InputContext.tsx";
import { ActionHint } from "../../ui/src/components/MessageActions.tsx";
import { UserQuestionCard } from "../src/renderer/UserQuestionCard.tsx";

let root: Root;
let container: HTMLDivElement;
const frames = new Map<number, FrameRequestCallback>();
const observers: {
  callback: ResizeObserverCallback;
  targets: Element[];
  disconnect: ReturnType<typeof vi.fn>;
}[] = [];
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  frames.clear();
  observers.length = 0;
  vi.stubGlobal("CSS", { ...CSS, highlights: new Map() });
  let frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      targets: Element[] = [];
      disconnect = vi.fn();
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets, disconnect: this.disconnect });
      }
      observe(element: Element) {
        this.targets.push(element);
      }
      unobserve() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  for (const element of document.head.querySelectorAll("style[data-audit-test]")) element.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function frame() {
  await act(async () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  });
}
async function settleFocus() {
  // Radix FocusScope restores focus in its deferred unmount cleanup.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}
function element(selector: string, parent: ParentNode = container) {
  const result = parent.querySelector<HTMLElement>(selector);
  if (!result) throw new Error(`Missing ${selector}`);
  return result;
}

it.each(["hidden", "inert", "aria-hidden", "visibility", "visible"])(
  "composer autofocus respects only visible question dialogs (%s)",
  async (mode) => {
    // happy-dom has no layout; supply a rendered rect so the visibility guard is exercised.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
      () => [new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList,
    );
    const question = createElement(UserQuestionCard, {
      sessionId: "retained-child",
      visible: false,
      request: {
        id: "question",
        questions: [
          {
            question: "选择方案",
            header: "方案",
            multiSelect: false,
            options: [
              { label: "一", description: "第一个方案" },
              { label: "二", description: "第二个方案" },
            ],
          },
        ],
      },
    });
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "aside",
            {
              hidden: mode === "hidden",
              inert: mode === "inert",
              "aria-hidden": mode === "aria-hidden" ? true : undefined,
              style: { visibility: mode === "visibility" ? "hidden" : "visible" },
            },
            question,
          ),
          createElement(ChatComposer, {
            sessionId: "selected-main",
            busy: false,
            onSubmit: async () => {},
            onStop() {},
            draftStorage: new ComposerDraftStore(),
          }),
        ),
      ),
    );
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await frame();
    const editor = container.querySelector(".mention-editor");
    expect(editor).not.toBeNull();
    if (mode === "visible") expect(document.activeElement).not.toBe(editor);
    else expect(document.activeElement).toBe(editor);
  },
);

it.each(["auxiliary", "message edit"])(
  "keeps Enter on the active draft when a %s composer mounts late",
  async (mode) => {
    const drafts = new ComposerDraftStore();
    const sent: string[] = [];
    const composer = (id: string) =>
      createElement(ChatComposer, {
        key: id,
        sessionId: id,
        busy: false,
        draftStorage: drafts,
        onCancel: mode === "message edit" && id === "side" ? () => {} : undefined,
        onStop() {},
        onSubmit: async (text) => {
          sent.push(`${id}: ${text}`);
        },
      });
    drafts.set("side", { text: "private", fileReferences: [], attachments: [], pending: 0 });
    await act(async () => root.render(createElement("div", null, composer("main"))));
    await frame();
    const main = element(".mention-editor");
    await act(async () => editText(main, "send this"));
    await act(async () => root.render(createElement("div", null, composer("main"), composer("side"))));
    await frame();
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(sent).toEqual(["main: send this"]);
    expect(drafts.get("side")?.text).toBe("private");
  },
);

async function commentChip() {
  await act(async () =>
    root.render(
      createElement(SelectionReferenceChip, {
        references: [
          {
            path: "/file.ts",
            text: "source",
            sourceKey: 'file-comment:{"start":1,"end":1,"comment":"note"}',
          },
        ],
        onChange() {},
        onFile() {},
      }),
    ),
  );
  return element("[data-file-comment-count]");
}

it("routes acceleration to only the focused composer's registered action without submitting or altering drafts", async () => {
  const drafts = new ComposerDraftStore();
  const toggles = [vi.fn(), vi.fn()];
  const shortcutCommand = vi.fn(() => "toggle-fast-mode" as const);
  const submit = vi.fn(async () => {});
  function FastAction({ index, enabled }: { index: number; enabled: boolean }) {
    useComposerCommand("toggle-fast-mode", enabled ? toggles[index] : undefined);
    return null;
  }
  for (const id of ["main-fast", "side-fast"])
    drafts.set(id, { text: `${id} draft`, attachments: [], fileReferences: [], pending: 0 });
  const render = (enabled = true, present = true) =>
    act(async () =>
      root.render(
        createElement(
          "div",
          null,
          ...["main-fast", "side-fast"].map((id, index) =>
            createElement(ChatComposer, {
              key: id,
              sessionId: id,
              busy: false,
              draftStorage: drafts,
              onSubmit: submit,
              onStop() {},
              shortcutCommand,
              toolbar: index === 1 && !present ? null : createElement(FastAction, { index, enabled }),
            }),
          ),
        ),
      ),
    );
  await render();
  const editors = container.querySelectorAll<HTMLElement>(".mention-editor");
  const dispatch = (flags: KeyboardEventInit = {}) =>
    act(async () => {
      editors[1].focus();
      editors[1].dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "L",
          shiftKey: true,
          metaKey: true,
          ...flags,
        }),
      );
    });
  await dispatch();
  expect(document.activeElement).toBe(editors[1]);
  expect(shortcutCommand).toHaveBeenCalledOnce();
  expect(toggles[0]).not.toHaveBeenCalled();
  expect(toggles[1]).toHaveBeenCalledOnce();
  for (const flags of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) await dispatch(flags);
  expect(toggles[1]).toHaveBeenCalledOnce();
  await render(false);
  await dispatch();
  expect(toggles[1]).toHaveBeenCalledOnce();
  await render(true, false);
  await dispatch();
  expect(submit).not.toHaveBeenCalled();
  expect(drafts.get("main-fast")?.text).toBe("main-fast draft");
  expect(drafts.get("side-fast")?.text).toBe("side-fast draft");
});
async function hover(pill: HTMLElement) {
  await act(async () => {
    pill.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });
}
it.each([false, true])(
  "comment Escape restores the chip after keyboard activation (hover first=%s)",
  async (hoverFirst) => {
    const pill = await commentChip();
    if (hoverFirst) await hover(pill);
    await act(async () => {
      pill.focus();
      pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const button = element('[aria-label="评论内容"] button', document);
    await act(async () => {
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settleFocus();
    expect(document.querySelector('[aria-label="评论内容"]')).toBeNull();
    expect(document.activeElement).toBe(pill);
  },
);
it("a hover-only comment preview does not steal the editor's focus when dismissed", async () => {
  const pill = await commentChip();
  const editor = document.createElement("textarea");
  document.body.append(editor);
  editor.focus();
  await hover(pill);
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settleFocus();
  expect(document.querySelector('[aria-label="评论内容"]')).toBeNull();
  expect(document.activeElement).toBe(editor);
});
it("closing an interactive comment by moving focus outside preserves the new focus target", async () => {
  const pill = await commentChip();
  await hover(pill);
  await act(async () => {
    pill.focus();
    pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const outside = document.createElement("textarea");
  document.body.append(outside);
  await act(async () => outside.focus());
  await settleFocus();
  expect(document.querySelector('[aria-label="评论内容"]')).toBeNull();
  expect(document.activeElement).toBe(outside);
});

it("the project menu stays visible when its tooltip has a closed data-state", async () => {
  const css = readFileSync(new URL("../src/renderer/workbench.css", import.meta.url), "utf8");
  const style = document.createElement("style");
  style.dataset.auditTest = "sidebar";
  style.textContent = css.slice(
    css.indexOf(".sidebar .project-row-action {"),
    css.indexOf(".sidebar .project-row-action:hover {"),
  );
  document.head.append(style);
  const renderMenu = (open: boolean) =>
    createElement(
      "div",
      { className: "sidebar" },
      createElement(
        Menu.Root,
        { open },
        createElement(ActionHint, {
          label: "更多",
          appearance: "control",
          // biome-ignore lint/correctness/noChildrenProp: ActionHint requires children in its props type.
          children: createElement(Menu.Trigger, { className: "project-row-action" }, "More"),
        }),
        createElement(
          Menu.Portal,
          null,
          createElement(Menu.Content, null, createElement(Menu.Item, null, "移除")),
        ),
      ),
    );
  await act(async () => root.render(renderMenu(true)));
  const trigger = element(".project-row-action");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("data-state")).toBe("closed");
  expect(getComputedStyle(trigger).opacity).toBe("1");
  await act(async () => root.render(renderMenu(false)));
  expect(getComputedStyle(trigger).opacity).toBe("0");
});

it.each([true, false])(
  "conversation shares only the measured column width with its sibling composer (%s)",
  async (composer) => {
    await act(async () =>
      root.render(
        createElement(
          "section",
          null,
          createElement(Conversation, {
            view: { sessionId: "layout", title: "Layout", seq: 0, runs: [] },
            onLink() {},
            persistReading: false,
          }),
          composer ? createElement("div", { className: "composer-container" }) : null,
        ),
      ),
    );
    const owner = element("section");
    const column = element(".conversation-inner");
    const observer = observers.find((candidate) => candidate.targets.includes(column));
    if (!observer) throw new Error("Column resize observer not registered");
    let width = 819;
    vi.spyOn(column, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, width, 100));
    column.style.marginLeft = "48px";
    const notify = () => act(async () => observer.callback([], {} as ResizeObserver));
    await notify();
    const writes = vi.spyOn(owner.style, "setProperty");
    await notify();
    expect(writes).not.toHaveBeenCalled();
    expect(owner.style.getPropertyValue("--conversation-column-width")).toBe(composer ? "819px" : "");
    expect(owner.style.getPropertyValue("--conversation-scrollbar-width")).toBe("");
    expect(owner.style.getPropertyValue("--conversation-column-left")).toBe("");
    // Hidden retained panes keep the last usable bounds; showing/resizing measures anew.
    width = 0;
    await notify();
    expect(owner.style.getPropertyValue("--conversation-column-width")).toBe(composer ? "819px" : "");
    width = 834;
    column.style.marginLeft = "0px";
    await notify();
    expect(owner.style.getPropertyValue("--conversation-column-width")).toBe(composer ? "834px" : "");
    await act(async () => root.render(null));
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(owner.style.getPropertyValue("--conversation-column-width")).toBe("");
  },
);

function editText(editor: HTMLElement, text: string) {
  editor.textContent = text;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
}

it.each([
  { paths: undefined, kept: undefined, scans: 0 },
  { paths: ["/legacy.ts"], kept: ["/legacy.ts"], scans: 0 },
  {
    paths: ["/keep.ts", "/other/keep.ts", "/gone.ts", "/legacy.ts", "/other/legacy.ts", "/example.ts"],
    kept: ["/keep.ts", "/legacy.ts"],
    scans: 1,
  },
])("rechecks reference warnings for $paths in $scans parses", async ({ paths, kept, scans }) => {
  const drafts = new ComposerDraftStore();
  const warning = (path: string) => `引用已失效，原文已保留：${path}`;
  drafts.set("references", {
    text: "[keep](/keep.ts) [other](/other/keep.ts) [gone](/gone.ts) [legacy](/other/legacy.ts) [example](/example.ts)",
    fileReferences: ["/legacy.ts"],
    attachments: [],
    pending: 0,
    warnings: paths?.map(warning),
  });
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "references",
        busy: false,
        draftStorage: drafts,
        onSubmit: async () => {},
        onStop() {},
      }),
    ),
  );
  const parse = vi.spyOn(composerInput, "parseMentions");
  await act(async () => {
    editText(element(".mention-editor"), "[keep](/keep.ts) `[example](/example.ts)`");
    // Count only the input handler, before the editor renders its chips.
    expect(parse).toHaveBeenCalledTimes(scans);
  });
  expect(drafts.get("references")?.warnings).toEqual(kept?.map(warning));
});

it("removing an independent reference clears only its warning", () => {
  const drafts = new ComposerDraftStore();
  const keep = "引用已失效，原文已保留：/keep.ts";
  const notice = "其他草稿提示";
  const draft = {
    text: "[keep](/keep.ts)",
    fileReferences: ["/other/keep.ts"],
    warnings: [keep, "引用已失效，原文已保留：/other/keep.ts", notice],
    attachments: [],
    pending: 0,
  };
  drafts.set("references", draft);
  drafts.set("references", { ...draft, fileReferences: [] });
  expect(drafts.get("references")?.warnings).toEqual([keep, notice]);
});

it("deleting restored mentions cannot send a hidden path and undo restores each reference once", async () => {
  const drafts = new ComposerDraftStore();
  const paths = ["/sample file.txt:5:3", "/folder/"];
  const text = "[样例](</sample file.txt:5:3>) [目录](/folder/) [重复](/folder/)";
  drafts.set("restored", { text, attachments: [], fileReferences: paths, pending: 0 });
  const onSubmit = vi.fn(async () => {});
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "restored",
        busy: false,
        draftStorage: drafts,
        onSubmit,
        onStop() {},
      }),
    ),
  );
  await frame();
  const editor = element(".mention-editor");
  expect(editor.querySelectorAll(".inline-mention.file")).toHaveLength(3);
  await act(async () => editText(editor, ""));
  const press = (key: string, metaKey = false) =>
    act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true }));
    });
  await press("Enter");
  expect(onSubmit).not.toHaveBeenCalled();
  await press("z", true);
  expect(drafts.get("restored")?.text).toBe(text);
  await press("Enter");
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
    text,
    expect.objectContaining({ fileReferences: paths }),
    expect.any(Object),
  );
  await press("z", true);
  expect(drafts.get("restored")?.text).toBe("");
  expect(editor.textContent).toBe("");
  await press("ArrowUp");
  expect(drafts.get("restored")?.text).toBe(text);
  await press("ArrowDown");
  expect(drafts.get("restored")?.text).toBe("");
  await press("z", true);
  expect(drafts.get("restored")?.text).toBe(text);
});

it("adding a file suggestion preserves independent references, including code examples", async () => {
  const drafts = new ComposerDraftStore();
  const independent = "/legacy.ts";
  drafts.set("restored", {
    text: "`[示例](/legacy.ts)`",
    attachments: [],
    fileReferences: [independent],
    pending: 0,
  });
  const onSubmit = vi.fn(async () => {});
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "restored",
        busy: false,
        draftStorage: drafts,
        context: {
          searchFiles: async () => [
            { name: "next.ts", path: "next.ts", absolutePath: "/next.ts", type: "file" as const },
          ],
          readAttachment: vi.fn(),
          importAttachment: vi.fn(),
          removeAttachment: vi.fn(),
          pickAttachments: vi.fn(),
        },
        onSubmit,
        onStop() {},
      }),
    ),
  );
  await frame();
  const editor = element(".mention-editor");
  await act(async () => editText(editor, "@next"));
  await act(async () => element(".file-option").click());
  expect(element(".inline-mention.file").textContent).toBe("next.ts");
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
    "[next.ts](/next.ts) ",
    expect.objectContaining({ fileReferences: [independent, "/next.ts"] }),
    expect.any(Object),
  );
});

it("undo and redo after switching tasks only use the selected draft's edits", async () => {
  const drafts = new ComposerDraftStore();
  const initial = { attachments: [], fileReferences: [], pending: 0 };
  const privateText = "A 的草稿 [a.txt](/private/a.txt)";
  drafts.set("A", { ...initial, text: privateText });
  drafts.set("B", { ...initial, text: "B 后一版" });
  drafts.history("B").record({ text: "B 前一版", selection: [1, 1] }, "B 后一版");
  const show = async (sessionId: string) => {
    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          sessionId,
          busy: false,
          draftStorage: drafts,
          onSubmit: async () => {},
          onStop() {},
        }),
      );
    });
    await frame();
  };
  const undo = (redo = false) =>
    act(async () => {
      element(".mention-editor").dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: redo, bubbles: true }),
      );
    });
  await show("A");
  await show("B");
  await undo();
  expect(drafts.get("B")?.text).toBe("B 前一版");
  expect(element(".mention-editor").textContent).toBe("B 前一版");
  await show("A");
  await undo();
  expect(drafts.get("A")?.text).toBe(privateText);
  await show("B");
  await undo(true);
  expect(drafts.get("B")?.text).toBe("B 后一版");
  await show("empty");
  await undo();
  expect(drafts.get("empty")?.text).toBe("");
});

it.each(["remount", "references", "files", "deleted", "failed", "question"])(
  "keeps a queue withdrawal scoped to its draft through %s",
  async (mode) => {
    const store = await import("../src/renderer/store.ts");
    const { drafts } = store;
    const id = `withdraw-${mode}`;
    const initial = { text: "", fileReferences: [], selection: [0, 0], revision: 4 };
    const file = { id: "file", name: "sample.txt", size: 1, mimeType: "text/plain", path: "/sample.txt" };
    const item = {
      id: "queued",
      state: "queued" as const,
      text: "queued original",
      attachments: [file],
      fileReferences: [],
      selection: { provider: "fake", modelId: "fake", reasoning: "none" },
    };
    const release = Promise.withResolvers<void>();
    const saveDraft = vi.fn(async () => ({ ok: true }));
    const editQueuedInput = vi.fn(async () => {
      await release.promise;
      if (mode === "failed") throw new Error("withdraw failed");
      return { ok: true, value: { item, draft: { ...initial, text: item.text, revision: 5 } } };
    });
    vi.stubGlobal("zpi", {
      getDraft: async () => ({ ok: true, value: initial }),
      saveDraft,
      editQueuedInput,
    });
    await store.loadDraft(id);
    const render = (sessionId: string, queued = false) =>
      act(async () =>
        root.render(
          createElement(ChatComposer, {
            sessionId,
            busy: false,
            draftStorage: drafts,
            queue: { autoDrain: false, items: queued ? [item] : [] },
            queueActions: store.queueActions(sessionId),
            onSubmit: async () => {},
            onStop() {},
          }),
        ),
      );
    try {
      await render(id, true);
      vi.useFakeTimers();
      await act(async () => element('[aria-label="编辑"]').click());
      expect(editQueuedInput).toHaveBeenCalledExactlyOnceWith(id, item.id);
      if (mode === "remount") {
        await act(async () => root.render(null));
        await render("other");
        await act(async () => editText(element(".mention-editor"), "independent"));
        expect(drafts.get("other")?.text).toBe("independent");
        await render(id);
        const editor = element(".mention-editor");
        expect(editor.getAttribute("contenteditable")).toBe("false");
        const input = new InputEvent("beforeinput", {
          inputType: "insertText",
          data: "late",
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          editor.dispatchEvent(input);
        });
        expect(input.defaultPrevented).toBe(true);
      } else if (mode === "files") {
        const { addFileToChat } = await import("../src/renderer/workspace-file-tree/FileTreeRow.tsx");
        const { addFileCommentToDraft } = await import("../src/renderer/file-comments.ts");
        await act(async () => {
          addFileToChat(id, "/other.ts", "other.ts", false);
          expect(() =>
            addFileCommentToDraft(drafts, id, "a.ts", "one", { start: 1, end: 1 }, "keep note", "c"),
          ).toThrow("取回");
        });
      } else {
        await act(async () => {
          store.addConversationSelection({ text: "one" }, id, false);
          store.addConversationSelection({ text: "two" }, id, false);
        });
      }
      const option = document.createElement("button");
      if (mode === "question") {
        const dialog = document.createElement("dialog");
        dialog.open = true;
        dialog.append(option);
        document.body.append(dialog);
        option.focus();
      }
      if (mode === "deleted") {
        await act(async () => root.render(null));
        store.forgetDiscardedDraft(id);
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(saveDraft).not.toHaveBeenCalled();
      await act(async () => {
        release.resolve();
        await vi.advanceTimersByTimeAsync(250);
      });
      if (mode === "deleted") {
        expect(drafts.has(id)).toBe(false);
        expect(saveDraft).not.toHaveBeenCalled();
        return;
      }
      const text =
        mode === "failed"
          ? ""
          : mode === "files"
            ? expect.stringMatching(/^queued original .*other\.ts/)
            : item.text;
      const expected = {
        text,
        ...(mode === "remount" || mode === "files" ? {} : { selections: [{ text: "one" }, { text: "two" }] }),
      };
      expect(drafts.get(id)).toMatchObject({ ...expected, attachments: mode === "failed" ? [] : [file] });
      expect(element(".mention-editor").getAttribute("contenteditable")).toBe("true");
      expect(saveDraft).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining(expected));
      if (mode === "question") {
        await frame();
        expect(document.activeElement).toBe(option);
      }
    } finally {
      await act(async () => {
        release.resolve();
        root.render(null);
      });
      store.forgetDiscardedDraft(id);
      drafts.delete("other");
    }
  },
);

it("allows editing the next message through a remount while a normal send is pending", async () => {
  const drafts = new ComposerDraftStore();
  const id = "waiting";
  drafts.set(id, { text: "sending", attachments: [], fileReferences: [], pending: 0 });
  const accepted = Promise.withResolvers<void>();
  const submit = vi.fn(() => accepted.promise);
  const show = () =>
    act(async () =>
      root.render(
        createElement(ChatComposer, {
          sessionId: id,
          busy: false,
          draftStorage: drafts,
          onSubmit: submit,
          onStop() {},
        }),
      ),
    );
  const send = () =>
    act(async () => {
      element(".mention-editor").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  try {
    await show();
    await send();
    await act(async () => root.render(null));
    await show();
    expect(element(".mention-editor").getAttribute("contenteditable")).toBe("true");
    await act(async () => editText(element(".mention-editor"), "next"));
    await send();
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    await act(async () => accepted.resolve());
  }
  expect(drafts.get(id)?.text).toBe("next");
  await send();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(drafts.get(id)?.text).toBe("");
});

it("a pending send only locks its own task across switches", async () => {
  const drafts = new ComposerDraftStore();
  for (const id of ["A", "B"]) drafts.set(id, { text: id, attachments: [], fileReferences: [], pending: 0 });
  const accepted = Promise.withResolvers<void>();
  const send = vi.fn(async (text: string) => {
    if (text === "A") await accepted.promise;
  });
  const submit = async (sessionId: string) => {
    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          sessionId,
          busy: false,
          draftStorage: drafts,
          onSubmit: send,
          onStop() {},
        }),
      );
    });
    await frame();
    await act(async () => {
      element(".mention-editor").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  };
  try {
    await submit("A");
    await submit("B");
    await submit("A");
    expect(send.mock.calls.map(([text]) => text)).toEqual(["A", "B"]);
    expect(drafts.get("B")?.text).toBe("");
    expect(drafts.get("A")?.text).toBe("A");
  } finally {
    await act(async () => accepted.resolve());
  }
  expect(drafts.get("A")?.text).toBe("");
});

it.each([
  ["", "during"],
  ["", "after"],
  ["中文", "during"],
  ["中文", "after"],
])("handles IME completion %j when a send finishes %s composition", async (data, timing) => {
  const draftStorage = new ComposerDraftStore();
  const text = "[file](/sample.ts)尾";
  draftStorage.set("ime", { text, attachments: [], fileReferences: ["/sample.ts"], pending: 0 });
  const sent = Promise.withResolvers<void>();
  const props = { sessionId: "ime", busy: false, draftStorage, onSubmit: () => sent.promise, onStop() {} };
  await act(async () => root.render(createElement(ChatComposer, props)));
  await frame();
  const editor = element(".mention-editor");
  const composing = document.createTextNode("中文");
  const backspace = () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
  };
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    editor.insertBefore(composing, editor.lastChild);
  });
  if (timing === "during") await act(async () => sent.resolve());
  await act(async () => {
    if (data) window.getSelection()?.collapse(composing, data.length);
    else {
      composing.remove();
      window.getSelection()?.collapse(editor.lastChild, 1);
    }
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
    if (!data && timing === "during") backspace();
  });
  if (timing === "after") {
    await act(async () => sent.resolve());
    if (!data) await act(async () => backspace());
  }
  await frame();
  if (!data) {
    expect(editor.textContent).toBe("");
    expect(draftStorage.get("ime")).toMatchObject({ text: "", fileReferences: [] });
  } else {
    expect(draftStorage.get("ime")?.text).toBe("[file](/sample.ts)中文尾");
    expect(window.getSelection()?.anchorOffset).toBe(2);
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    expect(draftStorage.get("ime")?.text).toBe(text);
  }
});

it.each([
  ["Enter", ""],
  ["Shift+Enter", "前中文\n尾"],
  ["Backspace", "前中尾"],
  ["Delete", "前中文"],
  ["switch", "前中文尾"],
  ["unconfirmed", "前尾"],
] as const)("handles %s before the first frame after an IME composition", async (action, expected) => {
  const drafts = new ComposerDraftStore();
  const onSubmit = vi.fn(async () => {});
  drafts.set("ime", { text: "前尾", attachments: [], fileReferences: [], pending: 0, selection: [1, 1] });
  const show = (sessionId: string) =>
    act(async () => {
      root.render(
        createElement(ChatComposer, { sessionId, busy: false, draftStorage: drafts, onSubmit, onStop() {} }),
      );
    });
  await show("ime");
  await frame();
  const editor = element(".mention-editor");
  const key = (key: string, flags: KeyboardEventInit = {}) =>
    editor.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...flags }));
  await act(async () => {
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    editor.textContent = "前中文尾";
    window.getSelection()?.collapse(editor.firstChild, 3);
    editor.dispatchEvent(
      new InputEvent("input", {
        inputType: "insertCompositionText",
        data: "中文",
        isComposing: true,
        bubbles: true,
      }),
    );
    key("Enter", { isComposing: true });
    key("Enter", { keyCode: 229 });
  });
  expect(editor.dataset.composing).toBe("true");
  expect(drafts.get("ime")?.text).toBe("前尾");
  expect(onSubmit).not.toHaveBeenCalled();
  if (action !== "unconfirmed") {
    await act(async () => {
      editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
    });
  }
  if (action === "switch" || action === "unconfirmed") {
    await show("other");
    await frame();
    expect(drafts.get("other")?.text).toBe("");
    await show("ime");
  } else {
    await act(async () => {
      if (action === "Shift+Enter") key("Enter", { shiftKey: true });
      else key(action);
    });
  }
  await frame();
  expect(drafts.get("ime")?.text).toBe(expected);
  if (action === "Enter")
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("前中文尾", expect.any(Object), expect.any(Object));
  else expect(onSubmit).not.toHaveBeenCalled();
});

it("ignores Enter auto-repeat while selecting a suggestion or retrying a failed submission", async () => {
  const drafts = new ComposerDraftStore();
  const onSubmit = vi.fn(async () => {
    throw new Error("send failed");
  });
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "enter-repeat",
        busy: false,
        draftStorage: drafts,
        suggestions: [
          { name: "alpha", description: "a", insert: "@alpha ", group: "子智能体" },
          { name: "alpine", description: "b", insert: "@alpine ", group: "子智能体" },
        ],
        onSubmit,
        onStop() {},
      }),
    ),
  );
  const editor = element(".mention-editor");
  const key = async (key: string, repeat: boolean, shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key, repeat, shiftKey, bubbles: true, cancelable: true });
    await act(async () => {
      editor.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  };
  await act(async () => editText(editor, "@al"));
  await key("ArrowDown", true);
  await key("Enter", true);
  expect(drafts.get("enter-repeat")?.text).toBe("@al");
  await key("Enter", false);
  expect(drafts.get("enter-repeat")?.text).toBe("@alpine ");
  await key("Enter", true);
  expect(onSubmit).not.toHaveBeenCalled();
  await key("Enter", false);
  await key("Enter", true);
  await key("Enter", true);
  expect(onSubmit).toHaveBeenCalledOnce();
  await key("Enter", false);
  expect(onSubmit).toHaveBeenCalledTimes(2);
  await key("Enter", true, true);
  expect(drafts.get("enter-repeat")?.text).toContain("\n");
});

it("bot suggestions work without a file service and ignore IME Enter until selection is committed", async () => {
  const drafts = new ComposerDraftStore();
  const onSubmit = vi.fn(async () => {});
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "bot-mention",
        busy: false,
        draftStorage: drafts,
        suggestions: [{ name: "reviewer", description: "检查代码", insert: "@reviewer ", group: "子智能体" }],
        onSubmit,
        onStop() {},
      }),
    ),
  );
  await frame();
  const editor = element(".mention-editor");
  await act(async () => {
    editor.textContent = "@rev";
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
  expect(element('[role="option"]').textContent).toBe("reviewer检查代码");
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
  });
  expect(drafts.get("bot-mention")?.text).toBe("@rev");
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
  expect(drafts.get("bot-mention")?.text).toBe("@reviewer ");
  expect(drafts.get("bot-mention")?.fileReferences).toEqual([]);
  expect(container.querySelector('[role="listbox"]')).toBeNull();
  expect(element(".inline-mention.subagent").dataset.markdown).toBe("@reviewer");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("normal chat keeps warning timers while typing and clears warnings on expiry or send", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const drafts = new ComposerDraftStore();
  const draft = { text: "保留草稿", attachments: [], fileReferences: [], pending: 0, error: "附件太多" };
  drafts.set("notice", draft);
  const sent = Promise.withResolvers<void>();
  const onSubmit = vi.fn(() => sent.promise);
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "notice",
        busy: false,
        draftStorage: drafts,
        onSubmit,
        onStop() {},
      }),
    ),
  );
  expect(container.querySelectorAll(".composer-actions .input-notice button")).toHaveLength(1);
  const editor = element(".mention-editor");
  const type = (text: string) =>
    act(async () => {
      editor.textContent = text;
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    });
  await act(async () => vi.advanceTimersByTime(1000));
  await type("保留草稿a");
  expect(drafts.get("notice")?.text).toBe("保留草稿a");
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  expect(container.querySelector(".input-notice-trigger")).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(2000));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  await act(async () => vi.advanceTimersByTime(1000));
  await type("保留草稿ab");
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  expect(container.querySelector(".input-notice-trigger")).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(3999));
  expect(container.querySelector(".input-notice-trigger")).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(1));
  expect(container.querySelector(".input-notice")).toBeNull();
  expect(drafts.get("notice")?.text).toBe("保留草稿ab");
  await act(async () => drafts.set("notice", { ...draft }));
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>("button.send")?.click());
  expect(onSubmit).toHaveBeenCalledOnce();
  expect(container.querySelector(".input-notice")).toBeNull();
  await act(async () => sent.resolve());
});

it.each(["immediate", "guide"] as const)(
  "modified click respects the %s preference for one submission",
  async (interactionBehavior) => {
    const drafts = new ComposerDraftStore();
    drafts.set("followup", { text: "new instruction", attachments: [], fileReferences: [], pending: 0 });
    const onSubmit = vi.fn(async () => {});
    await act(async () =>
      root.render(
        createElement(ChatComposer, {
          sessionId: "followup",
          busy: true,
          interactionBehavior,
          primaryModifier: "Meta",
          draftStorage: drafts,
          onSubmit,
          onStop() {},
        }),
      ),
    );
    const send = element("button.send");
    expect(send.getAttribute("aria-label")).toBe("加入队列");
    await act(async () => {
      send.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith(
      "new instruction",
      {
        attachments: [],
        fileReferences: [],
        ...(interactionBehavior === "immediate" ? { immediate: true } : { delivery: "guide" }),
      },
      expect.anything(),
    );
  },
);

it("a queued command can be sent once the run ends in guide mode", async () => {
  const sendNow = vi.fn(async () => {});
  const action = async () => {};
  const render = (busy: boolean) =>
    act(async () =>
      root.render(
        createElement(ConversationQueuePanel, {
          busy,
          interactionBehavior: "guide",
          queue: {
            autoDrain: false,
            items: [
              {
                id: "command",
                text: "/compact",
                state: "queued",
                attachments: [],
                fileReferences: [],
                selection: { provider: "fake", modelId: "fake", reasoning: "none" },
              },
            ],
          },
          actions: { sendNow, remove: action, edit: action, move: action, resume: action },
          onError: (error) => {
            throw error;
          },
        }),
      ),
    );
  await render(true);
  const button = element("button.queue-now") as HTMLButtonElement;
  expect(button.textContent).toBe("引导");
  expect(button.disabled).toBe(true);
  await render(false);
  expect(button.textContent).toBe("发送");
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(sendNow).toHaveBeenCalledExactlyOnceWith("command", "guide");
});

it("repeated normal-chat send failures reopen the details for a fresh interval", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const drafts = new ComposerDraftStore();
  drafts.set("retry-notice", { text: "重试", attachments: [], fileReferences: [], pending: 0 });
  const onSubmit = async () => {
    const draft = drafts.get("retry-notice");
    if (draft) drafts.set("retry-notice", { ...draft, error: "发送失败" });
    throw new Error("发送失败");
  };
  await act(async () =>
    root.render(
      createElement(ChatComposer, {
        sessionId: "retry-notice",
        busy: false,
        draftStorage: drafts,
        onSubmit,
        onStop() {},
      }),
    ),
  );
  const send = () => act(async () => container.querySelector<HTMLButtonElement>("button.send")?.click());
  await send();
  await act(async () => vi.advanceTimersByTime(3000));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  await send();
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(3000));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  expect(drafts.get("retry-notice")?.error).toBe("发送失败");
});
