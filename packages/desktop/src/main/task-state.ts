import type { SQLOutputValue } from "node:sqlite";
import { validPerformanceTotals } from "@zpi-dev/coding-agent";
import type { TaskState } from "./state-store.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown) => typeof value === "string";
const nonempty = (value: unknown) => string(value) && (value as string).length > 0;
const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const nullableId = (value: unknown) => value === null || nonempty(value);

function taskLineage(task: TaskState) {
  const parentId = task.parentSessionId ?? task.fork?.sessionId;
  if (task.parentSessionId) {
    const config = task.frozenConfiguration;
    return {
      parentId,
      taskType: object(config) && config.subagentProfile ? "subagent_child" : "selection_side_chat",
    };
  }
  return { parentId, taskType: task.fork ? "fork" : undefined };
}

/** Legacy forks inherit parent facts when created. Native sessions already own those facts. */
export async function loadTaskHistories(
  tasks: TaskState[],
  load: (task: TaskState, lineage: ReturnType<typeof taskLineage>) => Promise<void>,
  failed: (task: TaskState, error: unknown) => void,
) {
  const remaining = new Map(tasks.map((task) => [task.id, task]));
  const failures = new Set<string>();
  for (const first of tasks) {
    if (!remaining.has(first.id)) continue;
    const chain = new Map<string, TaskState>();
    let next: TaskState | undefined = first;
    let cycle: string | undefined;
    while (next) {
      chain.set(next.id, next);
      remaining.delete(next.id);
      const parent: string | undefined = next.sessionFile?.startsWith("sqlite:")
        ? undefined
        : taskLineage(next).parentId;
      if (parent && chain.has(parent)) {
        cycle = parent;
        break;
      }
      next = parent ? remaining.get(parent) : undefined;
    }
    for (const task of [...chain.values()].reverse()) {
      try {
        if (cycle) throw new Error(`Cycle in parent chain: ${cycle}`);
        const lineage = taskLineage(task);
        if (!task.sessionFile?.startsWith("sqlite:") && lineage.parentId && failures.has(lineage.parentId))
          throw new Error(`Could not import parent session: ${lineage.parentId}`);
        await load(task, lineage);
      } catch (error) {
        failures.add(task.id);
        failed(task, error);
      }
    }
  }
}

/** Validate before use. Diagnostics name fields, never include task text or other payload values. */
export function validateTask(value: unknown, id: string): asserts value is TaskState {
  const fail = (field: string): never => {
    throw new Error(`storage: invalid task ${JSON.stringify(id)}: ${field}`);
  };
  if (!object(value)) fail("data must be an object");
  const data = value as Record<string, unknown>;
  const required: Record<string, (value: unknown) => boolean> = {
    id: (v) => string(v) && /^[a-zA-Z0-9_-]+$/.test(String(v)),
    projectId: nullableId,
    title: string,
    createdAt: integer,
    updatedAt: integer,
  };
  for (const [field, check] of Object.entries(required))
    if (!check(data[field])) fail(`${field} missing or invalid type`);
  if (data.id !== id) fail("id does not match SQL primary key");
  const optional: Record<string, (value: unknown) => boolean> = {
    assistant: (v) =>
      object(v) &&
      !data.parentSessionId &&
      ((v.kind === "root" && data.projectId === null) ||
        (v.kind === "task" &&
          nonempty(v.ownerId) &&
          v.ownerId !== id &&
          (v.closedAt === undefined || integer(v.closedAt)) &&
          (v.automationId === undefined || nonempty(v.automationId)))),
    modelPerformanceTotals: validPerformanceTotals,
    sideChatInheritance: (v) =>
      object(v) &&
      v.version === 1 &&
      nonempty(v.childGeneration) &&
      (v.sourceSessionId === undefined ||
        (typeof v.sourceSessionId === "string" && /^[a-zA-Z0-9_-]+$/.test(v.sourceSessionId))) &&
      integer(v.hiddenEndSeq) &&
      (v.parentGeneration === undefined || nonempty(v.parentGeneration)) &&
      (v.parentEndSeq === undefined || integer(v.parentEndSeq)) &&
      validPerformanceTotals(v.totals),
    parentSessionId: nonempty,
    revision: integer,
    cwd: nonempty,
    sessionFile: nonempty,
    titleState: string,
    worktreeBaseRef: string,
    archivedWorktreeHead: (v) => string(v) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(v)),
    archivedWorktreeBranch: (v) => string(v) && String(v).startsWith("refs/heads/"),
    diagnostic: string,
    newWorktree: (v) => typeof v === "boolean",
    draft: (v) => typeof v === "boolean",
    queuePaused: (v) => typeof v === "boolean",
    activitySeq: integer,
    unreadAt: integer,
    pinnedAt: (v) => v === null || integer(v),
    archivedAt: (v) => v === null || integer(v),
    status: (v) =>
      ["running", "completed", "aborted", "error", "interrupted"].includes(String(v)) && string(v),
    lastThinkingLevel: nonempty,
    currentSelection: (v) =>
      object(v) &&
      nonempty(v.provider) &&
      nonempty(v.modelId) &&
      string(v.reasoning) &&
      (v.fastMode === undefined || typeof v.fastMode === "boolean"),
    fork: (v) => object(v) && nonempty(v.sessionId) && nonempty(v.runId),
    worktree: (v) =>
      object(v) &&
      nonempty(v.path) &&
      nonempty(v.sourceCwd) &&
      (v.id === undefined || string(v.id)) &&
      (v.branch === undefined || string(v.branch)),
    // The host validates the configuration's capability/template contract before restoring execution.
    frozenConfiguration: object,
  };
  for (const [field, check] of Object.entries(optional))
    if (data[field] !== undefined && !check(data[field])) fail(`${field} invalid type or value`);
}

export function taskFromRow(row: Record<string, SQLOutputValue>): TaskState {
  const id = String(row.id);
  let data: unknown;
  try {
    data = JSON.parse(String(row.data));
  } catch {
    throw new Error(`storage: invalid task ${JSON.stringify(id)}: data is not JSON`);
  }
  validateTask(data, id);
  // Legacy JSON duplicates may be stale after foreign-key changes. Only the SQL columns own these fields.
  const task = {
    ...data,
    id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    projectId: row.project_id,
    parentSessionId: row.parent_task_id ?? undefined,
  };
  validateTask(task, id);
  if (!nonempty(row.id) || !integer(row.revision) || Number(row.revision) < 1)
    throw new Error(`storage: invalid task ${JSON.stringify(id)}: SQL id/revision`);
  delete task.running;
  delete task.sideChatActivity;
  delete task.pendingQuestion;
  return task;
}
