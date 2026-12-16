import { join } from "node:path";
import {
  type AssistantBinding,
  type AssistantHost,
  type AssistantTask,
  assistantSession,
} from "@zpi-dev/assistant";
import { sessionReferenceTranscriptReverse } from "@zpi-dev/builtin-plugins/transcripts";
import type { AssistantSnapshot, CombinedSelection, ProjectRecord, SessionRecord } from "../shared/bridge.ts";
import type { Automations } from "./automations/service.ts";
import { automationPlugin } from "./automations/tools.ts";
import type { WorkerHistoryIndex } from "./history-storage.ts";

export interface AssistantCreation {
  binding: AssistantBinding;
  title: string;
  selection?: CombinedSelection;
}

interface Ports {
  workspace: string;
  records: ReadonlyMap<string, SessionRecord>;
  projects(): ProjectRecord[];
  addProject(path: string): Promise<ProjectRecord>;
  selection(id: string): CombinedSelection | null;
  enabledSince(): number | null;
  saveEnabledSince(value: number | null): void;
  busy(id: string): boolean;
  valid(model: CombinedSelection): boolean;
  reporting(id: string): boolean;
  create(
    projectId: string | null,
    options: { assistant: AssistantCreation; cwd?: string },
  ): Promise<SessionRecord>;
  run(id: string, text: string, fallback?: CombinedSelection): Promise<{ queued: boolean }>;
  discardDraft(id: string): Promise<void>;
  history(id: string): Promise<WorkerHistoryIndex>;
  close(id: string): Promise<void>;
  changed(): void;
}

function summary(record: SessionRecord): AssistantTask {
  return {
    id: record.id,
    title: record.title,
    projectId: record.projectId,
    status: record.pendingQuestion
      ? "waiting"
      : record.running
        ? "running"
        : (record.status ?? "interrupted"),
    updatedAt: record.updatedAt,
    ...(record.assistant?.kind === "task" && record.assistant.automationId
      ? { automationId: record.assistant.automationId }
      : {}),
  };
}

// Ownership is saved in the same transaction as the desktop task, including crash recovery.
// Schedules use an isolated instance of the existing scheduler (same schema, separate quota).
export class DesktopAssistant {
  private readonly ports: Ports;
  readonly automations: Automations;
  private opening?: Promise<SessionRecord>;
  private rootId?: string;

