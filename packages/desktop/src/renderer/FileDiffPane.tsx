import {
  type DiffEntry,
  DiffView,
  type FindRequest,
  type FindState,
  ToolFilePreview,
  useSelectionStableValue,
} from "@zpi-dev/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PreviewHeader } from "./PreviewHeader.tsx";
import { openFile, paneTask } from "./pane-store.ts";
import { useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { useChangeRevision } from "./use-change-revision.ts";
import { userErrorMessage } from "./user-error.ts";

export function FileDiffPane({
  sessionId,
  runId,
  path,
  toolCallId,
  visible,
  findRequest,
  onFindStateChange,
  headerContainer,
  workspaceCwd,
}: {
  findRequest?: FindRequest;
  onFindStateChange?: (state: FindState) => void;
  sessionId: string;
  runId: string;
  path: string;
  toolCallId?: string;
  visible: boolean;
  headerContainer?: HTMLElement | null;
  workspaceCwd?: string;
}) {
  const incomingOperation = useStore((state) =>
    toolCallId
      ? state.views
          .get(sessionId)
          ?.runs.find((run) => run.runId === runId)
          ?.orderedBlocks.find((block) => block.type === "tool" && block.toolCallId === toolCallId)
      : undefined,
  );
  const root = useRef<HTMLDivElement>(null);
  const scope = JSON.stringify([sessionId, runId, toolCallId, path]);
  const operation = useSelectionStableValue(incomingOperation, scope, root);
  const preview = operation?.type === "tool" && !operation.fileChange ? operation : undefined;
  const pending = preview?.status === "preparing" || preview?.status === "running";
  const { revision } = useChangeRevision(visible, sessionId, runId);
  const load = useCallback(
    (id: string) => window.zpi.readPatch(sessionId, runId, id).then(unwrap),
    [sessionId, runId],
  );
  const [result, setResult] = useState<{
    scope: string;
    entries?: DiffEntry[];
    error?: string;
  }>();
  // 同来源刷新保留原内容，切换来源时立即隐藏旧结果。
  const current = result?.scope === scope ? result : undefined;
  useEffect(() => {
    if (!visible || preview) return;
    let active = true;
    const read = async (): Promise<DiffEntry[]> => {
      if (!toolCallId) return unwrap(await window.zpi.getChanges(sessionId, runId, { path }));
      const id = `operation:${toolCallId}`;
      return [{ id, path, status: "modified", patch: await load(id) }];
    };
    void read().then(
      (entries) => {
        if (active) setResult({ scope, entries });
      },
      (error) => {
        if (active)
          setResult((previous) => ({
            scope,
            entries: previous?.scope === scope ? previous.entries : undefined,
            error: userErrorMessage(error),
          }));
      },
    );
    return () => {
      active = false;
    };
  }, [scope, sessionId, runId, path, toolCallId, visible, preview, revision, load]);
  const header = (
    <PreviewHeader
      sessionId={sessionId}
      path={path}
      onViewSource={preview ? undefined : () => paneTask(openFile(sessionId, path))}
      workspaceCwd={workspaceCwd}
    />
  );
  return (
    <div ref={root} className="file-diff-pane">
      {headerContainer ? createPortal(header, headerContainer) : header}
      {!preview && current?.error && (
        <p role="alert" className="run-error">
          {current.error}
        </p>
      )}
      {preview ? (
        <div className="pending-file-preview">
          {pending && (
            <p className="pane-empty">
              {preview.status === "preparing" ? "正在生成文件内容…" : "正在写入文件…"}
            </p>
          )}
          <ToolFilePreview block={preview} />
        </div>
      ) : !current?.entries?.length ? (
        <p className="pane-empty">{current ? "暂无文件变更" : "加载变更…"}</p>
      ) : (
        <DiffView
          key={scope}
          entries={current.entries}
          loadPatch={load}
          findRequest={visible ? findRequest : undefined}
          onFindStateChange={onFindStateChange}
        />
      )}
    </div>
  );
}
