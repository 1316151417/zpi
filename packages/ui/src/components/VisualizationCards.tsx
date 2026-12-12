import { visualizationSizeError } from "@zpi-dev/builtin-plugins/visualization";
import type { VisualizationPart } from "@zpi-dev/builtin-plugins/visualization-references";
import { CircleAlert, TriangleAlert } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { RunView, VisualizationDraft } from "../types.ts";
import { isVisualizationBlock, visualizationToolPreview } from "./tool-input-preview.ts";
import type { ToolView } from "./tool-presentation.ts";

export interface VisualizationServices {
  url: string;
  openLink(url: string): void;
  interact(sessionId: string): void;
  showImageMenu(png: Uint8Array): Promise<void>;
  read(sessionId: string, runId: string, artifactId: string): Promise<string>;
  drafts(sessionId: string, runId: string): Promise<VisualizationDraft[]>;
  regenerate(sessionId: string, title: string): Promise<void>;
}

const previewInterval = 150;
const noDrafts: VisualizationDraft[] = [];

// The model often starts with an unfinished tag or its stylesheet. Wait for
// something the user can see before reserving an iframe in the conversation.
function hasPreviewContent(html: string) {
  let body = html.trimStart();
  while (body.startsWith("<!--") || /^<style\b/i.test(body)) {
    const closing = body.startsWith("<!--") ? /-->/ : /<\/style\s*>/i;
    const end = closing.exec(body);
    if (!end) return false;
    body = body.slice(end.index + end[0].length).trimStart();
  }
  return body.length > 0 && (!body.startsWith("<") || /^<[a-z][^>]*>/i.test(body));
}

// Adapted from pi-generative-ui's WidgetSession coalescing and final flush.
function useStreamingPreview(block: ToolView | undefined, running: boolean, readFailed: boolean) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [preview, setPreview] = useState<ReturnType<typeof visualizationToolPreview>>();
  const flush = useEffectEvent(() => {
    timer.current = undefined;
    const next = block && visualizationToolPreview(block);
    if (next) setPreview(next);
  });
  const args = block?.argsText;
  const saved = Boolean(block?.visualization) && !readFailed;
  const streaming = running && !block?.isError && !block?.visualization;
  const schedule = useEffectEvent((live: boolean, useArtifact: boolean) => {
    if (live) {
      if (timer.current === undefined) timer.current = setTimeout(flush, preview ? previewInterval : 0);
      return;
    }
    // Flush the last delta on a live transition. A cold completed card can
    // read its artifact directly, and only needs tool arguments if that fails.
    const pending = timer.current !== undefined;
    clearTimeout(timer.current);
    timer.current = undefined;
    if (!useArtifact || pending || preview) flush();
  });
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );
  useEffect(() => {
    if (args) schedule(streaming, saved);
  }, [args, saved, streaming]);
  return preview;
}

