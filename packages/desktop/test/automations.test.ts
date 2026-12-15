import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  buildRelativeDelaySchedule,
  computeScheduleRuleNextRunAt,
} from "../src/main/automations/automationCron.ts";
import { Automations } from "../src/main/automations/service.ts";
import {
  canVisualizeCronInAutomationEditor,
  describeAutomationCardSchedule,
  initialBuilder,
} from "../src/renderer/automations/automationFormat.ts";
import { type AutomationInput, automationLimit, limitMessage } from "../src/shared/automations.ts";

const anchor = new Date(2026, 0, 5, 8, 57, 23).getTime();
const minute = 60_000;
const input: AutomationInput = {
  projectId: "project",
  title: "提醒",
  prompt: "查看待办事项",
  modelSelection: { provider: "custom", modelId: "fake", reasoning: "none" },
  cronExpr: "0 9 * * 1-5",
};
const binding = { workspacePath: "/project", targetTaskId: "session", recurring: false };
const services: Automations[] = [];
function fixture(path = ":memory:") {
  const report = vi.fn();
  const dispatch = vi.fn(async () => ({
    sessionId: "session",
    result: Promise.resolve({ outcome: "succeeded" as const }),
  }));
  const service = new Automations(path, {
    workspace: () => "/project",
    validSelection: () => true,
    report,
    dispatch,
  });
  services.push(service);
  return { service, dispatch, report };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(anchor);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((s) => s.close()));
});

test("a delayed task keeps its original deadline when edited, and a manual run does not spend its scheduled count", async () => {
  const { service, dispatch } = fixture();
  const task = service.save({ ...input, ...buildRelativeDelaySchedule(8) }, undefined, false, binding);
  const id = task.automationId;
  expect(task.nextRunAt).toBe(anchor + 8 * minute);
  vi.setSystemTime(anchor + minute);
  expect(service.save({ ...input, title: "新标题" }, id).nextRunAt).toBe(task.nextRunAt);
  service.request({ action: "run", id });
  expect(() => service.request({ action: "run", id })).toThrow(/busy/);
  await settle();
  service.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(anchor + 8 * minute);
  service.tick();
  service.tick();
  await settle();
  expect(dispatch).toHaveBeenCalledTimes(2);
  const snapshot = service.request({ action: "list", history: id });
  expect(snapshot.tasks[0]).toMatchObject({
    runCount: 2,
    scheduledRunCount: 1,
    enabled: false,
    lifecycleStatus: "completed",
  });
  expect(snapshot.runs.map((r) => [r.trigger, r.outcome])).toEqual([
    ["schedule", "succeeded"],
    ["manual", "succeeded"],
  ]);
  service.request({ action: "deleteRun", id, runId: snapshot.runs[1].runId });
  expect(service.request({ action: "list", history: id }).runs).toHaveLength(1);
  service.request({ action: "delete", id });
  expect(service.request({ action: "list", history: id })).toEqual({ tasks: [], runs: [], pages: 1 });
});

test("a five minute miss records a skip, expires a one-shot reminder and advances a repeating schedule", () => {
  const { service, dispatch } = fixture();
  const once = service.save({ ...input, ...buildRelativeDelaySchedule(2) }, undefined, false, binding);
  const recurring = service.save({ ...input, cronExpr: "*/2 * * * *" });
  vi.setSystemTime(anchor + 7 * minute);
  service.tick();
  expect(dispatch).not.toHaveBeenCalled();
  const { runs, tasks } = service.request({ action: "list", history: once.automationId });
  expect(runs[0].dispatchStatus).toBe("skipped");
  expect(tasks.find((t) => t.automationId === once.automationId)?.lifecycleStatus).toBe("completed");
  expect(tasks.find((t) => t.automationId === recurring.automationId)?.nextRunAt).toBe(anchor + 8 * minute);
});

