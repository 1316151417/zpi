// Local SQLite scheduler, adapted from ZCode automationService, automationRepo and desktop scheduler (Apache-2.0).
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withTransaction } from "@zpi-dev/coding-agent";
import {
  type Automation,
  type AutomationInput,
  type AutomationRequest,
  type AutomationRun,
  type AutomationSnapshot,
  automationLimit,
  isOneShotAutomation,
  limitMessage,
} from "../../shared/automations.ts";
import {
  computeAutomationNextRunAt,
  computeInitialAutomationNextRunAt,
  inferMinuteIntervalScheduleRule,
  scheduleRuleDefinition,
} from "./automationCron.ts";
import { assertValidAutomationScheduleRule, isValidCronExpr } from "./automationCronValidation.ts";

export interface AutomationResult {
  outcome: "succeeded" | "stopped" | "failed";
  error?: string;
}
interface Runtime {
  changed?(): void;
  enabledSince?(): number | null;
  workspace(projectId: string | null, automationId: string): string;
  validSelection(model: AutomationInput["modelSelection"]): boolean;
  dispatch(
    task: Automation,
    runId: string,
  ): Promise<{ sessionId: string; result: Promise<AutomationResult> }>;
  report(error: unknown): void;
}
const pageSize = 8;
const inFlight = "(data->>'dispatchStatus'='claimed' OR data->>'outcome'='running')";
type Binding = Pick<Automation, "targetTaskId" | "recurring" | "maxRuns"> & { workspacePath?: string };
const resetDispatch = {
  dispatchStatus: "idle" as const,
  dispatchAttempts: 0,
  retryAt: undefined,
  lastError: undefined,
};
function advance(task: Automation, next: number | null) {
  if (
    next === null ||
    (task.endAt !== undefined && next > task.endAt) ||
    (!task.recurring && task.scheduledRunCount >= (task.maxRuns ?? 1))
  ) {
    task.nextRunAt = undefined;
    task.retryAt = undefined;
    task.lifecycleStatus = "completed";
    task.enabled = false;
  } else task.nextRunAt = next;
}
function validate(input: AutomationInput) {
  if (
    !input ||
    typeof input.title !== "string" ||
    !input.title.trim() ||
    input.title.length > 200 ||
    typeof input.prompt !== "string" ||
    !input.prompt.trim() ||
    (input.projectId !== null && typeof input.projectId !== "string") ||
    typeof input.modelSelection?.provider !== "string" ||
    typeof input.modelSelection?.modelId !== "string" ||
    typeof input.modelSelection?.reasoning !== "string" ||
    typeof input.cronExpr !== "string" ||
    !isValidCronExpr(input.cronExpr) ||
    (input.endAt !== undefined && !Number.isSafeInteger(input.endAt))
  )
    throw new Error("invalid_input: 定时任务配置无效");
  if (input.scheduleRule) assertValidAutomationScheduleRule(input.scheduleRule);
}
export class Automations {
  private db: DatabaseSync;
  private runtime: Runtime;
  private timer?: NodeJS.Timeout;
  private pending = new Set<Promise<void>>();
  private stopping = false;
  private changePending = false;
  private changed() {
    if (!this.runtime.changed || this.changePending) return;
    this.changePending = true;
    queueMicrotask(() => {
      this.changePending = false;
      if (!this.stopping) this.runtime.changed?.();
    });
  }
  constructor(path: string, runtime: Runtime) {
    this.runtime = runtime;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS automations(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS automation_runs(id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE, started INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS automation_runs_task ON automation_runs(task,started DESC);
      CREATE INDEX IF NOT EXISTS automation_in_flight ON automation_runs(task) WHERE ${inFlight};`);
    // Pause legacy read-only schedules before removing the old setting so they cannot silently gain write access.
    this.db.exec(`UPDATE automations SET data = json_remove(
      CASE WHEN data->>'mode'='plan' AND data->>'enabled'=1
        THEN json_set(data, '$.enabled', json('false'), '$.lifecycleStatus', 'paused')
        ELSE data END, '$.mode')
      WHERE json_type(data, '$.mode') IS NOT NULL`);
  }
  start() {
    if (this.timer) return;
    // The desktop holds the single-instance lock. A running entry here belonged to the last process.
    withTransaction(this.db, () => {
      const interrupted = this.db.prepare(`SELECT data FROM automation_runs WHERE ${inFlight}`).all();
      for (const row of interrupted) {
        const run: AutomationRun = JSON.parse(String(row.data));
        if (run.outcome === "running") this.log({ ...run, outcome: "stopped" });
        else {
          // Never replay an uncertain submission after a crash.
          const task = this.get(run.automationId);
          if (task) this.failed(task, run, new Error("应用在派发期间退出"), true);
        }
      }
    });
    this.timer = setInterval(this.tick, 20000);
    this.timer.unref();
    this.tick();
  }
  stop() {
    this.stopping = true;
    clearInterval(this.timer);
  }
  async close() {
    this.stop();
    await Promise.allSettled(this.pending);
    if (this.db.isOpen) this.db.close();
  }
  private tasks(query: string, ...args: (string | number)[]): Automation[] {
    return this.db
      .prepare(`SELECT data FROM automations ${query}`)
      .all(...args)
      .map((row) => JSON.parse(String(row.data)));
  }
  list(workspace?: string) {
    const order = "ORDER BY data->>'createdAt' DESC, rowid DESC";
    return workspace === undefined
      ? this.tasks(order)
      : this.tasks(`WHERE data->>'workspacePath'=? ${order}`, workspace);
  }
  get(id: string, workspace?: string) {
    const [task] = this.tasks("WHERE id=?", id);
    return workspace === undefined || task?.workspacePath === workspace ? task : undefined;
  }
  private assertCanCreate() {
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM automations").get();
    if (Number(count?.n) >= automationLimit) throw new Error(`invalid_input: ${limitMessage}`);
  }
  private put(task: Automation) {
    task.updatedAt = Date.now();
    this.db
      .prepare("INSERT INTO automations VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(task.automationId, JSON.stringify(task));
    this.changed();
    return task;
  }
  private log(run: AutomationRun) {
    run.updatedAt = Date.now();
    this.db
      .prepare("INSERT INTO automation_runs VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(run.runId, run.automationId, run.createdAt, JSON.stringify(run));
    this.changed();
  }
  private busy(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM automation_runs WHERE task=? AND ${inFlight} LIMIT 1`).get(id);
  }
  save(input: AutomationInput, id?: string, replaceSchedule = false, binding?: Binding): Automation {
    validate(input);
    if (!input.modelSelection || !this.runtime.validSelection(input.modelSelection))
      throw new Error("configuration: 请重新选择模型和思考程度");
    return withTransaction(this.db, () => {
      const now = Date.now();
      const existing = id ? this.get(id) : undefined;
      if (id !== undefined && !existing) throw new Error("not_found: 未找到该定时任务，可能已被删除");
      if (!existing) this.assertCanCreate();
      const automationId = existing?.automationId ?? randomUUID();
      const projectId = existing ? existing.projectId : input.projectId;
      const workspacePath =
        existing?.workspacePath ?? binding?.workspacePath ?? this.runtime.workspace(projectId, automationId);
      const task: Automation = {
        ...(existing ?? {
          automationId,
          projectId,
          workspacePath,
          createdAt: now,
          updatedAt: now,
          runCount: 0,
          scheduledRunCount: 0,
          ...resetDispatch,
          enabled: true,
          lifecycleStatus: "active",
          recurring: true,
          cronExpr: "",
        }),
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        modelSelection: input.modelSelection,
      };
      const preserve = task.targetTaskId && !task.scheduleEditedByUser && !binding && !replaceSchedule;
      if (!preserve) {
        const rule =
          input.scheduleRule ??
          inferMinuteIntervalScheduleRule(
            input.cronExpr,
            task.cronExpr === input.cronExpr && task.scheduleRule?.unit === "minute"
              ? task.scheduleRule.anchorAt
              : now,
          );
        const sameRule =
          rule && task.scheduleRule
            ? scheduleRuleDefinition(rule) === scheduleRuleDefinition(task.scheduleRule)
            : !rule && !task.scheduleRule;
        const changed =
          !existing ||
          !sameRule ||
          input.cronExpr !== task.cronExpr ||
          task.endAt !== input.endAt ||
          (binding && (binding.recurring !== task.recurring || binding.maxRuns !== task.maxRuns)) ||
          replaceSchedule;
        if (binding) {
          task.targetTaskId = binding.targetTaskId;
          task.recurring = binding.recurring;
          task.maxRuns = binding.recurring ? undefined : binding.maxRuns;
          task.scheduleEditedByUser = false;
        } else if (replaceSchedule && task.targetTaskId) {
          task.scheduleEditedByUser = true;
        }
        if (changed) {
          task.cronExpr = input.cronExpr.trim();
          task.endAt = input.endAt;
          task.scheduleRule = rule
            ? { ...rule, anchorAt: sameRule && task.scheduleRule ? task.scheduleRule.anchorAt : now }
            : undefined;
          const next = computeInitialAutomationNextRunAt(task, now);
          if (next === null || !Number.isSafeInteger(next))
            throw new Error("invalid_input: 计划没有可执行的日期");
          Object.assign(task, resetDispatch);
          task.enabled = task.lifecycleStatus !== "paused";
          if (task.enabled) task.lifecycleStatus = "active";
          advance(task, next);
        }
      }
      return this.put(task);
    });
  }
  pauseBound(id: string) {
    for (const task of this.tasks("WHERE data->>'targetTaskId'=? AND data->>'enabled'=1", id))
      this.toggle(task, false);
  }
  pauseSelf(id: string, workspace: string) {
    const task = this.get(id, workspace);
    if (!task?.enabled || task.lifecycleStatus !== "active") return false;
    this.toggle(task, false);
    return true;
  }
  delete(id: string, workspace?: string) {
    if (!this.get(id, workspace)) throw new Error("not_found: 未找到该定时任务，可能已被删除");
    this.db.prepare("DELETE FROM automations WHERE id=?").run(id);
    this.changed();
  }
  private toggle(task: Automation, enabled: boolean) {
    if (!["active", "paused"].includes(task.lifecycleStatus)) throw new Error("invalid_input: 任务已结束");
    task.enabled = enabled;
    task.lifecycleStatus = enabled ? "active" : "paused";
    this.put(task);
  }
  request(request: AutomationRequest): AutomationSnapshot {
    if (this.stopping) throw new Error("busy: 应用正在关闭");
    if (
      !request ||
      typeof request.action !== "string" ||
      (request.history !== undefined && typeof request.history !== "string") ||
      (request.page !== undefined && (!Number.isSafeInteger(request.page) || request.page < 1)) ||
      (request.action !== "list" &&
        (request.action !== "save" || request.id !== undefined) &&
        typeof request.id !== "string") ||
      (request.action === "deleteRun" && typeof request.runId !== "string") ||
      (request.action === "save" &&
        ((request.run !== undefined && typeof request.run !== "boolean") ||
          (request.replaceSchedule !== undefined && typeof request.replaceSchedule !== "boolean")))
    ) {
      throw new Error("invalid_input: 定时任务请求无效");
    }
    const { history, page = 1 } = request;
    if (request.action === "latestManual") {
      const row = this.db
        .prepare(
          "SELECT data FROM automation_runs WHERE task=? AND data->>'trigger'='manual' ORDER BY started DESC,rowid DESC LIMIT 1",
        )
        .get(request.id);
      return { tasks: [], runs: row ? [JSON.parse(String(row.data))] : [], pages: 1 };
    }
    if (request.action === "delete") this.delete(request.id);
    else if (request.action === "save") {
      if (request.id && request.run && this.busy(request.id))
        throw new Error("busy: 上一条正在运行中，请稍后再试");
      const task = this.save(request.input, request.id, request.replaceSchedule === true);
      if (request.run === true) this.claim(task, true);
    } else if (request.action !== "list") {
      const task = this.get(request.id);
      if (!task) throw new Error("not_found: 未找到该定时任务，可能已被删除");
      switch (request.action) {
        case "pause":
        case "resume":
          this.toggle(task, request.action === "resume");
          break;
        case "restart": {
          if (task.lifecycleStatus !== "failed") throw new Error("invalid_input: 仅失败的任务可以重新启动");
          Object.assign(task, resetDispatch, {
            runCount: 0,
            scheduledRunCount: 0,
            enabled: true,
            lifecycleStatus: "active",
          });
          advance(task, computeAutomationNextRunAt(task));
          this.put(task);
          break;
        }
        case "run":
          this.claim(task, true);
          break;
        case "deleteRun":
          this.db
            .prepare(
              "DELETE FROM automation_runs WHERE id=? AND task=? AND data->>'dispatchStatus'<>'claimed' AND coalesce(data->>'outcome','')<>'running'",
            )
            .run(request.runId, request.id);
          break;
        default:
          throw new Error("invalid_input: 无效操作");
      }
    }
    const tasks = this.list();
    if (!history) return { tasks, runs: [], pages: 1 };
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE task=?").get(history);
    const pages = Math.max(1, Math.ceil(Number(row?.n) / pageSize));
    const runs = this.db
      .prepare(
        "SELECT data FROM automation_runs WHERE task=? ORDER BY started DESC,rowid DESC LIMIT ? OFFSET ?",
      )
      .all(history, pageSize, (Math.min(page, pages) - 1) * pageSize)
      .map((row) => JSON.parse(String(row.data)));
    return { tasks, runs, pages };
  }
  tick = () => {
    if (this.stopping) return;
    try {
      if (this.runtime.enabledSince?.() === null) return;
      const now = Date.now();
      for (const task of this.tasks(
        `WHERE data->>'enabled'=1 AND
        (data->>'endAt' < ? OR COALESCE(data->>'retryAt',data->>'nextRunAt')<=?)`,
        now,
        now,
      )) {
        if (task.endAt !== undefined && task.endAt < now) {
          advance(task, null);
          this.put(task);
        } else this.claim(task, false);
      }
    } catch (error) {
      this.runtime.report(error);
    }
  };
  private claim(task: Automation, manual: boolean) {
    const since = this.runtime.enabledSince?.();
    if (since === null) throw new Error("configuration: 助理未开启");
    const now = Date.now();
    const scheduledAt = manual ? now : (task.nextRunAt as number);
    const run: AutomationRun = {
      runId: `${task.automationId}:${manual ? `manual:${randomUUID()}` : scheduledAt}`,
      automationId: task.automationId,
      trigger: manual ? "manual" : "schedule",
      scheduledAt,
      attempts: manual ? 1 : task.dispatchAttempts + 1,
      dispatchStatus: "claimed",
      createdAt: now,
      updatedAt: now,
    };
    const submit = withTransaction(this.db, () => {
      if (this.busy(task.automationId)) {
        if (!manual) return false;
        throw new Error("busy: 上一条正在运行中，请稍后再试");
      }
      const disabled = since !== undefined && scheduledAt < since;
      if (!manual && (disabled || (task.dispatchAttempts === 0 && scheduledAt <= now - 300000))) {
        this.log({
          ...run,
          dispatchStatus: "skipped",
          error: disabled ? "assistant_disabled" : "computer_asleep_or_app_not_running",
        });
        advance(task, isOneShotAutomation(task) ? null : computeAutomationNextRunAt(task, now));
        this.put(task);
        return false;
      }
      this.log(run);
      return true;
    });
    if (!submit) return;
    const pending = this.dispatch(task, run)
      .catch(this.runtime.report)
      .finally(() => this.pending.delete(pending));
    this.pending.add(pending);
  }
  private failed(task: Automation, run: AutomationRun, error: unknown, permanent = false) {
    const message = error instanceof Error ? error.message : String(error);
    this.log({ ...run, dispatchStatus: "failed_to_dispatch", error: message });
    if (run.trigger === "manual" || task.nextRunAt !== run.scheduledAt) return;
    task.lastError = message;
    task.dispatchStatus = "failed_to_dispatch";
    task.retryAt = undefined;
    if (
      permanent ||
      /^(configuration|invalid_input|not_found):/.test(message) ||
      (run.attempts >= 5 && !task.recurring)
    ) {
      task.enabled = false;
      task.lifecycleStatus = "failed";
    } else if (run.attempts >= 5) {
      task.dispatchAttempts = 0;
      task.dispatchStatus = "idle";
      advance(task, computeAutomationNextRunAt(task));
    } else {
      task.dispatchAttempts = run.attempts;
      task.retryAt = Date.now() + 30000 * 2 ** (run.attempts - 1);
    }
    this.put(task);
  }
  private async dispatch(original: Automation, run: AutomationRun) {
    const id = original.automationId;
    let accepted: Awaited<ReturnType<Runtime["dispatch"]>>;
    try {
      accepted = await this.runtime.dispatch(original, run.runId);
    } catch (error) {
      withTransaction(this.db, () => {
        const task = this.get(id);
        if (task) this.failed(task, run, error);
      });
      return;
    }
    withTransaction(this.db, () => {
      const task = this.get(id);
      if (!task) return;
      run.sessionId = accepted.sessionId;
      run.dispatchStatus = "dispatched";
      run.outcome = "running";
      this.log(run);
      task.runCount++;
      task.lastRunAt = Date.now();
      if (run.trigger === "schedule" && task.nextRunAt === run.scheduledAt) {
        task.scheduledRunCount++;
        Object.assign(task, resetDispatch, { dispatchStatus: "dispatched" });
        advance(task, computeAutomationNextRunAt(task));
      }
      this.put(task);
    });
    const result = await accepted.result;
    withTransaction(this.db, () => {
      const task = this.get(id);
      if (!task) return;
      this.log({ ...run, ...result });
      if (run.trigger === "schedule" && task.dispatchStatus === "dispatched") {
        task.lastError = result.outcome === "failed" ? (result.error ?? "执行失败") : undefined;
        this.put(task);
      }
    });
  }
}