  constructor(ports: Ports, automations: Automations) {
    this.ports = ports;
    this.automations = automations;
  }
  restore() {
    for (const record of this.ports.records.values()) {
      if (record.assistant?.kind !== "root") continue;
      if (this.rootId && this.rootId !== record.id) throw new Error("storage: 助理会话重复");
      this.rootId = record.id;
    }
  }
  private model() {
    return this.rootId ? this.ports.selection(this.rootId) : null;
  }
  enabledSince() {
    const since = this.ports.enabledSince();
    if (since === null) return null;
    const model = this.model();
    return model && this.ports.valid(model) ? since : null;
  }
  assertEnabled() {
    if (this.enabledSince() === null) throw new Error("configuration: 助理未开启或默认模型不可用");
  }
  setEnabled(enabled: boolean) {
    if (enabled) {
      const model = this.model();
      if (!model || !this.ports.valid(model)) throw new Error("configuration: 请先选择可用的助理模型");
    } else if (
      this.rootId &&
      (this.ports.busy(this.rootId) || this.tasks((t) => this.ports.busy(t.id)).length)
    ) {
      throw new Error("busy: 请先停止助理和正在执行的任务，或等待它们完成");
    }
    if (enabled === (this.ports.enabledSince() !== null)) return;
    this.ports.saveEnabledSince(enabled ? Date.now() : null);
    this.ports.changed();
  }
  // Never silently start schedules again when a removed model is later re-added.
  reconcileModel() {
    if (this.ports.enabledSince() !== null && this.enabledSince() === null) this.ports.saveEnabledSince(null);
  }
  open() {
    this.assertEnabled();
    return structuredClone(this.root());
  }
  prepare(): Promise<SessionRecord> {
    if (this.rootId) return Promise.resolve(structuredClone(this.root()));
    this.opening ??= this.ports
      .create(null, {
        cwd: join(this.ports.workspace, "assistant"),
        assistant: { binding: { kind: "root" }, title: "助理" },
      })
      .then((record) => {
        this.rootId = record.id;
        this.ports.changed();
        return record;
      })
      .finally(() => {
        this.opening = undefined;
      });
    return this.opening;
  }
  private root() {
    const root = this.rootId ? this.ports.records.get(this.rootId) : undefined;
    if (root?.assistant?.kind !== "root") throw new Error("not_found: 助理会话不可用");
    return root;
  }
  private tasks(
    include: (task: SessionRecord, binding: Extract<AssistantBinding, { kind: "task" }>) => boolean,
  ) {
    return [...this.ports.records.values()]
      .filter(
        (record) =>
          record.assistant?.kind === "task" &&
          record.assistant.ownerId === this.rootId &&
          !record.draft &&
          include(record, record.assistant),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  snapshot(): AssistantSnapshot {
    const selection = this.model();
    const enabled = this.enabledSince() !== null;
    return structuredClone({
      enabled,
      root: enabled ? this.root() : undefined,
      // Historical scheduled runs are paged by the scheduler and loaded on demand.
      tasks: enabled
        ? this.tasks(
            (record, binding) => !binding.automationId || !!record.running || !!record.pendingQuestion,
          )
        : [],
      automations: enabled ? this.automations.list() : [],
      selection,
      selectionValid: !!selection && this.ports.valid(selection),
    });
  }
  private owned(id: string) {
    const record = this.ports.records.get(id);
    if (
      record?.assistant?.kind !== "task" ||
      record.assistant.ownerId !== this.root().id ||
      record.assistant.closedAt !== undefined ||
      record.draft ||
      record.diagnostic ||
      record.archivedAt != null
    )
      throw new Error("not_found: 任务不存在或已结束");
    return record;
  }
  scheduled(automationId: string, title: string, selection: CombinedSelection): AssistantCreation {
    return { binding: { kind: "task", ownerId: this.root().id, automationId }, title, selection };
  }
  session() {
    const ownerId = this.root().id;
    const selection = () => {
      const selected = this.ports.selection(ownerId);
      if (!selected || !this.ports.valid(selected)) throw new Error("configuration: 请重新选择助理模型");
      return selected;
    };
    const host: AssistantHost = {
      projects: () => this.ports.projects().map(({ id, name, path }) => ({ id, name, path })),
      addProject: async (directory) => {
        this.assertEnabled();
        const { id, name, path } = await this.ports.addProject(directory);
        this.ports.changed();
        return { id, name, path };
      },
      reporting: () => this.ports.reporting(ownerId),
      list: (automationId) =>
        this.tasks(
          (t, binding) =>
            binding.automationId === automationId &&
            binding.closedAt === undefined &&
            !t.diagnostic &&
            t.archivedAt == null,
        ).map(summary),
      get: (id) => summary(this.owned(id)),
      create: async (title, text, projectId, signal) => {
        if (projectId !== null && !this.ports.projects().some((p) => p.id === projectId))
          throw new Error("not_found: 项目不存在");
        const { id } = await this.ports.create(projectId, {
          assistant: { binding: { kind: "task", ownerId }, title, selection: selection() },
        });
        try {
          signal?.throwIfAborted();
          await this.ports.run(id, text);
        } catch (error) {
          if (this.ports.records.get(id)?.draft) await this.ports.discardDraft(id);
          throw error;
        } finally {
          this.ports.changed();
        }
        return summary(this.owned(id));
      },
      send: async (id, text) => {
        this.owned(id);
        const current = this.ports.selection(id);
        const fallback = current && this.ports.valid(current) ? undefined : selection();
        const { queued } = await this.ports.run(id, text, fallback);
        this.ports.changed();
        return { ...summary(this.owned(id)), queued };
      },
      history: async (id, before) => {
        this.owned(id);
        const index = await this.ports.history(id);
        const { title } = this.owned(id);
        const page = index.page(before, 4);
        const transcript = sessionReferenceTranscriptReverse(title, id, page.entries.reverse());
        return { transcript, before: page.cursor };
      },
      close: (id) => {
        this.owned(id);
        return this.ports.close(id);
      },
    };
    return assistantSession(host, automationPlugin(this.automations, { assistant: true, selection }));
  }
}
