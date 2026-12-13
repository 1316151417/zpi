// Session-scoped adaptation of ZCode's Cron tool contracts (Apache-2.0).
import type { AgentTool } from "@zpi-dev/agent";
import type { AgentSession, SessionPlugin } from "@zpi-dev/coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import type { Automation, ScheduleRule } from "../../shared/automations.ts";
import type { CombinedSelection } from "../../shared/bridge.ts";
import { buildIntervalScheduleRule, buildRelativeDelaySchedule } from "./automationCron.ts";
import type { Automations } from "./service.ts";

const mutations = new Set(["CronCreate", "CronUpdate", "CronDelete"]);
const strict = { additionalProperties: false };
const text = Type.String({ minLength: 1 });
const scheduling = {
  title: Type.String({ minLength: 1, maxLength: 200 }),
  cron: Type.Optional(
    Type.String({ description: "5-field local cron, e.g. 0 9 * * 1-5. Omit for relative delays." }),
  ),
  recurring: Type.Optional(
    Type.Boolean({ description: "Defaults to true. Set false for a one-time or limited task." }),
  ),
  maxRuns: Type.Optional(Type.Integer({ minimum: 1 })),
  intervalUnit: Type.Optional(
    Type.String({ enum: ["minute", "hourly", "daily", "weekly", "monthly", "yearly"] }),
  ),
  interval: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 200,
      description:
        "For every N units, supply both intervalUnit and interval with a valid cron for the time and calendar fields.",
    }),
  ),
};
const create = Type.Object(
  {
    ...scheduling,
    prompt: Type.String({
      minLength: 1,
      description:
        "Instructions for each run. Describe the work itself, do not ask it to create or schedule another automation.",
    }),
    delayMinutes: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 525600 }), Type.Null()])),
  },
  strict,
);
const update = Type.Object({ ...scheduling, id: text, prompt: Type.Optional(text) }, strict);
const empty = Type.Object({}, strict);
function tool<S extends TSchema>(
  name: string,
  label: string,
  description: string,
  parameters: S,
  execute: (params: Static<S>) => unknown,
): AgentTool<S> {
  return {
    name,
    label,
    description,
    parameters,
    async execute(_id, params) {
      const output = JSON.stringify(execute(params));
      return { content: [{ type: "text", text: output }], details: JSON.parse(output) };
    },
  };
}
export interface ScheduledTurn {
  task: Automation;
  finish(result: import("./service.ts").AutomationResult): void;
}
interface Context {
  sessionId: string;
  projectId: string | null;
  workspacePath: string;
  selection(): CombinedSelection;
}
export function automationPlugin(service: Automations, context: Context): SessionPlugin {
  const list = () => service.list(context.workspacePath);
  const find = (id: string) => {
    const task = service.get(id, context.workspacePath);
    if (!task) throw new Error("未找到该项目的定时任务");
    return task;
  };
  const save = (args: Static<typeof create> | Static<typeof update>, existing?: Automation) => {
    const delay = "delayMinutes" in args ? args.delayMinutes : undefined;
    if (delay && (args.cron !== undefined || args.maxRuns || args.recurring || args.interval))
      throw new Error("delayMinutes is only valid for a one-time task without cron.");
    if (
      (args.interval === undefined) !== (args.intervalUnit === undefined) ||
      (args.interval && (args.recurring === false || args.maxRuns))
    )
      throw new Error("Invalid interval. Use intervalUnit and interval together for recurring schedules.");
    const recurring = delay
      ? false
      : (args.recurring ?? (args.interval ? true : (existing?.recurring ?? true)));
    if (recurring && args.maxRuns) throw new Error("maxRuns requires recurring=false");
    const cronExpr = args.cron ?? existing?.cronExpr ?? "";
    const scheduleRule =
      args.interval && args.intervalUnit
        ? buildIntervalScheduleRule(
            args.intervalUnit as ScheduleRule["unit"],
            args.interval,
            cronExpr,
            Date.now(),
          )
        : args.cron === undefined
          ? existing?.scheduleRule
          : undefined;
    const task = service.save(
      {
        title: args.title,
        prompt: args.prompt ?? existing?.prompt ?? "",
        projectId: existing ? existing.projectId : context.projectId,
        modelSelection: existing?.modelSelection ?? context.selection(),
        mode: existing?.mode ?? "yolo",
        endAt: existing?.endAt,
        ...(delay ? buildRelativeDelaySchedule(delay) : { cronExpr, scheduleRule }),
      },
      existing?.automationId,
      false,
      {
        workspacePath: context.workspacePath,
        targetTaskId: existing ? existing.targetTaskId : context.sessionId,
        recurring,
        maxRuns: args.maxRuns ?? existing?.maxRuns,
      },
    );
    return { id: task.automationId, automation: task };
  };
  return {
    id: "zpi.automations",
    version: "1",
    tools: [
      tool(
        "CronCreate",
        "创建定时任务",
        "Schedule future work only when requested. Fires in this conversation. For relative delays use delayMinutes, never calculate a clock time. The prompt must describe the actual work and must never ask the run to create another schedule.",
        create,
        (args) => save(args),
      ),
      tool("CronList", "列出定时任务", "List scheduled tasks in this workspace.", empty, () => ({
        automations: list(),
      })),
      tool(
        "CronUpdate",
        "更新定时任务",
        "Update an existing schedule by id. Include the final title.",
        update,
        (args) => save(args, find(args.id)),
      ),
      tool(
        "CronDelete",
        "删除定时任务",
        "Delete a scheduled task by id only on explicit user request.",
        Type.Object({ id: text }, strict),
        ({ id }) => {
          service.delete(id, context.workspacePath);
          return { id, deleted: true };
        },
      ),
    ],
  };
}

// A cached session can alternate between user input and scheduled runs.
// Add self-pause only for the task whose ID the scheduler supplied.
export async function withScheduledTools<T>(
  session: AgentSession,
  service: Automations,
  task: Automation,
  execute: () => Promise<T>,
): Promise<T> {
  const original = session.state.tools;
  const pause = tool(
    "CronPauseSelf",
    "暂停当前定时任务",
    "Pause future executions of the currently firing automation.",
    empty,
    () => {
      const id = task.automationId;
      if (!id) throw new Error("当前并非定时任务执行轮");
      return { id, paused: service.pauseSelf(id, task.workspacePath) };
    },
  );
  const tools = original.filter(
    ({ name }) =>
      !mutations.has(name) &&
      (task.mode === "yolo" ||
        /^(read|glob|grep|ls|web_?search|web_?fetch|askuserquestion|cronlist)$/i.test(name)),
  );
  session.state.tools = [...tools, pause];
  try {
    return await execute();
  } finally {
    session.state.tools = original;
  }
}
