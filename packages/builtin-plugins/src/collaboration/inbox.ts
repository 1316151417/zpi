import { randomUUID } from "node:crypto";
import type { BuiltinPluginPorts, PluginInput, PluginRun } from "../ports.ts";
import type { SubagentTask } from "../types.ts";
import { agentTaskNotification, escapeXml, formatAgentIncoming, formatSubagentMessage } from "./protocol.ts";

function modelText(input: PluginInput, runId?: string) {
  return input.agentMessageKind
    ? formatAgentIncoming(
        input.text,
        input.agentMessageKind === "reply",
        !!runId && input.receivedDuringRun === runId,
      )
    : input.text;
}

export class CollaborationInbox {
  private readonly pending = new Map<string, PluginInput[]>();
  private readonly offered = new WeakMap<PluginRun, Set<PluginInput>>();
  private readonly waking = new WeakMap<PluginRun, PluginInput>();
  private readonly ports: Pick<BuiltinPluginPorts, "storage" | "sessions" | "error">;
  private readonly isChild: (id: string) => boolean;
  constructor(
    ports: Pick<BuiltinPluginPorts, "storage" | "sessions" | "error">,
    isChild: (id: string) => boolean,
  ) {
    this.ports = ports;
    this.isChild = isChild;
  }
  guidance(id: string, text: string): boolean {
    const active = this.ports.sessions.active(id);
    if (!active || active.aborted) return false;
    if (active.session?.steer(text)) return true;
    const pending = this.pending.get(id) ?? [];
    pending.push({ sessionId: id, deliveryId: randomUUID(), text });
    this.pending.set(id, pending);
    return true;
  }
  cancelGuidance(id: string) {
    // Explicit stop cancels unsent work. Completed task notifications remain available.
    const inbox = this.pending.get(id);
    if (!inbox) return;
    const results = inbox.filter((input) => input.subagentNotification);
    if (results.length) this.pending.set(id, results);
    else this.pending.delete(id);
  }
  restore(id: string, queued: PluginInput[]): void {
    if (!queued.length) return;
    const pending = new Set(queued.map((input) => input.deliveryId ?? input.text));
    const ids = queued.flatMap((input) => (input.deliveryId ? [input.deliveryId] : []));
    if (ids.length === queued.length && this.ports.storage.deliveredInputIds) {
      for (const accepted of this.ports.storage.deliveredInputIds(id, ids)) pending.delete(accepted);
    } else {
      const history = this.ports.sessions.history(id);
      const snapshot = history.snapshot();
      for (const { entry } of history.readRange(1, snapshot.endSeq, snapshot, ["message"])) {
        if (
          entry.type === "message" &&
          entry.message.role === "user" &&
          typeof entry.message.content === "string"
        )
          pending.delete(entry.message.inputId ?? entry.message.content);
        if (!pending.size) break;
      }
    }
    const inbox = queued.filter((input) => pending.has(input.deliveryId ?? input.text));
    if (inbox.length) this.pending.set(id, inbox);
    if (inbox.length !== queued.length) this.save(id);
  }
  followUp(id: string, run?: PluginRun): PluginInput[] {
    const inbox = this.pending.get(id) ?? [];
    const wake = run && this.waking.get(run);
    // A failed preparation must not start an unbounded series of notification turns.
    const unaccepted = wake && inbox.includes(wake);
    return inbox.filter(
      (input) => !input.subagentNotification || (input.backgroundNotification && !unaccepted),
    );
  }
  forget(id: string): void {
    this.pending.delete(id);
  }
  private save(id: string) {
    this.ports.storage.setRuntime(
      id,
      "subagent_inbox",
      "inbox",
      (this.pending.get(id) ?? []).filter((input) => input.subagentNotification),
      "queued",
    );
  }

  offer(id: string, run: PluginRun, toolBoundary = false) {
    if (run.aborted || !run.session) return;
    const offered = this.offered.get(run) ?? new Set<PluginInput>();
    this.offered.set(run, offered);
    for (const input of this.pending.get(id) ?? []) {
      if (
        !offered.has(input) &&
        this.waking.get(run) !== input &&
        (!input.backgroundNotification || toolBoundary) &&
        run.session.steer(modelText(input, run.runId), {
          fromInbox: true,
          queueOnly: !!input.subagentNotification && !input.backgroundNotification,
          inputId: input.deliveryId,
        })
      )
        offered.add(input);
    }
  }