const VisualizationFrame = memo(function VisualizationFrame({
  services,
  sessionId,
  title,
  html,
  final,
  onReload,
}: {
  services: VisualizationServices;
  sessionId: string;
  title: string;
  html: string;
  final: boolean;
  onReload: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [load, setLoad] = useState(0);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(120);
  const [failure, setFailure] = useState<"load" | "script">();
  const [imageError, setImageError] = useState(false);
  const handleAction = useEffectEvent((action: unknown) => {
    if (action === "interaction") services.interact(sessionId);
    else if (action === "image-error") setImageError(true);
    else if (action instanceof ArrayBuffer) {
      setImageError(false);
      void services.showImageMenu(new Uint8Array(action)).catch(() => setImageError(true));
    } else if (typeof action === "string" && /^https?:\/\//i.test(action)) {
      const link = URL.parse(action);
      if (link) services.openLink(link.href);
    }
  });
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow) return;
      if (event.data?.type === "zpi:widget:ready") {
        setReady(true);
        setFailure((previous) => (previous === "load" ? undefined : previous));
      }
      if (event.data?.type === "zpi:widget:error") setFailure("script");
      if (event.data?.type === "zpi:widget:height" && Number.isFinite(event.data.height))
        setHeight(Math.min(1600, Math.max(48, Math.ceil(event.data.height))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useEffect(() => {
    if (ready) return;
    if (load) frame.current?.contentWindow?.postMessage({ type: "zpi:widget:hello" }, "*");
    const timer = setTimeout(() => setFailure("load"), 10000);
    return () => clearTimeout(timer);
  }, [load, ready]);
  useEffect(() => {
    const element = frame.current;
    if (!ready || !element?.contentWindow) return;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (event: MessageEvent<unknown>) => {
      if (element.isConnected && element.checkVisibility()) handleAction(event.data);
    };
    element.contentWindow.postMessage({ type: "zpi:widget:action-channel" }, "*", [port2]);
    return () => port1.close();
  }, [ready]);
  useEffect(() => {
    if (!ready) return;
    const host = document.documentElement;
    const send = () => {
      const fontSize = Number.parseFloat(getComputedStyle(host).getPropertyValue("--ui-font-size"));
      frame.current?.contentWindow?.postMessage(
        { type: "zpi:widget:appearance", theme: host.dataset.theme, fontSize },
        "*",
      );
    };
    send();
    const appearance = new MutationObserver(send);
    appearance.observe(host, { attributes: true, attributeFilter: ["data-theme", "style"] });
    return () => appearance.disconnect();
  }, [ready]);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage({ type: "zpi:widget:update", html, final }, "*");
  }, [ready, html, final]);
  return (
    <>
      <iframe
        ref={frame}
        title={title}
        src={services.url}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{ height }}
        onLoad={() => {
          setReady(false);
          setLoad((previous) => previous + 1);
        }}
      />
      {imageError && (
        <p className="visualization-status" role="alert">
          无法复制这张图片，请重试。
        </p>
      )}
      {failure && (
        <div className="visualization-actions">
          <span className="visualization-status" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            {failure === "script" ? "卡片交互运行失败" : "卡片未能载入"}
          </span>
          <button type="button" className="visualization-retry" onClick={onReload}>
            重新加载
          </button>
        </div>
      )}
    </>
  );
});

function interruptedStatus(block: ToolView | undefined, hasPreview: boolean) {
  if (block?.isError && block.output === visualizationSizeError)
    return hasPreview ? "内容超过 256 KiB，已保留上一次预览" : "内容超过 256 KiB，无法显示预览";
  return hasPreview ? "生成已中断 · 仅预览" : "可视化生成失败";
}

// React moves keyed siblings with insertBefore, which reloads an iframe even
// when its DOM identity survives. Let React move an inert anchor and position
// the live section next to it without disconnecting its browsing context.
function CardSurface({ title, children }: { title: string; children: ReactNode }) {
  const anchor = useRef<HTMLTemplateElement>(null);
  const [section] = useState(() => {
    const element = document.createElement("section");
    element.className = "visualization-card";
    element.dataset.testid = "visualization-card";
    return element;
  });
  useLayoutEffect(() => {
    const target = anchor.current;
    const parent = target?.parentElement;
    if (!target || !parent) return;
    if (section.getAttribute("aria-label") !== title) section.setAttribute("aria-label", title);
    if (section.nextSibling === target) return;
    if (section.isConnected && parent.moveBefore) parent.moveBefore(section, target);
    else parent.insertBefore(section, target);
  });
  useLayoutEffect(() => () => section.remove(), [section]);
  return (
    <>
      <template ref={anchor} />
      {createPortal(children, section)}
    </>
  );
}