test("transient dispatch failures retry the same occurrence, permanent failures require restart", async () => {
  const { service, dispatch } = fixture();
  const id = service.save({ ...input, cronExpr: "*/1 * * * *" }).automationId;
  dispatch.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("configuration: model"));
  vi.setSystemTime(anchor + minute);
  service.tick();
  await settle();
  expect(service.list()[0].retryAt).toBe(anchor + 90_000);
  service.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(anchor + 90_000);
  service.tick();
  await settle();
  const snapshot = service.request({ action: "list", history: id });
  expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.runs[0]).toMatchObject({ attempts: 2, dispatchStatus: "failed_to_dispatch" });
  expect(snapshot.tasks[0].lifecycleStatus).toBe("failed");
  service.request({ action: "restart", id });
  vi.setSystemTime(anchor + 2 * minute);
  service.tick();
  await settle();
  expect(service.list()[0]).toMatchObject({ runCount: 1, enabled: true, nextRunAt: anchor + 3 * minute });
});

test("editing a finite conversation schedule preserves the limit and the original session", async () => {
  const { service } = fixture();
  const task = service.save(input, undefined, false, { ...binding, maxRuns: 2 });
  const id = task.automationId;
  service.save({ ...input, cronExpr: "*/2 * * * *" }, id, true);
  for (let n = 1; n <= 3; n++) {
    vi.setSystemTime(anchor + n * 2 * minute);
    service.tick();
    await settle();
  }
  expect(service.list()[0]).toMatchObject({
    targetTaskId: "session",
    maxRuns: 2,
    runCount: 2,
    lifecycleStatus: "completed",
  });
});

