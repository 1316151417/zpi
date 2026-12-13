// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import { type Automation, isOneShotAutomation, type ScheduleRule } from "../../shared/automations.ts";
export function hasAutomationFailureState(task: Automation) {
  return (
    task.lifecycleStatus === "failed" ||
    task.dispatchStatus === "failed_to_dispatch" ||
    Boolean(task.lastError?.trim())
  );
}
export function resolveAutomationStatusKind(task: Automation) {
  return task.lifecycleStatus === "active" && !task.enabled ? "paused" : task.lifecycleStatus;
}
export const frequencyLabels = {
  hourly: "每小时",
  daily: "每天",
  weekdays: "每工作日",
  weekly: "每周",
  monthly: "每月",
  custom: "自定义",
};
export type CronFrequency = keyof typeof frequencyLabels;
export type CustomRepeatUnit = ScheduleRule["unit"];
export const unitLabels: Record<CustomRepeatUnit, string> = {
  minute: "分钟",
  hourly: "小时",
  daily: "天",
  weekly: "周",
  monthly: "个月",
  yearly: "年",
};
export const weekdayLabels = ["日", "一", "二", "三", "四", "五", "六"];
export const statusMeta = {
  active: ["bg-success", "运行中"],
  paused: ["bg-warning", "已暂停"],
  completed: ["bg-foreground-subtlest", "已完成"],
  failed: ["bg-destructive", "已失败"],
};
export interface CronBuilderState {
  frequency: CronFrequency;
  hour: number;
  minute: number;
  weekdays: number[];
  dayOfMonth: number;
  customInterval: number;
  customUnit: CustomRepeatUnit;
  customWeekdays: number[];
  customMonthDays: number[];
  customMonth: number;
  customMonthlyMode: NonNullable<ScheduleRule["monthlyMode"]>;
}

export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

export const pad2 = (value: number): string => String(value).padStart(2, "0");
const AUTOMATION_CARD_RELATIVE_NEXT_RUN_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;

export function buildCronExpr(state: CronBuilderState): string {
  const { frequency, hour, minute, weekdays, dayOfMonth } = state;
  switch (frequency) {
    case "hourly":
      return `${minute} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly": {
      const days = weekdays.length > 0 ? [...weekdays].sort((a, b) => a - b).join(",") : "*";
      return `${minute} ${hour} * * ${days}`;
    }
    case "monthly":
      return `${minute} ${hour} ${dayOfMonth} * *`;
    case "custom": {
      const interval = Math.max(1, Math.floor(state.customInterval));
      if (state.customUnit === "minute") {
        return interval <= 59 ? `*/${interval} * * * *` : "* * * * *";
      }
      if (state.customUnit === "hourly") {
        return interval <= 24 ? `${minute} */${interval} * * *` : `${minute} * * * *`;
      }
      if (state.customUnit === "daily") {
        return interval <= 31 ? `${minute} ${hour} */${interval} * *` : `${minute} ${hour} * * *`;
      }
      if (state.customUnit === "weekly") {
        const days = state.customWeekdays.length > 0 ? state.customWeekdays.join(",") : "1";
        return `${minute} ${hour} * * ${days}`;
      }
      if (state.customUnit === "monthly") {
        if (state.customMonthlyMode === "weekday") {
          return `${minute} ${hour} * * ${state.customWeekdays[0] ?? 1}#1`;
        }
        const days = state.customMonthDays.length > 0 ? state.customMonthDays.join(",") : "1";
        return `${minute} ${hour} ${days} * *`;
      }
      const yearMonth = Math.min(12, Math.max(1, Math.floor(state.customMonth)));
      const yearDay = state.customMonthDays[0] ?? new Date().getDate();
      return `${minute} ${hour} ${yearDay} ${yearMonth} *`;
    }
  }
}

function parseCronToBuilder(expr: string): CronBuilderState {
  const fallback: CronBuilderState = {
    frequency: "custom",
    hour: 9,
    minute: 0,
    weekdays: [1],
    dayOfMonth: 1,
    customInterval: 1,
    customUnit: "daily",
    customWeekdays: [1],
    customMonthDays: [1],
    customMonth: new Date().getMonth() + 1,
    customMonthlyMode: "date",
  };
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return fallback;
  const [min, hr, dom, mon, dow] = parts;
  const minNum = Number(min);
  const hrNum = Number(hr);
  const isNum = (v: string) => /^\d+$/.test(v);

  const minuteInterval = /^\*\/([1-9]\d*)$/.exec(min);
  if (minuteInterval && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      customInterval: Number(minuteInterval[1]),
      customUnit: "minute",
    };
  }

  const hourlyInterval = /^\*\/(\d+)$/.exec(hr);
  if (isNum(min) && hourlyInterval && dom === "*" && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      minute: minNum,
      customInterval: Math.max(1, Number(hourlyInterval[1])),
      customUnit: "hourly",
    };
  }
  const dailyInterval = /^\*\/(\d+)$/.exec(dom);
  if (isNum(min) && isNum(hr) && dailyInterval && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      hour: hrNum,
      minute: minNum,
      customInterval: Math.max(1, Number(dailyInterval[1])),
      customUnit: "daily",
    };
  }

  if (isNum(min) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { ...fallback, frequency: "hourly", minute: minNum };
  }
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow === "*") {
    return { ...fallback, frequency: "daily", hour: hrNum, minute: minNum };
  }
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow === "1-5") {
    return { ...fallback, frequency: "weekdays", hour: hrNum, minute: minNum };
  }
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow !== "*") {
    const days = dow.split(",").map(Number);
    if (days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      return { ...fallback, frequency: "weekly", hour: hrNum, minute: minNum, weekdays: days };
    }
  }
  if (isNum(min) && isNum(hr) && isNum(dom) && isNum(mon) && dow === "*") {
    const monthNum = Number(mon);
    if (monthNum >= 1 && monthNum <= 12) {
      return {
        ...fallback,
        frequency: "custom",
        hour: hrNum,
        minute: minNum,
        customUnit: "yearly",
        customMonth: monthNum,
        customMonthDays: [Number(dom)],
      };
    }
  }
  if (isNum(min) && isNum(hr) && isNum(dom) && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "monthly",
      hour: hrNum,
      minute: minNum,
      dayOfMonth: Number(dom),
    };
  }
  return fallback;
}

