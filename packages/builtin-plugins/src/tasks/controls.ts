// Shared task-control contracts; backends own execution, state and session isolation.

import type { AgentToolResult } from "@zpi-dev/agent";
import type { ToolDefinition } from "@zpi-dev/coding-agent";
import { Type } from "typebox";
import { validateToolArguments } from "../tool-validation.ts";

export interface TaskBackend {
  kind: string;
  owns(sessionId: string, taskId: string): boolean;
  stop(sessionId: string, callId: string, taskId: string, signal?: AbortSignal): Promise<AgentToolResult>;
}
export const stopParameters = Type.Object(
  {
    task_id: Type.Optional(Type.String({ description: "The ID of the background task to stop" })),
    shell_id: Type.Optional(Type.String({ description: "Deprecated: use task_id instead" })),
  },
  { additionalProperties: false },
);
export const taskStopDescription =
  "\n- Stops a running background task by its ID\n- Takes a task_id parameter identifying the task to stop\n- Returns a success or failure status\n- Use this tool when you need to terminate a long-running task\n";

export class TaskControls {
  private backends: readonly TaskBackend[];
  constructor(backends: readonly TaskBackend[]) {
    if (new Set(backends.map((backend) => backend.kind)).size !== backends.length)
      throw new Error("Duplicate task backend");
    this.backends = [...backends];
  }
  private backend(sessionId: string, taskId: string): TaskBackend {
    const matches = this.backends.filter((backend) => backend.owns(sessionId, taskId));
    if (matches.length > 1) throw new Error("Ambiguous task ownership");
    if (!matches.length)
      throw new Error(
        `Invalid task ID "${taskId}". This lookup failure does not mean the task has completed or stopped; use the full task_id returned when the task started to stop it.`,
      );
    return matches[0];
  }
  async stop(
    sessionId: string,
    callId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    signal?.throwIfAborted();
    return this.backend(sessionId, taskId).stop(sessionId, callId, taskId, signal);
  }
  tools(sessionId: string): ToolDefinition[] {
    const prepareStop = (input: unknown) => validateToolArguments("TaskStop", stopParameters, input);
    return [
      {
        name: "TaskStop",
        label: "停止任务",
        parameters: stopParameters,
        description: taskStopDescription,
        prepareArguments: prepareStop,
        execute: async (callId, args, signal) => {
          const input = prepareStop(args) as { task_id?: string; shell_id?: string };
          signal?.throwIfAborted();
          const taskId = input.task_id ?? input.shell_id;
          if (!taskId) throw new Error("Missing required parameter: task_id");
          return this.stop(sessionId, callId, taskId, signal);
        },
      },
    ];
  }
}
