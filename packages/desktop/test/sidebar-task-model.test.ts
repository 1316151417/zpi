import { expect, it } from "vitest";
import {
  compareTasks,
  formatTaskRelativeTime,
  retainProjectLimits,
  taskPage,
} from "../src/renderer/sidebar-task-model.ts";

const task = (id: string, createdAt: number, updatedAt: number, running = false) => ({
  id,
  createdAt,
  updatedAt,
  running,
});
it("sorts running tasks by creation and other tasks by last activity", () => {
  const tasks = [
    task("a", 1, 20),
    task("b", 2, 10),
    task("c", 2, 10),
    task("run-a", 4, 100, true),
    task("run-b", 5, 0, true),
  ];
  expect([...tasks].sort((a, b) => compareTasks(a, b)).map((t) => t.id)).toEqual([
    "run-b",
    "run-a",
    "a",
    "c",
    "b",
  ]);
  expect(compareTasks(task("a", 1, 1, true), task("b", 1, 999, true))).toBeGreaterThan(0);
  expect(compareTasks({ ...task("a", 1, 1), status: "running" }, task("b", 2, 2))).toBeGreaterThan(0);
});
it("formats the activity time using source floor boundaries", () => {
  const now = 1_000_000_000;
  for (const [age, label] of [
    [0, "刚刚"],
    [59999, "刚刚"],
    [60000, "1分"],
    [3599999, "59分"],
    [3600000, "1小时"],
    [86399999, "23小时"],
    [86400000, "1天"],
  ] as const)
    expect(formatTaskRelativeTime(now - age, now)).toBe(label);
});
it("paginates at 5/20 boundaries and hides stale hasMore once the current limit is not filled", () => {
  for (const size of [5, 20])
    for (const total of [size, size + 1, size * 2, size * 2 + 1]) {
      const tasks = Array.from({ length: total }, (_, i) => i);
      expect(taskPage(tasks, size).items).toHaveLength(size);
      expect(taskPage(tasks, size).hasMore).toBe(total > size);
      expect(taskPage(tasks, size * 2).items).toHaveLength(Math.min(total, size * 2));
      expect(taskPage(tasks, size * 3).hasMore).toBe(false);
    }
  expect(taskPage([1, 2], 20, { hasMore: true, total: 41, loading: false }).hasMore).toBe(false);
  expect(taskPage([1, 2], 20, { hasMore: true, total: 41, loading: true }).hasMore).toBe(true);
  expect(retainProjectLimits({ a: 10, b: 15 }, new Set(["a"]))).toEqual({ a: 10 });
});
