import type { ClipboardEvent, CompositionEvent, KeyboardEvent } from "react";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { EditorHistory } from "./editor-history.ts";
import { displayReferences, referenceStyle } from "./Reference.tsx";
export interface MentionEditorHandle {
  focus(options?: FocusOptions): void;
  setSelectionRange(start: number, end: number): void;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}
function text(node: Node): string {
  if (node instanceof HTMLElement && node.dataset.markdown) return node.dataset.markdown;
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node instanceof HTMLBRElement) return node.dataset.editorTail ? "" : "\n";
  return Array.from(node.childNodes)
    .map((child, i) => `${i && child instanceof HTMLDivElement ? "\n" : ""}${text(child)}`)
    .join("");
}
function offset(root: HTMLElement, node: Node | null, position: number): number {
  if (!node || !root.contains(node)) return text(root).length;
  let found = false,
    length = 0;
  const walk = (current: Node) => {
    if (found) return;
    if (current === node) {
      length +=
        current.nodeType === Node.TEXT_NODE
          ? position
          : Array.from(current.childNodes)
              .slice(0, position)
              .reduce((sum, c) => sum + text(c).length, 0);
      found = true;
      return;
    }
    if (
      current.nodeType === Node.TEXT_NODE ||
      current instanceof HTMLBRElement ||
      (current instanceof HTMLElement && current.dataset.markdown)
    ) {
      length += text(current).length;
      return;
    }
    for (const child of current.childNodes) walk(child);
  };
  walk(root);
  return length;
}
function selection(root: HTMLElement): [number, number] {
  const selected = window.getSelection();
  const start = offset(root, selected?.anchorNode ?? null, selected?.anchorOffset ?? 0);
  const end = offset(root, selected?.focusNode ?? null, selected?.focusOffset ?? 0);
  return [Math.min(start, end), Math.max(start, end)];
}
function resetCaret(root: HTMLElement | null) {
  for (const animation of root?.getAnimations() ?? [])
    if (animation instanceof CSSAnimation && animation.animationName === "composer-caret")
      animation.currentTime = 0;
}
function setSelection(root: HTMLElement, start: number, end: number) {
  const find = (target: number): [Node, number] => {
    let used = 0,
      found: [Node, number] | undefined;
    const walk = (node: Node) => {
      if (found) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const length = text(node).length;
        if (target <= used + length) found = [node, Math.max(0, target - used)];
        else used += length;
      } else if (node instanceof HTMLElement && node.dataset.markdown && node.parentNode) {
        const length = text(node).length;
        if (target <= used + length)
          found = [
            node.parentNode,
            Array.from(node.parentNode.childNodes).indexOf(node as ChildNode) + (target > used ? 1 : 0),
          ];
        else used += length;
      } else for (const child of node.childNodes) walk(child);
    };
    walk(root);
    return found ?? [root, root.childNodes.length];
  };
  const range = document.createRange();
  const a = find(start),
    b = find(end);
  range.setStart(...a);
  range.setEnd(...b);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  // Programmatic selection changes do not reveal the caret like native typing does.
  // Scroll only the editor, keeping the surrounding conversation in place.
  const caretRange = range.cloneRange();
  caretRange.collapse(false);
  let caret = caretRange.getBoundingClientRect();
  // Chromium gives a collapsed range after a final newline no rectangle.
  if (!caret.height && end === text(root).length)
    caret = root.querySelector("br[data-editor-tail]")?.getBoundingClientRect() ?? caret;
  const viewport = root.getBoundingClientRect();
  if (caret.height) {
    if (caret.top < viewport.top) root.scrollTop += caret.top - viewport.top;
    else if (caret.bottom > viewport.bottom) root.scrollTop += caret.bottom - viewport.bottom;
  }
}
export const MentionEditor = forwardRef<
  MentionEditorHandle,
  {
    value: string;
    disabled?: boolean;
    placeholder?: string;
    history?: EditorHistory;
    initialSelection?: [number, number];
    commandNames?: readonly string[];
    subagentNames?: readonly string[];
    onBlur?(): void;
    onFile?(path: string): void;
    onSelection?(selection: [number, number]): void;
    onChange(value: string, caret: number): void;
    onPaste(event: ClipboardEvent<HTMLDivElement>): void;
    onKeyDown(event: KeyboardEvent<HTMLDivElement>): void;
    onCompositionStart(event: CompositionEvent<HTMLDivElement>): void;
    onCompositionEnd(event: CompositionEvent<HTMLDivElement>): void;
  }