type Schedule = Pick<Automation, "cronExpr" | "scheduleRule">;
export function initialBuilder(task?: Schedule): CronBuilderState {
  const base = parseCronToBuilder(task?.cronExpr ?? "0 9 * * *");
  const rule = task?.scheduleRule;
  if (!rule) return base;
  return {
    ...base,
    frequency: "custom",
    hour: rule.hour,
    minute: rule.minute,
    customInterval: rule.interval,
    customUnit: rule.unit,
    customWeekdays: rule.weekdays ?? [1],
    customMonthDays: rule.monthDays ?? [rule.unit === "yearly" ? new Date(rule.anchorAt).getDate() : 1],
    customMonth: rule.months?.[0] ?? new Date(rule.anchorAt).getMonth() + 1,
    customMonthlyMode: rule.monthlyMode ?? "date",
  };
}
export function describeCronBuilder(state: CronBuilderState): string {
  const minute = pad2(state.minute);
  const time = `${pad2(state.hour)}:${minute}`;
  const { customInterval: n, customUnit, customMonthDays, customWeekdays } = state;
  switch (state.frequency) {
    case "hourly":
      return `每小时的第 ${minute} 分`;
    case "daily":
    case "weekdays":
      return `${frequencyLabels[state.frequency]} ${time}`;
    case "weekly":
      return `每周${WEEKDAY_ORDER.filter((d) => state.weekdays.includes(d))
        .map((d) => weekdayLabels[d])
        .join("、")} ${time}`;
    case "monthly":
      return `每月 ${state.dayOfMonth} 号 ${time}`;
    case "custom":
      switch (customUnit) {
        case "minute":
          return `每 ${n} 分钟`;
        case "hourly":
          return `每 ${n} 小时的第 ${minute} 分`;
        case "daily":
          return `每 ${n} 天，${time}`;
        case "weekly":
          return `每 ${n} 周的周${customWeekdays.map((day) => weekdayLabels[day]).join("、")}，${time}`;
        case "monthly":
          return state.customMonthlyMode === "weekday"
            ? `每 ${n} 个月的第一个周${weekdayLabels[customWeekdays[0] ?? 1]}，${time}`
            : `每 ${n} 个月的 ${customMonthDays.join(", ")} 日，${time}`;
        case "yearly":
          return `每 ${n} 年的 ${state.customMonth} 月 ${customMonthDays[0] ?? 1} 日，${time}`;
      }
  }
}
export function canVisualizeCronInAutomationEditor(expr: string, builder = parseCronToBuilder(expr)) {
  const cron = expr.trim().replace(/\s+/g, " ");
  return !/^\d+ \d+ \d+ (?:\d+|\*\/\d+) \*$/.test(cron) && buildCronExpr(builder) === cron;
}
export function describeAutomationCardSchedule(task: Schedule & Pick<Automation, "recurring" | "maxRuns">) {
  if (isOneShotAutomation(task)) return frequencyLabels.custom;
  const builder = initialBuilder(task);
  if (!task.scheduleRule && !canVisualizeCronInAutomationEditor(task.cronExpr, builder))
    return frequencyLabels.custom;
  return describeCronBuilder(builder);
}
export function formatGmtOffset(offsetMinutes = -new Date().getTimezoneOffset()): string {
  if (offsetMinutes === 0) return "GMT";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const absoluteMinutes = Math.abs(offsetMinutes);
  const hours = Math.floor(absoluteMinutes / 60);
  const minutes = absoluteMinutes % 60;
  return `GMT${sign}${hours}${minutes > 0 ? `:${pad2(minutes)}` : ""}`;
}

export function formatDateTime(ts: number | undefined): string {
  if (!ts) return "-";
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatAutomationCardNextRun(ts: number | undefined, now: number) {
  if (!ts || ts <= now) return null;
  const diff = ts - now;
  if (diff > AUTOMATION_CARD_RELATIVE_NEXT_RUN_THRESHOLD_MS) return formatDateTime(ts);
  if (diff < 60_000) return "1 分钟内";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟后`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时后`;
  return `${Math.round(diff / 86_400_000)} 天后`;
}
export function formatDuration(startTs: number | undefined, endTs: number | undefined): string {
  if (!startTs || !endTs || endTs < startTs) return "-";
  const totalSec = Math.round((endTs - startTs) / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min <= 0) return `${sec}s`;
  return `${min}m ${sec}s`;
}
