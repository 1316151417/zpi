import * as Dialog from "@radix-ui/react-dialog";
import { desktopPluginIds } from "@zpi-dev/builtin-plugins";
import type { MemoryStatus } from "@zpi-dev/builtin-plugins/memory/types";
import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsHelp } from "./SettingsHelp.tsx";
import { SettingsSwitch } from "./SettingsSwitch.tsx";
import { useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { userErrorMessage } from "./user-error.ts";
import "./memory-settings.css";

export function MemorySettings() {
  const sessionId = useStore((state) => state.selected) ?? null;
  return <SessionMemorySettings key={sessionId} sessionId={sessionId} />;
}

function SessionMemorySettings({ sessionId }: { sessionId: string | null }) {
  const enabled = useStore((state) => state.settings?.plugins.enabled[desktopPluginIds.memory] !== false);
  const [status, setStatus] = useState<MemoryStatus>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<{ path: string; content: string; scope: "user" | "project" }>();
  const locked = useRef(false);
  const statusRequest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = unwrap(await window.zpi.getMemoryStatus(sessionId));
      if (request === statusRequest.current) setStatus(next);
    } catch (cause) {
      if (request === statusRequest.current) setError(userErrorMessage(cause));
    }
  }, [sessionId]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++statusRequest.current;
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  const act = async (work: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (cause) {
      setError(userErrorMessage(cause));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const save = (value: boolean) => {
    void act(async () => {
      useStore.setState({
        settings: unwrap(await window.zpi.setPluginEnabled(desktopPluginIds.memory, value)),
      });
      setNotice("已保存。");
    });
  };
  const open = (scope: "user" | "project", action: "view" | "edit") => {
    void act(async () => {
      const next = unwrap(await window.zpi.openMemoryFile(sessionId, scope, action));
      if (action === "view") {
        if (next.exists) setFile({ ...next, scope });
        else setNotice("记忆文件尚未创建，可点击编辑添加内容。");
      }
      await refresh();
    });
  };
  const fileStatus = status?.shortFiles.find((entry) => entry.scope === file?.scope);
  return (
    <section className="memory-settings" aria-label="记忆设置">
      <div className="settings-group">
        <div className="settings-row">
          <span className="settings-label">
            <strong>启用短记忆</strong>
            <SettingsHelp
              label="短记忆"
              text="主 Agent 将明确的偏好和约束保存在用户或项目的 MEMORY.md。每个文件最多 20 条，正文合计最多 2,000 个 Unicode 字符。开关在新对话首次发送时生效，对话期间沿用当时加载的内容。关闭后保留文件。"
            />
          </span>
          <SettingsSwitch
            role="switch"
            aria-label="短记忆"
            checked={enabled}
            disabled={busy}
            onCheckedChange={save}
          />
        </div>
        {status?.shortFiles.map((entry) => (
          <div className="memory-file" key={entry.scope}>
            <div className="settings-row">
              <strong>{entry.scope === "user" ? "用户记忆" : "当前项目记忆"}</strong>
              <div className="memory-actions">
                <button
                  type="button"
                  className="settings-action-button"
                  disabled={busy}
                  onClick={() => open(entry.scope, "view")}
                >
                  查看
                </button>
                <button
                  type="button"
                  className="settings-action-button"
                  disabled={busy}
                  onClick={() => open(entry.scope, "edit")}
                >
                  编辑
                </button>
              </div>
            </div>
            {!!entry.diagnostics.length && (
              <div className="memory-file-warning" role="status">
                <span>文件异常，未自动加载</span>
                <SettingsHelp
                  label={`${entry.scope === "user" ? "用户" : "项目"}记忆异常`}
                  text={entry.diagnostics.join("\n")}
                />
              </div>
            )}
          </div>
        ))}
      </div>
      {(busy || notice) && (
        <p className="memory-notice" role="status">
          {busy ? "处理中…" : notice}
        </p>
      )}
      {error && (
        <p className="run-error" role="alert">
          {error}
        </p>
      )}
      <Dialog.Root
        open={!!file}
        onOpenChange={(value) => {
          if (!value) setFile(undefined);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="modal-backdrop memory-dialog-backdrop" />
          <Dialog.Content
            className="memory-preview"
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => event.stopPropagation()}
          >
            <header>
              <Dialog.Title>记忆文件</Dialog.Title>
              <Dialog.Close aria-label="关闭记忆文件">
                <X size={16} />
              </Dialog.Close>
            </header>
            <code>{file?.path}</code>
            {fileStatus && (
              <>
                <p className="settings-hint">
                  {fileStatus.count} / 20 条 · {fileStatus.characters.toLocaleString()} / 2,000 字符
                </p>
                {fileStatus.diagnostics.map((message) => (
                  <p className="run-error" key={message}>
                    {message}
                  </p>
                ))}
              </>
            )}
            <pre>{file?.content || "文件为空或尚未创建。"}</pre>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
