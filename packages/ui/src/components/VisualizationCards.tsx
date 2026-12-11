import { visualizationToolName } from "@zpi-dev/builtin-plugins/visualization";
import { memo, useEffect, useRef, useState } from "react";
import type { RunView, VisualizationDraft } from "../types.ts";
import { visualizationToolPreview } from "./tool-input-preview.ts";
import type { ToolView } from "./tool-presentation.ts";

export interface VisualizationServices {
  url: string;
  read(sessionId: string, artifactId: string): Promise<string>;
  drafts(sessionId: string, runId: string): Promise<VisualizationDraft[]>;
  regenerate(sessionId: string, title: string): Promise<void>;
}

const previewInterval = 150;
const noDrafts: VisualizationDraft[] = [];

// Adapted from pi-generative-ui's WidgetSession coalescing and final flush.
function useStreamingPreview(block: ToolView | undefined) {
  const latest = useRef(block);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [preview, setPreview] = useState(() => block && visualizationToolPreview(block));
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    latest.current = block;
    if (!block || block.visualization || timer.current) return;
    timer.current = setTimeout(
      () => {
        timer.current = undefined;
        const current = latest.current;
        if (current && !current.visualization) {
          const next = visualizationToolPreview(current);
          setPreview((previous) =>
            previous?.html === next?.html && previous?.title === next?.title ? previous : next,
          );
        }
      },
      preview ? previewInterval : 0,
    );
  }, [block, preview]);
  return preview;
}

const VisualizationFrame = memo(function VisualizationFrame({
  url,
  title,
  html,
  final,
}: {
  url: string;
  title: string;
  html: string;
  final: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [load, setLoad] = useState(0);
  const [height, setHeight] = useState(120);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === "zpi:widget:error") setFailed(true);
      if (event.data?.type === "zpi:widget:height" && Number.isFinite(event.data.height))
        setHeight(Math.min(1600, Math.max(48, Math.ceil(event.data.height))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useEffect(() => {
    if (!load) return;
    const host = document.documentElement;
    const send = () =>
      frame.current?.contentWindow?.postMessage(
        { type: "zpi:widget:update", html, final, theme: host.dataset.theme },
        "*",
      );
    send();
    const appearance = new MutationObserver(send);
    appearance.observe(host, { attributes: true, attributeFilter: ["data-theme"] });
    return () => appearance.disconnect();
  }, [load, html, final]);
  return (
    <>
      <iframe
        ref={frame}
        title={title}
        src={url}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{ height }}
        onLoad={() => setLoad((previous) => previous + 1)}
      />
      {failed && <p className="visualization-status">部分交互脚本加载失败</p>}
    </>
  );
});

const VisualizationCard = memo(function VisualizationCard({
  sessionId,
  services,
  block,
  draft,
  running,
}: {
  sessionId: string;
  services: VisualizationServices;
  block?: ToolView;
  draft?: VisualizationDraft;
  running: boolean;
}) {
  const artifact = block?.visualization;
  const [retryState, setRetryState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const preview = useStreamingPreview(block) ?? draft;
  const [loaded, setLoaded] = useState<{ id: string; html?: string }>();
  useEffect(() => {
    if (!artifact) return;
    const id = artifact.id;
    let current = true;
    void services.read(sessionId, id).then(
      (html) => {
        if (current) setLoaded({ id, html });
      },
      () => {
        if (current) setLoaded({ id });
      },
    );
    return () => {
      current = false;
    };
  }, [artifact, services, sessionId]);
  const result = artifact && loaded?.id === artifact.id ? loaded : undefined;
  const complete = result?.html !== undefined;
  const title = artifact?.title ?? preview?.title ?? "可视化";
  const html = result?.html ?? preview?.html;
  const interrupted = !artifact && (block?.isError || !running);
  if (!html && !artifact && !block?.isError) return null;
  const status =
    result && !complete
      ? "可视化文件不可用"
      : artifact && !complete
        ? "正在载入可视化"
        : interrupted
          ? html
            ? "生成已中断 · 仅预览"
            : "可视化生成失败"
          : !complete
            ? "正在生成"
            : undefined;
  return (
    <section className="visualization-card" aria-label={title} data-testid="visualization-card">
      <div className="visualization-heading">
        <strong>{title}</strong>
        <div className="visualization-actions">
          {status && (
            <span className="visualization-status" role="status">
              {status}
            </span>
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
      </div>
      {retryState === "error" && (
        <p className="visualization-status" role="alert">
          无法开始重新生成，请检查任务状态后重试。
        </p>
      )}
      {html && <VisualizationFrame url={services.url} title={title} html={html} final={complete} />}
    </section>
  );
});

export function VisualizationCards({
  sessionId,
  run,
  services,
}: {
  sessionId: string;
  run: RunView;
  services: VisualizationServices;
}) {
  const running = run.status === "running";
  const [saved, setSaved] = useState<{ runId: string; drafts: VisualizationDraft[] }>();
  const { runId } = run;
  const recoverable = run.status !== "completed" && !running;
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
  const blocks = run.orderedBlocks.filter(
    (block): block is ToolView => block.type === "tool" && block.name === visualizationToolName,
  );
  const pending = new Map(drafts.map((draft) => [draft.id, draft]));
  const calls = new Map(drafts.filter((draft) => draft.toolCallId).map((draft) => [draft.toolCallId, draft]));

  return (
    <>
      {blocks.map((block) => {
        const draft = pending.get(block.id) ?? calls.get(block.toolCallId);
        if (draft) pending.delete(draft.id);
        return <VisualizationCard key={block.id} {...{ sessionId, services, block, draft, running }} />;
      })}
      {[...pending.values()].map((draft) => (
        <VisualizationCard key={draft.id} {...{ sessionId, services, draft, running }} />
      ))}
    </>
  );
}
