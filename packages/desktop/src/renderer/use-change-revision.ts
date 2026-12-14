import { useCallback, useEffect, useState } from "react";

export function useChangeRevision(visible: boolean, sessionId: string, runId?: string) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 200);
    };
    const off = window.zpi.onEvent((event) => {
      if (event.sessionId !== sessionId || (runId !== undefined && event.runId !== runId)) return;
      if (event.event.type === "settled" || event.event.type === "tool_end") schedule();
    });
    // 审查还跟踪工作区的外部修改，单文件快照只随所属轮次更新。
    if (runId === undefined) window.addEventListener("focus", schedule);
    return () => {
      off();
      clearTimeout(timer);
      window.removeEventListener("focus", schedule);
    };
  }, [visible, sessionId, runId, refresh]);
  return { revision, refresh };
}
