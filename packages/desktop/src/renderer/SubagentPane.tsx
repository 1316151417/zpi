import { Square, X } from "lucide-react";
import { type PaneTab, paneTask } from "./pane-store.ts";
import { SessionConversation } from "./SessionConversation.tsx";
import { queueActions, useStore } from "./store.ts";
import { UserQuestionCard } from "./UserQuestionCard.tsx";
import { unwrap } from "./unwrap.ts";

export function SubagentPane({
  tab,
  visible = true,
}: {
  tab: Extract<PaneTab, { type: "subagent" }>;
  visible?: boolean;
}) {
  const view = useStore((state) => state.views.get(tab.childSessionId));
  const running = view?.runs.find((run) => run.status === "running");
  const queue = view?.queue;
  if (!view)
    return (
      <div className="side-chat-loading" role="status">
        {tab.assistantTask ? "正在同步助理任务…" : "正在同步子智能体…"}
      </div>
    );
  return (
    <section
      className="side-chat-pane subagent-pane"
      aria-label={tab.assistantTask ? "助理任务详情" : "子智能体详情"}
      data-subagent-session={tab.childSessionId}
    >
      <h2 className="sr-only">{tab.title}</h2>
      <SessionConversation view={view} />
      {tab.assistantTask && (running || !!queue?.items.length) && (
        <div className="assistant-queue">
          {queue?.items.map((item) => (
            <div key={item.id} className="assistant-actions">
              <span title={item.text}>待发送 · {item.text}</span>
              <button
                aria-label="移除待发送消息"
                disabled={item.state === "dispatching"}
                onClick={() => paneTask(queueActions(view.sessionId).remove(item.id))}
              >
                <X size={14} />
              </button>
            </div>
          ))}
          <div className="assistant-actions assistant-controls">
            {running ? (
              <button
                onClick={() =>
                  paneTask(
                    window.zpi.abortRun({ sessionId: view.sessionId, runId: running.runId }).then(unwrap),
                  )
                }
              >
                <Square size={12} />
                停止任务
              </button>
            ) : (
              <button onClick={() => paneTask(queueActions(view.sessionId).resume())}>继续发送</button>
            )}
            {queue?.error}
          </div>
        </div>
      )}
      {view.question && (
        <UserQuestionCard
          key={view.question.id}
          sessionId={tab.childSessionId}
          request={view.question}
          visible={visible}
        />
      )}
    </section>
  );
}