test("restart persists paused tasks, skips dispatch until resumed and honors the last allowed date", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-automations-"));
  const path = join(dir, "automations.sqlite");
  try {
    const { service } = fixture(path);
    const task = service.save({ ...input, cronExpr: "*/1 * * * *", endAt: anchor + minute });
    service.request({ action: "pause", id: task.automationId });
    await service.close();
    vi.setSystemTime(anchor + minute);
    const restart = fixture(path);
    restart.service.start();
    expect(restart.dispatch).not.toHaveBeenCalled();
    restart.service.request({ action: "resume", id: task.automationId });
    restart.service.tick();
    await settle();
    expect(restart.service.list()[0]).toMatchObject({ lifecycleStatus: "completed", runCount: 1 });
    await restart.service.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("calendar schedules respect Monday-first weeks, short months and leap days", () => {
  const base = { anchorAt: anchor, hour: 9, minute: 0, interval: 1 };
  expect(computeScheduleRuleNextRunAt({ ...base, unit: "weekly", weekdays: [0, 1] })).toBe(
    new Date(2026, 0, 5, 9).getTime(),
  );
  expect(
    computeScheduleRuleNextRunAt(
      { ...base, unit: "monthly", monthDays: [31] },
      new Date(2026, 1, 1).getTime(),
    ),
  ).toBe(new Date(2026, 2, 31, 9).getTime());
  expect(computeScheduleRuleNextRunAt({ ...base, unit: "yearly", months: [2], monthDays: [29] })).toBe(
    new Date(2028, 1, 29, 9).getTime(),
  );
});

test("invalid schedules fail before storage and the global limit includes paused tasks", () => {
  const { service } = fixture();
  expect(() => service.save({ ...input, cronExpr: "0 0 9 * * *" })).toThrow(/invalid_input/);
  expect(() =>
    service.save({
      ...input,
      scheduleRule: { unit: "weekly", hour: 9, minute: 0, interval: 1, anchorAt: anchor },
    }),
  ).toThrow(/weekdays/);
  expect(() => service.save({ ...input, cronExpr: "50 8 5 1 *" }, undefined, false, binding)).toThrow(
    /已过去/,
  );
  expect(service.list()).toHaveLength(0);
  for (let i = 0; i < automationLimit; i++) {
    const { automationId: id } = service.save(input);
    service.request({ action: "pause", id });
  }
  expect(() => service.save(input)).toThrow(limitMessage);
});

test("a suspended computer cannot dispatch a task beyond its end date, even during the grace period", () => {
  const { service, dispatch } = fixture();
  service.save({ ...input, cronExpr: "*/1 * * * *", endAt: anchor + minute });
  vi.setSystemTime(anchor + minute + 1);
  service.tick();
  expect(dispatch).not.toHaveBeenCalled();
  expect(service.list()[0].lifecycleStatus).toBe("completed");
});

test("history reads one page, clamps after deletion and keeps the most recent manual result available", async () => {
  const { service } = fixture();
  const id = service.save(input).automationId;
  for (let i = 0; i < 9; i++) {
    service.request({ action: "run", id });
    await settle();
  }
  expect(service.request({ action: "list" }).runs).toHaveLength(0);
  const first = service.request({ action: "list", history: id });
  const last = service.request({ action: "list", history: id, page: 2 });
  expect(first.pages).toBe(2);
  expect(first.runs).toHaveLength(8);
  expect(last.runs).toHaveLength(1);
  expect(service.request({ action: "latestManual", id }).runs).toEqual([first.runs[0]]);
  const after = service.request({ action: "deleteRun", id, runId: last.runs[0].runId, history: id, page: 2 });
  expect(after.pages).toBe(1);
  expect(after.runs).toEqual(first.runs);
});

test("a partial weekday list or a fixed date cannot be represented as a different recurring schedule", () => {
  for (const cronExpr of ["0 9 * * 1,3-5", "0 9 10 1 *", "0 9 10 */2 *"]) {
    expect(canVisualizeCronInAutomationEditor(cronExpr)).toBe(false);
    expect(describeAutomationCardSchedule({ cronExpr, recurring: true })).toBe("自定义");
  }
  expect(describeAutomationCardSchedule({ ...input, recurring: false })).toBe("自定义");
  expect(describeAutomationCardSchedule({ ...input, recurring: true })).toBe("每工作日 09:00");
});

test("calendar rules take precedence over placeholder cron in the editor and on cards", () => {
  const task = {
    ...input,
    recurring: true,
    scheduleRule: { unit: "yearly" as const, anchorAt: anchor, hour: 7, minute: 5, interval: 2 },
  };
  expect(initialBuilder(task)).toMatchObject({
    frequency: "custom",
    customUnit: "yearly",
    customMonth: 1,
    customMonthDays: [5],
  });
  expect(describeAutomationCardSchedule(task)).toBe("每 2 年的 1 月 5 日，07:05");
});

test("startup closes interrupted runs without replaying uncertain dispatches or changing finished history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-recover-"));
  const path = join(dir, "automation.db");
  try {
    const { service } = fixture(path);
    const { automationId: id, nextRunAt } = service.save(input);
    for (let i = 0; i < 3; i++) {
      service.request({ action: "run", id });
      await settle();
    }
    const { runs } = service.request({ action: "list", history: id });
    await service.close();
    // Simulate the two persisted states an abrupt exit can leave behind.
    const db = new DatabaseSync(path);
    try {
      const update = db.prepare("UPDATE automation_runs SET data=? WHERE id=?");
      update.run(JSON.stringify({ ...runs[0], outcome: "running" }), runs[0].runId);
      update.run(
        JSON.stringify({
          ...runs[1],
          trigger: "schedule",
          scheduledAt: nextRunAt,
          dispatchStatus: "claimed",
          outcome: undefined,
          sessionId: undefined,
        }),
        runs[1].runId,
      );
    } finally {
      db.close();
    }
    vi.setSystemTime(nextRunAt ?? anchor);
    const restart = fixture(path);
    restart.service.start();
    const recovered = restart.service.request({ action: "list", history: id });
    expect(restart.dispatch).not.toHaveBeenCalled();
    expect(recovered.tasks[0].lifecycleStatus).toBe("failed");
    expect(recovered.runs[0].outcome).toBe("stopped");
    expect(recovered.runs[1].dispatchStatus).toBe("failed_to_dispatch");
    expect(recovered.runs[2]).toEqual(runs[2]);
    await restart.service.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removing the legacy setting pauses only active read-only tasks and preserves their schedules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-old-schedules-"));
  const path = join(dir, "automations.sqlite");
  try {
    const { service } = fixture(path);
    const regular = service.save(input);
    const readOnly = service.save(input);
    expect(regular).not.toHaveProperty("mode");
    await service.close();
    const db = new DatabaseSync(path);
    try {
      const update = db.prepare("UPDATE automations SET data=json_set(data,'$.mode',?) WHERE id=?");
      update.run("plan", readOnly.automationId);
      update.run("yolo", regular.automationId);
    } finally {
      db.close();
    }
    const restart = fixture(path);
    expect(restart.service.get(regular.automationId)).toEqual(regular);
    expect(restart.service.get(readOnly.automationId)).toEqual({
      ...readOnly,
      enabled: false,
      lifecycleStatus: "paused",
    });
    await restart.service.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
