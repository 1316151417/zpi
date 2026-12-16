import type {
  VisualizationPart,
  VisualizationReference,
} from "@zpi-dev/builtin-plugins/visualization-references";
import { CircleAlert } from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { RunView } from "../types.ts";
import { startWidgetImageDrag } from "./attachment-drag.ts";

// Sent only on the private MessagePort shared with the card runtime.
export type VisualizationAction =
  | string
  | ArrayBuffer
  | { type: "dragstart"; file: File; x: number; y: number }
  | { type: "dragmove" | "drop"; x: number; y: number }
  | { type: "dragcancel" };

export interface VisualizationServices {
  url: string;
  openLink(url: string): void;
  interact(sessionId: string): void;
  showImageMenu(png: Uint8Array): Promise<void>;
  read(sessionId: string, runId: string, path: string): Promise<string>;
}

function VisualizationError({ message, onReload }: { message: string; onReload: () => void }) {
  return (
    <div className="visualization-actions">
      <span className="visualization-status" role="alert">
        <CircleAlert size={15} aria-hidden="true" />
        {message}
      </span>
      <button type="button" className="visualization-retry" onClick={onReload}>
        重新加载
      </button>
    </div>
  );
}

const VisualizationFrame = memo(function VisualizationFrame({
  services,
  sessionId,
  title,
  html,
  onReload,
}: {
  services: VisualizationServices;
  sessionId: string;
  title: string;
  html: string;
  onReload: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [load, setLoad] = useState(0);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(240);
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
        setHeight(Math.min(10_000, Math.max(0, Math.ceil(event.data.height))));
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
    let drag: ReturnType<typeof startWidgetImageDrag> | undefined;
    port1.onmessage = ({ data }: MessageEvent<VisualizationAction>) => {
      if (!element.isConnected || !element.checkVisibility()) return drag?.abort();
      if (typeof data === "string" || data instanceof ArrayBuffer) return handleAction(data);
      if (data.type === "dragcancel") return drag?.abort();
      if (data.type === "dragstart") {
        if (!(data.file instanceof File)) return;
        drag?.abort();
        drag = startWidgetImageDrag(data.file, () => {
          drag = undefined;
        });
      }
      if (!drag) return;
      const { left, top } = element.getBoundingClientRect();
      drag.track(left + data.x, top + data.y, data.type === "drop");
    };
    element.contentWindow.postMessage({ type: "zpi:widget:action-channel" }, "*", [port2]);
    return () => {
      drag?.abort();
      port1.close();
    };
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
    if (ready) frame.current?.contentWindow?.postMessage({ type: "zpi:widget:update", html }, "*");
  }, [ready, html]);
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
        <VisualizationError
          message={failure === "script" ? "卡片交互运行失败" : "卡片未能载入"}
          onReload={onReload}
        />
      )}
    </>
  );
});

function VisualizationCard({
  sessionId,
  runId,
  services,
  reference,
  status,
}: {
  sessionId: string;
  runId: string;
  services: VisualizationServices;
  reference: VisualizationReference;
  status: RunView["status"];
}) {
  const { path, title = "可视化" } = reference;
  const [html, setHtml] = useState<string | null>();
  const reload = useCallback(() => setHtml(undefined), []);
  useEffect(() => {
    if (status !== "completed" || html !== undefined) return;
    let current = true;
    void services.read(sessionId, runId, path).then(
      (source) => {
        if (current) setHtml(source);
      },
      () => {
        if (current) setHtml(null);
      },
    );
    return () => {
      current = false;
    };
  }, [path, services, sessionId, runId, status, html]);
  return (
    <section className="visualization-card" data-testid="visualization-card" aria-label={title}>
      {status !== "completed" || html === undefined ? (
        <span className="visualization-status" role="status">
          {status === "running" ? "等待回复完成" : status === "completed" ? "正在载入可视化" : "回复已中断"}
        </span>
      ) : html === null ? (
        <VisualizationError message="可视化内容不可用" onReload={reload} />
      ) : (
        <VisualizationFrame
          services={services}
          sessionId={sessionId}
          title={title}
          html={html}
          onReload={reload}
        />
      )}
    </section>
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
  parts: VisualizationPart[];
  renderText: (text: string, index: number, streaming: boolean) => ReactNode;
}) {
  return parts.map((part, index) =>
    part.kind === "text" ? (
      renderText(part.text, part.index, run.status === "running" && index === parts.length - 1)
    ) : (
      <VisualizationCard
        key={JSON.stringify([sessionId, run.runId, part.path])}
        sessionId={sessionId}
        runId={run.runId}
        services={services}
        reference={part}
        status={run.status}
      />
    ),
  );
}
