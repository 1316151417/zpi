import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { archiveSession, report, useStore } from "./store.ts";

export function ArchiveWorktreeDialog() {
  const review = useStore((state) => state.archiveReview);
  const title = useStore((state) => review && state.sessions.get(review.id)?.title);
  const [busy, setBusy] = useState(false);
  if (!review) return null;
  const close = () => useStore.setState({ archiveReview: undefined });
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-backdrop archived-delete-backdrop" />
        <Dialog.Content className="modal archived-delete-dialog">
          <Dialog.Title>放弃改动并归档{title ? `「${title}」` : "任务"}？</Dialog.Title>
          <Dialog.Description>
            工作树中的以下 {review.files.length} 个文件有未提交的改动或尚未跟踪。归档会丢弃这些改动，并清理
            Git 忽略的文件。恢复任务时只能找回已提交的内容。
          </Dialog.Description>
          <ul className="archive-worktree-files" aria-label="受影响的文件">
            {review.files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
          <div className="modal-actions">
            <button className="secondary" disabled={busy} onClick={close}>
              取消
            </button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void archiveSession(review.id, review.confirmation)
                  .catch((error) => {
                    close();
                    report(error);
                  })
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "正在归档…" : "放弃改动并归档"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