function VisualizationCard({
  sessionId,
  runId,
  services,
  block,
  draft,
  running,
}: {
  sessionId: string;
  runId: string;
  services: VisualizationServices;
  block?: ToolView;
  draft?: VisualizationDraft;
  running: boolean;
}) {
  const artifact = block?.visualization;
  const [retryState, setRetryState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [loaded, setLoaded] = useState<{ id: string; attempt: number; html?: string }>();
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((previous) => previous + 1), []);
  const artifactId = artifact?.id;
  useEffect(() => {
    if (!artifactId) return;
    let current = true;
    void services.read(sessionId, runId, artifactId).then(
      (html) => {
        if (current) setLoaded({ id: artifactId, attempt, html });
      },
      () => {
        if (current) setLoaded({ id: artifactId, attempt });
      },
    );
    return () => {
      current = false;
    };
  }, [artifactId, services, sessionId, runId, attempt]);
  const result = artifact && loaded?.id === artifact.id && loaded.attempt === attempt ? loaded : undefined;
  const complete = result?.html !== undefined;
  const readFailed = result !== undefined && !complete;
  const stream = useStreamingPreview(block, running, readFailed);
  // A failed tool result may only contain a prefix of the last checkpoint.
  const preview = draft && (!stream || draft.html.startsWith(stream.html)) ? draft : stream;
  const title = artifact?.title ?? preview?.title ?? "可视化";
  const html = result?.html ?? (preview && hasPreviewContent(preview.html) ? preview.html : undefined);
  const interrupted = !artifact && (block?.isError || !running);
  if (!html && !artifact && !block?.isError && !running) return null;
  const status = readFailed
    ? "可视化内容不可用"
    : artifact && !complete && !running
      ? "正在载入可视化"
      : interrupted
        ? interruptedStatus(block, Boolean(html))
        : undefined;
  if (!html && !status) return null;
  return (
    <CardSurface title={title}>
      {html && (
        <VisualizationFrame
          key={attempt}
          services={services}
          sessionId={sessionId}
          title={title}
          html={html}
          final={complete}
          onReload={reload}
        />
      )}
      {status && (
        <div className="visualization-actions">
          <span className="visualization-status" role="status">
            {(readFailed || interrupted) && <TriangleAlert size={15} aria-hidden="true" />}
            {status}
          </span>
          {readFailed && (
            <button type="button" className="visualization-retry" onClick={reload}>
              重新加载
            </button>
          )}
          {interrupted && (
            <button
              type="button"
              className="visualization-retry"
              disabled={retryState === "sending" || retryState === "sent"}
              onClick={() => {
                setRetryState("sending");
                void services.regenerate(sessionId, title).then(
                  () => setRetryState("sent"),
                  () => setRetryState("error"),
                );
              }}
            >
              {retryState === "sent" ? "已发起重新生成" : "重新生成"}
            </button>
          )}
        </div>
      )}
      {retryState === "error" && (
        <p className="visualization-status" role="alert">
          无法开始重新生成，请检查任务状态后重试。
        </p>
      )}
    </CardSurface>
  );
}

export function VisualizationCards({
  sessionId,
  run,
  services,
  parts,
  renderText,
}: {
  sessionId: string;
  run: RunView;
  services: VisualizationServices;
  parts?: VisualizationPart[];
  renderText: (text: string, index: number) => ReactNode;
}) {
  const running = run.status === "running";
  const [saved, setSaved] = useState<{ runId: string; drafts: VisualizationDraft[] }>();
  const { runId } = run;
  const recoverable =
    !running &&
    (run.status !== "completed" ||
      run.orderedBlocks.some((block) => isVisualizationBlock(block) && block.isError));
  useEffect(() => {
    if (!recoverable) return;
    let current = true;
    void services.drafts(sessionId, runId).then(
      (drafts) => {
        if (current && drafts.length) setSaved({ runId, drafts });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [recoverable, sessionId, runId, services]);
  const drafts = recoverable && saved?.runId === runId ? saved.drafts : noDrafts;
  const pending = new Map(drafts.map((draft) => [draft.id, draft]));
  const calls = new Map(drafts.filter((draft) => draft.toolCallId).map((draft) => [draft.toolCallId, draft]));

  // A marker can only place a successful call from this run. Never read an
  // artifact by a model-supplied ID. Keep the tool block key across placement.
  const referenced = new Set(parts?.flatMap((part) => (part.kind === "card" ? [part.id] : [])));
  const cards = new Map<string, ReactNode>();
  const output: ReactNode[] = [];
  for (const block of run.orderedBlocks) {
    if (!isVisualizationBlock(block)) continue;
    const draft = pending.get(block.id) ?? calls.get(block.toolCallId);
    if (draft) pending.delete(draft.id);
    const card = (
      <VisualizationCard key={block.id} {...{ sessionId, runId, services, block, draft, running }} />
    );
    const id = block.visualization?.id;
    if (id && block.status === "completed" && !block.isError && referenced.has(id)) cards.set(id, card);
    else output.push(card);
  }
  for (const draft of pending.values())
    output.push(<VisualizationCard key={draft.id} {...{ sessionId, runId, services, draft, running }} />);
  for (const part of parts ?? []) {
    if (part.kind === "text") output.push(renderText(part.text, part.index));
    else if (cards.has(part.id)) {
      output.push(cards.get(part.id));
      cards.delete(part.id);
    }
  }
  return output;
}