  acknowledge(id: string, text: unknown, inputId?: string) {
    const inbox = this.pending.get(id);
    const index =
      inbox?.findIndex((input) => (inputId ? input.deliveryId === inputId : input.text === text)) ?? -1;
    if (!inbox || index < 0) return false;
    const [accepted] = inbox.splice(index, 1);
    if (!inbox.length) this.pending.delete(id);
    if (accepted.subagentNotification) this.save(id);
    return true;
  }

  async wake(input: PluginInput) {
    const id = input.sessionId;
    if (!this.pending.get(id)?.includes(input)) return;
    const active = this.ports.sessions.active(id);
    if (active) return this.offer(id, active);
    // The host reserves the new run synchronously. Keep its input queued until message_end.
    const started = this.ports.sessions.run({ ...input, text: modelText(input) }, this.isChild(id));
    const run = this.ports.sessions.active(id);
    if (run) this.waking.set(run, input);
    await started;
  }

  wakeAfterInput(input: PluginInput) {
    const id = input.sessionId;
    // Commit delivery independently of starting another parent turn. The child may finish
    // while send-now is still settling the old tool batch and holds the input queue.
    void this.ports.sessions
      .deliverAfterInput(id, async () => {
        if (!this.ports.sessions.closed(id)) await this.wake(input);
      })
      .catch((error) => this.ports.error("subagent.delivery", error, { sessionId: id }));
  }

  async deliver(
    task: Pick<
      SubagentTask,
      "parentSessionId" | "agentId" | "agentType" | "description" | "status" | "result" | "error"
    > &
      Partial<SubagentTask>,
    reply?: { summary: string; message: string },
    backgroundNotification = false,
  ) {
    const parentId = task.parentSessionId;
    if (this.ports.sessions.closed(parentId)) throw new Error("busy: 父会话已关闭");
    const text = backgroundNotification
      ? `<task-notification>\nagentId: ${task.agentId}\nstatus: ${task.status}\nsummary: ${escapeXml(task.description)}\n${escapeXml(task.result ?? task.error ?? "No output.")}\n</task-notification>`
      : reply
        ? formatSubagentMessage({
            agentId: task.agentId,
            agentType: task.agentType,
            summary: reply.summary,
            message: reply.message,
          })
        : agentTaskNotification({
            ...task,
            parentToolCallId: task.parentToolCallId ?? task.agentId,
            childSessionId: task.childSessionId ?? "",
            color: task.color ?? "blue",
            background: task.background ?? true,
            startedAt: task.startedAt ?? Date.now(),
            totalToolUseCount: task.totalToolUseCount ?? 0,
            totalTokens: task.totalTokens ?? 0,
          } as SubagentTask);
    const promotedCompletion = !reply && task.backgroundedByInput === true && task.status !== "aborted";
    const wakeParent = backgroundNotification || promotedCompletion;
    const input: PluginInput = {
      sessionId: parentId,
      deliveryId: randomUUID(),
      ...(wakeParent ? { backgroundNotification: true } : {}),
      text,
      ...(!backgroundNotification
        ? {
            agentMessageKind: reply ? ("reply" as const) : ("notification" as const),
            receivedDuringRun: this.ports.sessions.active(parentId)?.runId,
          }
        : {}),
      subagentNotification: {
        agentId: task.agentId,
        agentType: task.agentType,
        description: reply?.summary ?? task.description,
      },
    };
    const active = this.ports.sessions.active(parentId);
    const inbox = this.pending.get(parentId) ?? [];
    inbox.push(input);
    this.pending.set(parentId, inbox);
    // Acceptance is durable and independent of starting a model turn.
    this.save(parentId);
    if (active) this.offer(parentId, active);
    if (wakeParent && (!active || active.aborted)) {
      if (backgroundNotification && this.isChild(parentId)) await this.wake(input);
      else this.wakeAfterInput(input);
    }
  }
}