>(
  (
    {
      value,
      disabled = false,
      placeholder = "描述你想完成的工作…",
      history: providedHistory,
      initialSelection,
      commandNames,
      subagentNames,
      onBlur,
      onSelection,
      onFile,
      onChange,
      onPaste,
      onKeyDown,
      onCompositionStart,
      onCompositionEnd,
    },
    ref,
  ) => {
    const [compositionVersion, finishComposition] = useState(0);
    const root = useRef<HTMLDivElement>(null),
      composing = useRef(false);
    const compositionFrame = useRef<number | null>(null);
    const reconcileComposition = () => {
      if (compositionFrame.current === null) return;
      cancelAnimationFrame(compositionFrame.current);
      compositionFrame.current = null;
      finishComposition((version) => version + 1);
    };
    useEffect(
      () => () => {
        if (compositionFrame.current !== null) cancelAnimationFrame(compositionFrame.current);
      },
      [],
    );
    const pendingCaret = useRef<[number, number] | null>(initialSelection ?? null);
    const localHistory = useRef(new EditorHistory());
    const history = providedHistory ?? localHistory.current;
    const { resetVersion } = history;
    const appliedReset = useRef(resetVersion);
    const last = useRef({
      text: value,
      selection: initialSelection ?? ([value.length, value.length] as [number, number]),
    });
    const restoring = useRef(false);
    useEffect(() => {
      const changed = () => {
        const element = root.current;
        if (element && document.activeElement === element) resetCaret(element);
        // IME can move its caret before the canonical text changes. Persist only a matching pair.
        if (!element || composing.current || document.activeElement !== element || text(element) !== value)
          return;
        const positions = selection(element);
        last.current.selection = positions;
        onSelection?.(positions);
      };
      document.addEventListener("selectionchange", changed);
      return () => document.removeEventListener("selectionchange", changed);
    }, [onSelection, value]);
    useImperativeHandle(
      ref,
      () => ({
        focus: (options) => root.current?.focus(options),
        setSelectionRange: (start, end) => {
          pendingCaret.current = [start, end];
          if (root.current && end <= text(root.current).length) {
            setSelection(root.current, start, end);
            pendingCaret.current = null;
          }
        },
        get selectionStart() {
          return root.current?.contains(window.getSelection()?.anchorNode ?? null)
            ? selection(root.current)[0]
            : last.current.selection[0];
        },
        get selectionEnd() {
          return root.current?.contains(window.getSelection()?.anchorNode ?? null)
            ? selection(root.current)[1]
            : last.current.selection[1];
        },
      }),
      [value],
    );
    const reconcileEditor = () => {
      const element = root.current;
      if (!element || composing.current) return;
      const reset = appliedReset.current !== resetVersion;
      if (compositionFrame.current !== null) {
        // A send can clear the draft between compositionend and the next frame.
        if (!reset) return;
        cancelAnimationFrame(compositionFrame.current);
        compositionFrame.current = null;
      }
      if (reset || last.current.text !== value) {
        if (reset) {
          // A consumed draft starts a new undo history, even while the editor stays mounted.
          appliedReset.current = resetVersion;
          pendingCaret.current = initialSelection ?? [value.length, value.length];
        } else if (!restoring.current) history.record(last.current, value);
        last.current = { text: value, selection: pendingCaret.current ?? last.current.selection };
        restoring.current = false;
      }
      const mentions = displayReferences(value, commandNames, subagentNames);
      const rendered = Array.from(element.querySelectorAll<HTMLElement>("[data-markdown]"));
      const tail = element.querySelector("br[data-editor-tail]");
      if (
        text(element) === value &&
        (value.endsWith("\n") ? tail !== null && tail === element.lastChild : tail === null) &&
        mentions.length === rendered.length &&
        mentions.every((mention, i) => mention.markdown === rendered[i].dataset.markdown)
      ) {
        if (pendingCaret.current && document.activeElement === element) {
          setSelection(element, ...pendingCaret.current);
          pendingCaret.current = null;
        }
        return;
      }
      const active = document.activeElement === element,
        caret = pendingCaret.current ?? selection(element);
      const fragment = document.createDocumentFragment();
      let previous = 0;
      for (const mention of mentions) {
        fragment.append(document.createTextNode(value.slice(previous, mention.start)));
        const span = document.createElement("span");
        span.contentEditable = "false";
        span.className = `inline-mention ${mention.kind}`;
        span.dataset.markdown = mention.markdown;
        span.title = mention.path;
        if (mention.kind === "file") span.dataset.filePath = mention.path;
        span.textContent = mention.label;
        for (const [key, value] of Object.entries(
          referenceStyle(mention.kind, mention.kind === "command" ? mention.label : mention.path),
        ))
          span.style.setProperty(key, String(value));
        fragment.append(span);
        previous = mention.end;
      }
      fragment.append(document.createTextNode(value.slice(previous)));
      // A final newline needs a trailing break to give Chromium a visible empty line and caret.
      // This break is only a layout placeholder, not part of the draft.
      if (value.endsWith("\n")) {
        const tail = document.createElement("br");
        tail.dataset.editorTail = "true";
        fragment.append(tail);
      }
      element.replaceChildren(fragment);
      if (active) {
        setSelection(element, ...caret);
        pendingCaret.current = null;
      } else pendingCaret.current = initialSelection ?? [value.length, value.length];
    };
    useLayoutEffect(reconcileEditor, [value, compositionVersion, commandNames, subagentNames, resetVersion]);
    const replaceSelection = (start: number, end: number, inserted: string) => {
      const caret = start + inserted.length;
      const current = last.current.text;
      const next = current.slice(0, start) + inserted + current.slice(end);
      // Identical replacement text does not trigger the layout effect that applies the caret.
      if (next === current && root.current) {
        setSelection(root.current, caret, caret);
        pendingCaret.current = null;
      } else {
        pendingCaret.current = [caret, caret];
      }
      history.record({ text: current, selection: [start, end] }, next);
      last.current = { text: next, selection: [caret, caret] };
      onChange(next, caret);
    };
    useLayoutEffect(() => {
      const element = root.current;
      if (!element) return;
      const beforeInput = (event: InputEvent) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        if (composing.current || event.isComposing || compositionFrame.current !== null) return;
        if (["insertText", "insertReplacementText"].includes(event.inputType) && event.data !== null) {
          event.preventDefault();
          replaceSelection(...selection(element), event.data);
        }
      };
      element.addEventListener("beforeinput", beforeInput);
      return () => element.removeEventListener("beforeinput", beforeInput);
    }, [value, history, onChange, disabled]);
    const change = () => {
      if (!root.current || composing.current) return;
      const next = text(root.current);
      // A send can finish while IME owns the DOM. On cancellation, apply the
      // cleared draft before another key can edit the submitted text.
      if (appliedReset.current !== resetVersion) {
        if (next === last.current.text) {
          reconcileEditor();
          return;
        }
        appliedReset.current = resetVersion;
      }
      const positions = selection(root.current);
      pendingCaret.current = positions;
      history.record(last.current, next);
      last.current = { text: next, selection: positions };
      onChange(next, positions[1]);
    };
    return (
      // biome-ignore lint/a11y/useSemanticElements: Atomic inline mentions require a contenteditable textbox.
      <div
        ref={root}
        role="textbox"
        tabIndex={0}
        aria-label="消息"
        aria-multiline="true"
        data-placeholder={placeholder}
        className="mention-editor"
        contentEditable={!disabled}
        aria-disabled={disabled}
        suppressContentEditableWarning
        onFocus={() => {
          resetCaret(root.current);
          if (root.current && pendingCaret.current) {
            setSelection(root.current, ...pendingCaret.current);
            pendingCaret.current = null;
          }
        }}
        onBlur={() => {
          onBlur?.();
          const element = root.current;
          if (!element || composing.current) return;
          const positions = element.contains(window.getSelection()?.anchorNode ?? null)
            ? selection(element)
            : last.current.selection;
          last.current.selection = positions;
          pendingCaret.current ??= positions;
          onSelection?.(positions);
        }}
        onClick={(event) => {
          const path = (event.target as HTMLElement).closest<HTMLElement>("[data-file-path]")?.dataset
            .filePath;
          if (path) onFile?.(path);
        }}
        onInput={(event) => {
          resetCaret(root.current);
          if (!(event.nativeEvent as InputEvent).isComposing) reconcileComposition();
          change();
        }}
        onKeyDown={(event) => {
          resetCaret(root.current);
          if (disabled) {
            event.preventDefault();
            return;
          }
          // A separate key after IME commit must not be swallowed while awaiting a frame.
          if (!event.nativeEvent.isComposing && event.keyCode !== 229) reconcileComposition();
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key.toLowerCase() === "z" &&
            !composing.current &&
            root.current
          ) {
            event.preventDefault();
            const current = { text: last.current.text, selection: selection(root.current) };
            const next = event.shiftKey ? history.redo(current) : history.undo(current);
            if (next) {
              restoring.current = true;
              pendingCaret.current = next.selection;
              onChange(next.text, next.selection[1]);
            }
            return;
          }
          onKeyDown(event);
          if (
            event.defaultPrevented ||
            !root.current ||
            composing.current ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return;
          if (event.key === "Enter" && event.shiftKey) {
            event.preventDefault();
            replaceSelection(...selection(root.current), "\n");
            return;
          }
          if (
            (event.key !== "Backspace" && event.key !== "Delete") ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          )
            return;
          event.preventDefault();
          let [start, end] = selection(root.current);
          const current = last.current.text;
          if (start === end) {
            // One Unicode code point occupies at most two UTF-16 code units.
            if (event.key === "Backspace")
              start -= Array.from(current.slice(Math.max(0, start - 2), start)).at(-1)?.length ?? 0;
            else end += Array.from(current.slice(end, end + 2))[0]?.length ?? 0;
          }
          for (const mention of displayReferences(current, commandNames, subagentNames))
            if (start < mention.end && end > mention.start) {
              start = Math.min(start, mention.start);
              end = Math.max(end, mention.end);
            }
          replaceSelection(start, end, "");
        }}
        onCompositionStart={(event) => {
          reconcileComposition();
          root.current?.setAttribute("data-composing", "true");
          if (root.current) last.current = { text: text(root.current), selection: selection(root.current) };
          composing.current = true;
          onCompositionStart(event);
        }}
        onCompositionEnd={(event) => {
          // Publish the committed text before another key or a task switch. Only
          // DOM reconciliation waits for Chromium's final input and native caret.
          composing.current = false;
          root.current?.removeAttribute("data-composing");
          onCompositionEnd(event);
          compositionFrame.current = requestAnimationFrame(reconcileComposition);
          change();
        }}
        onPaste={(event) => {
          resetCaret(root.current);
          if (disabled) {
            event.preventDefault();
            return;
          }
          onPaste(event);
          if (event.defaultPrevented || !root.current) return;
          event.preventDefault();
          const [start, end] = selection(root.current);
          const inserted = event.clipboardData.getData("text/plain");
          replaceSelection(start, end, inserted);
        }}
        onCopy={(event) => {
          if (!root.current) return;
          const [start, end] = selection(root.current);
          if (start === end) return;
          event.preventDefault();
          event.clipboardData.setData("text/plain", last.current.text.slice(start, end));
        }}
        onCut={(event) => {
          resetCaret(root.current);
          if (disabled) {
            event.preventDefault();
            return;
          }
          if (!root.current) return;
          const [start, end] = selection(root.current);
          event.preventDefault();
          event.clipboardData.setData("text/plain", last.current.text.slice(start, end));
          replaceSelection(start, end, "");
        }}
      />
    );
  },
);
