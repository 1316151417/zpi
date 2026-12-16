// Persist with the host's creation intent. Closing is final and never removes ownership.
export type AssistantBinding =
  | { kind: "root" }
  | { kind: "task"; ownerId: string; automationId?: string; closedAt?: number };

export interface AssistantTask {
  id: string;
  title: string;
  projectId: string | null;
  status: "running" | "completed" | "aborted" | "error" | "interrupted" | "waiting";
  updatedAt: number;
  automationId?: string;
}

export const assistantToolLabels: Record<string, [string, string]> = {
  AddProject: ["正在添加项目", "已添加项目"],
  ListProjects: ["正在查看项目", "已查看项目"],
  TaskList: ["正在查看任务", "已查看任务"],
  TaskCreate: ["正在创建任务", "已创建任务"],
  TaskSend: ["正在追加消息", "已追加消息"],
  TaskHistory: ["正在读取任务记录", "已读取任务记录"],
  TaskStatus: ["正在查看任务状态", "已查看任务状态"],
  TaskClose: ["正在结束任务", "已结束任务"],
  CronPause: ["正在暂停定时任务", "已暂停定时任务"],
  CronResume: ["正在恢复定时任务", "已恢复定时任务"],
};
