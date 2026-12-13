// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Plus,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type CronBuilderState,
  type CronFrequency,
  type CustomRepeatUnit,
  describeCronBuilder,
  formatGmtOffset,
  frequencyLabels,
  pad2,
  unitLabels,
  WEEKDAY_ORDER,
  weekdayLabels,
} from "./automationFormat.ts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./controls.tsx";
import { AutomationChevronDownIcon, AutomationTrashIcon } from "./icons.tsx";
import { AUTOMATION_FORM_FIELD_CLASSNAME } from "./primitives.tsx";
import { cn } from "./utils.ts";

const FREQUENCIES = Object.keys(frequencyLabels) as CronFrequency[];
const CUSTOM_REPEAT_INTERVAL_INPUT_MIN = 0;

const CUSTOM_REPEAT_INTERVAL_SCHEDULABLE_MIN = 1;
const CUSTOM_REPEAT_INTERVAL_MAX = 200;
const CUSTOM_REPEAT_SELECT_CONTENT_CLASS =
  "w-[var(--radix-select-trigger-width)] px-0 py-1.5 [&_[data-position=popper]]:px-1";
const CUSTOM_REPEAT_SELECT_ITEM_CLASS =
  "min-h-8 rounded-[8px] px-2 py-1.5 pr-8 text-ui-base leading-5 text-foreground-subtle data-[highlighted]:bg-menu-hover data-[highlighted]:text-foreground data-[state=checked]:bg-menu-hover data-[state=checked]:text-foreground";

function CustomRepeatSelectIndicator() {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
      <ChevronDown className="size-4" strokeWidth={2} />
    </span>
  );
}

function toggleDay(days: number[], day: number) {
  if (!days.includes(day)) return [...days, day];
  return days.length === 1 ? days : days.filter((d) => d !== day);
}

function RepeatDays({
  days,
  onChange,
  byDate = false,
  single = false,
}: {
  days: number[];
  onChange: (value: number[]) => void;
  byDate?: boolean;
  single?: boolean;
}) {
  const options = byDate ? Array.from({ length: 31 }, (_, i) => i + 1) : WEEKDAY_ORDER;
  return (
    <div className={byDate ? "grid grid-cols-10 gap-2.5" : "grid grid-cols-7 gap-2"}>
      {options.map((day) => {
        const active = single ? days[0] === day : days.includes(day);
        return (
          <button
            key={day}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(single ? [day] : toggleDay(days, day))}
            className={cn(
              "flex items-center justify-center border",
              byDate ? "h-7 w-full rounded-[8px] text-ui-sm" : "h-9 rounded-md text-ui-base",
              active
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border hover:bg-surface-hover",
            )}
          >
            {byDate ? day : weekdayLabels[day]}
          </button>
        );
      })}
    </div>
  );
}

function TimeOfDayPicker({
  hour,
  minute,
  onChange,
}: {
  hour: number;
  minute: number;
  onChange: (hour: number, minute: number) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="调度"
          className="inline-flex h-auto items-center gap-1 rounded-full bg-hover py-px pl-2 pr-1.5 text-ui-base leading-5 tabular-nums text-foreground transition-colors hover:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          {pad2(hour)}:{pad2(minute)}
          <span className="shrink-0 text-foreground-subtle">
            <AutomationChevronDownIcon />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="bottom" sideOffset={4} className="flex w-29 p-0">
        <ScrollNumberColumn count={24} selected={hour} onSelect={(value) => onChange(value, minute)} />
        <div className="w-px shrink-0 bg-border" />
        <ScrollNumberColumn count={60} selected={minute} onSelect={(value) => onChange(hour, value)} />
      </PopoverContent>
    </Popover>
  );
}

function ScrollNumberColumn({
  count,
  selected,
  onSelect,
  kind = "time",
  buttonTestIdPrefix,
}: {
  count: number;
  selected: number;
  onSelect: (value: number) => void;

  kind?: "date" | "time";
  buttonTestIdPrefix?: string;
}) {
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <ScrollArea className="h-52 w-14 shrink-0">
      <div className="flex flex-col gap-0.5 p-1">
        {Array.from({ length: count }, (_, index) => {
          const date = kind === "date";
          const value = date ? index + 1 : index;
          return (
            <button
              key={value}
              ref={value === selected ? selectedRef : undefined}
              type="button"
              data-testid={buttonTestIdPrefix ? `${buttonTestIdPrefix}-${value}` : undefined}
              onClick={() => onSelect(value)}
              className={cn(
                "rounded-md px-2 py-1 text-center tabular-nums transition-colors",
                date ? "text-ui-sm" : "text-ui-base",
                value === selected
                  ? date
                    ? "bg-primary text-primary-foreground"
                    : "bg-menu-hover text-foreground"
                  : date
                    ? "text-foreground-subtle hover:bg-surface-hover"
                    : "text-foreground-subtle hover:bg-menu-hover hover:text-foreground",
              )}
            >
              {pad2(value)}
            </button>
          );
        })}
      </div>
    </ScrollArea>
  );
}

function daysInMonth(month: number): number {
  return new Date(2024, month, 0).getDate();
}

function MonthDayPicker({
  month,
  day,
  onChange,
}: {
  month: number;
  day: number;
  onChange: (month: number, day: number) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="automation-year-monthday"
          aria-label="选择月份和日期"
          className="inline-flex h-auto items-center gap-1 rounded-full bg-hover py-px pl-2 pr-1.5 text-ui-base leading-5 tabular-nums text-foreground transition-colors hover:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          {month} 月 {day} 日
          <span className="shrink-0 text-foreground-subtle">
            <AutomationChevronDownIcon />
          </span>
        </button>
      </PopoverTrigger>

      <PopoverContent align="start" side="bottom" sideOffset={4} className="flex w-29 p-0">
        <ScrollNumberColumn
          count={12}
          selected={month}
          kind="date"
          buttonTestIdPrefix="automation-year-month-option"
          onSelect={(value) => onChange(value, Math.min(day, daysInMonth(value)))}
        />
        <div className="w-px shrink-0 bg-border" />
        <ScrollNumberColumn
          count={daysInMonth(month)}
          selected={day}
          kind="date"
          buttonTestIdPrefix="automation-year-day-option"
          onSelect={(value) => onChange(month, value)}
        />
      </PopoverContent>
    </Popover>
  );
}

function WeekdayPicker({
  weekdays,
  onChange,
}: {
  weekdays: number[];
  onChange: (weekdays: number[]) => void;
}) {
  const label = WEEKDAY_ORDER.filter((day) => weekdays.includes(day))
    .map((day) => weekdayLabels[day])
    .join("、");

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="选择星期"
          className="inline-flex h-auto max-w-full items-center gap-0.5 rounded-full bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground transition-colors hover:bg-selected data-[state=open]:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          <span className="truncate">{label}</span>
          <AutomationChevronDownIcon />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="w-40 p-1">
        {WEEKDAY_ORDER.map((day) => {
          const active = weekdays.includes(day);
          return (
            <button
              key={day}
              type="button"
              onClick={() => onChange(toggleDay(weekdays, day))}
              className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-ui-base text-foreground transition-colors hover:bg-menu-hover"
            >
              <span className="min-w-0 flex-1 truncate">{weekdayLabels[day]}</span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {active ? <Check className="size-3.5" aria-hidden="true" /> : null}
              </span>
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

function dayEnd(date: Date) {
  return date.setHours(23, 59, 59, 999);
}
function EndDatePicker({
  disabled,
  onChange,
  value,
}: {
  disabled: boolean;
  onChange: (value: number) => void;
  value: number;
}) {
  const [open, setOpen] = useState(false);
  const selectedDate = new Date(value);
  const [visibleMonth, setVisibleMonth] = useState(selectedDate);
  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayValue = dayEnd(new Date());
  const monthLabel = `${year}年${month + 1}月`;
  return (
    <Popover
      open={open}
      onOpenChange={(show) => {
        if (show) setVisibleMonth(selectedDate);
        setOpen(show);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="inline-flex h-9 w-[135px] items-center justify-center gap-1.5 rounded-lg border border-input-border bg-input pl-3 pr-3.5 text-ui-base font-normal leading-5 tracking-[-0.18px] text-foreground transition-colors hover:border-input-border-hover hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-input-border disabled:hover:bg-input"
        >
          <CalendarDays strokeWidth={2} className="size-5 shrink-0 text-foreground-subtle" />
          <span className="tabular-nums">
            {selectedDate.getFullYear()}/{pad2(selectedDate.getMonth() + 1)}/{pad2(selectedDate.getDate())}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-72 p-3">
        <div className="mb-3 flex h-8 items-center justify-between">
          <span className="text-ui-sm font-medium text-foreground">{monthLabel}</span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setVisibleMonth(new Date(year, month - 1, 1))}
              aria-label="上个月"
            >
              <ChevronLeft className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setVisibleMonth(new Date(year, month + 1, 1))}
              aria-label="下个月"
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-1">
          {[0, 1, 2, 3, 4, 5, 6].map((day) => (
            <span
              key={day}
              className="flex size-8 items-center justify-center text-ui-sm text-foreground-subtlest"
            >
              {weekdayLabels[day]}
            </span>
          ))}
          {Array.from({ length: firstWeekday }, (_, index) => (
            <span key={`blank-${index}`} className="size-8" />
          ))}
          {Array.from({ length: daysInMonth }, (_, index) => index + 1).map((day) => {
            const dateValue = dayEnd(new Date(year, month, day));
            const selected = dateValue === value;
            const isToday = dateValue === todayValue;
            const unavailable = dateValue < todayValue;
            return (
              <button
                key={day}
                type="button"
                disabled={unavailable}
                onClick={() => {
                  onChange(dateValue);
                  setOpen(false);
                }}
                className={cn(
                  "flex size-8 items-center justify-center rounded-[8px] text-ui-base tabular-nums transition-colors",
                  selected ? "bg-primary text-primary-foreground" : "text-foreground hover:bg-menu-hover",
                  isToday && !selected && "ring-1 ring-inset ring-border-hover",
                  unavailable && "cursor-not-allowed text-foreground-subtlest opacity-35",
                )}
              >
                {day}
              </button>
            );
          })}
          {Array.from({ length: 42 - firstWeekday - daysInMonth }, (_, index) => (
            <span key={`trailing-blank-${index}`} className="size-8" />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function CustomRepeatDialog({
  builder,
  endAt,
  onConfirm,
  onOpenChange,
}: {
  builder: CronBuilderState;
  endAt: number | undefined;
  onConfirm: (value: {
    interval: number;
    unit: CustomRepeatUnit;
    weekdays: number[];
    monthDays: number[];
    monthlyMode: CronBuilderState["customMonthlyMode"];
    endAt?: number;
  }) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [intervalInput, setIntervalInput] = useState(String(builder.customInterval));
  const [unit, setUnit] = useState<CustomRepeatUnit>(builder.customUnit);
  const [weekdays, setWeekdays] = useState(builder.customWeekdays);
  const [monthDays, setMonthDays] = useState(builder.customMonthDays);
  const [monthlyMode, setMonthlyMode] = useState(builder.customMonthlyMode);
  const [ends, setEnds] = useState(endAt !== undefined);
  const [endDate, setEndDate] = useState(() => {
    const date = new Date(endAt ?? Date.now());
    if (endAt === undefined) date.setDate(date.getDate() + 1);
    return dayEnd(date);
  });

  const interval = Number(intervalInput);
  const isIntervalValid =
    /^\d+$/.test(intervalInput) &&
    Number.isInteger(interval) &&
    interval >= CUSTOM_REPEAT_INTERVAL_SCHEDULABLE_MIN &&
    interval <= CUSTOM_REPEAT_INTERVAL_MAX;
  const canIncrementInterval = intervalInput === "" || interval < CUSTOM_REPEAT_INTERVAL_MAX;
  const canDecrementInterval = intervalInput !== "" && interval > CUSTOM_REPEAT_INTERVAL_INPUT_MIN;
  const stepInterval = (delta: 1 | -1) => {
    const currentInterval = /^\d+$/.test(intervalInput) ? interval : CUSTOM_REPEAT_INTERVAL_INPUT_MIN;
    const nextInterval = Math.min(
      CUSTOM_REPEAT_INTERVAL_MAX,
      Math.max(CUSTOM_REPEAT_INTERVAL_INPUT_MIN, currentInterval + delta),
    );
    setIntervalInput(String(nextInterval));
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100vh-2rem)] w-[400px] gap-0 overflow-y-auto border-border bg-card p-0 shadow-[0_20px_25px_-5px_rgba(0,0,0,0.1),0_8px_10px_-6px_rgba(0,0,0,0.1)]"
        aria-describedby={undefined}
      >
        <DialogHeader className="px-5 pb-5 pt-5">
          <DialogTitle className="text-ui-xl font-medium leading-[26px] tracking-[-0.12px]">
            自定义重复
          </DialogTitle>
          <DialogClose asChild>
            <button
              type="button"
              aria-label="关闭"
              className="absolute right-5 top-5 flex size-6 items-center justify-center rounded-[6px] opacity-80 transition-colors hover:bg-surface-hover hover:opacity-100"
            >
              <X className="size-4" strokeWidth={2} aria-hidden="true" />
            </button>
          </DialogClose>
        </DialogHeader>

        <div className="space-y-5 px-5">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="automation-custom-interval"
              className="text-ui-base leading-5 tracking-[-0.18px] text-foreground"
            >
              重复频率
            </label>
            <div className="grid grid-cols-2 gap-4">
              <div className="relative">
                <Input
                  id="automation-custom-interval"
                  type="number"
                  min={CUSTOM_REPEAT_INTERVAL_INPUT_MIN}
                  max={CUSTOM_REPEAT_INTERVAL_MAX}
                  step={1}
                  inputMode="numeric"
                  value={intervalInput}
                  aria-invalid={!isIntervalValid}
                  className="h-9 rounded-lg px-3 pr-10 text-ui-base leading-6 tracking-[-0.18px] [appearance:textfield] md:text-ui-base md:leading-5 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  data-testid="automation-custom-interval-select"
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === "" || /^\d+$/.test(value)) setIntervalInput(value);
                  }}
                />

                <div className="absolute inset-y-px right-px flex w-8 flex-col overflow-hidden rounded-r-[7px] border-l border-input-border bg-input">
                  <button
                    type="button"
                    aria-label="+1"
                    title="+1"
                    data-testid="automation-custom-interval-increment"
                    disabled={!canIncrementInterval}
                    onClick={() => stepInterval(1)}
                    className="flex flex-1 items-center justify-center border-b border-input-border text-foreground-subtle transition-colors hover:bg-input-focused hover:text-foreground focus-visible:z-10 focus-visible:bg-input-focused focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronUp className="size-3" strokeWidth={2} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="-1"
                    title="-1"
                    data-testid="automation-custom-interval-decrement"
                    disabled={!canDecrementInterval}
                    onClick={() => stepInterval(-1)}
                    className="flex flex-1 items-center justify-center text-foreground-subtle transition-colors hover:bg-input-focused hover:text-foreground focus-visible:z-10 focus-visible:bg-input-focused focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronDown className="size-3" strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <Select
                value={unit}
                onValueChange={(value) => {
                  const nextUnit = value as CustomRepeatUnit;
                  setUnit(nextUnit);
                  if (nextUnit === "yearly") setMonthDays([new Date().getDate()]);
                }}
              >
                <SelectTrigger
                  className="h-9 w-full rounded-[8px] px-3 text-ui-base leading-5 tracking-[-0.18px] hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80"
                  data-testid="automation-custom-unit-select"
                  indicator={<CustomRepeatSelectIndicator />}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className={CUSTOM_REPEAT_SELECT_CONTENT_CLASS}>
                  {Object.entries(unitLabels).map(([unit, label]) => (
                    <SelectItem
                      key={unit}
                      value={unit}
                      className={
                        unit === "minute" || unit === "hourly" ? CUSTOM_REPEAT_SELECT_ITEM_CLASS : undefined
                      }
                      data-testid={`automation-custom-unit-option-${unit}`}
                    >
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {unit === "weekly" && <RepeatDays days={weekdays} onChange={setWeekdays} />}
          {unit === "monthly" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-ui-base text-foreground">重复规则</span>
                <Select
                  value={monthlyMode}
                  onValueChange={(value) => setMonthlyMode(value as CronBuilderState["customMonthlyMode"])}
                >
                  <SelectTrigger
                    className="h-9 w-32 rounded-[8px] px-3 text-ui-base hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80"
                    indicator={<CustomRepeatSelectIndicator />}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className={CUSTOM_REPEAT_SELECT_CONTENT_CLASS}>
                    <SelectItem value="date" className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}>
                      按日期
                    </SelectItem>
                    <SelectItem value="weekday" className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}>
                      按星期
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {monthlyMode === "date" ? (
                <RepeatDays days={monthDays} onChange={setMonthDays} byDate />
              ) : (
                <RepeatDays days={weekdays} onChange={setWeekdays} single />
              )}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <span className="text-ui-base leading-5 tracking-[-0.18px] text-foreground">结束</span>
            <div className="flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => setEnds(false)}
                className="flex h-9 items-center gap-2 rounded-[8px] px-2 text-ui-base leading-5 tracking-[-0.18px] transition-colors hover:bg-surface-hover"
              >
                <span className="flex size-5 items-center justify-center">
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full border-[1.33px]",
                      !ends ? "border-[#4099FF] bg-[#4099FF]" : "border-border",
                    )}
                  >
                    {!ends ? <span className="size-1.5 rounded-full bg-white" /> : null}
                  </span>
                </span>
                永不结束
              </button>
              <button
                type="button"
                onClick={() => setEnds(true)}
                className="flex h-9 items-center gap-2 rounded-[8px] px-2 text-ui-base leading-5 tracking-[-0.18px] transition-colors hover:bg-surface-hover"
              >
                <span className="flex size-5 items-center justify-center">
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full border-[1.33px]",
                      ends ? "border-[#4099FF] bg-[#4099FF]" : "border-border",
                    )}
                  >
                    {ends ? <span className="size-1.5 rounded-full bg-white" /> : null}
                  </span>
                </span>
                指定日期
              </button>
            </div>

            <EndDatePicker value={endDate} disabled={!ends} onChange={setEndDate} />
          </div>
        </div>

        <DialogFooter className="gap-3 px-5 pb-5 pt-5">
          <DialogClose asChild>
            <Button
              type="button"
              variant="outline"
              className="h-9 rounded-[8px] px-4 text-ui-base font-medium leading-5 tracking-[-0.18px] hover:border-border-hover hover:bg-input/50"
            >
              取消
            </Button>
          </DialogClose>
          <Button
            type="button"
            className="h-9 rounded-[8px] px-4 text-ui-base font-medium leading-5 tracking-[-0.18px] hover:bg-primary/80"
            data-testid="automation-custom-confirm"
            disabled={!isIntervalValid}
            onClick={() => {
              onConfirm({
                interval,
                unit,
                weekdays: unit === "monthly" && monthlyMode === "weekday" ? weekdays.slice(0, 1) : weekdays,
                monthDays,
                monthlyMode,
                endAt: ends ? endDate : undefined,
              });
              onOpenChange(false);
            }}
          >
            确认
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface Plan {
  builder: CronBuilderState;
  endAt?: number;
  removed: boolean;
  replaced: boolean;
}
export function ScheduleField({
  plan,
  onChange,
  readOnly,
  invalid,
}: {
  plan: Plan;
  onChange: (value: Plan) => void;
  readOnly: boolean;
  invalid: boolean;
}) {
  const { builder, endAt, removed: scheduleRemoved } = plan;
  const [customRepeatOpen, setCustomRepeatOpen] = useState(false);
  const handleRemoveSchedule = () => onChange({ ...plan, removed: true, replaced: true, endAt: undefined });
  const setBuilder = (
    update: (prev: CronBuilderState) => CronBuilderState,
    nextEndAt: number | undefined | null = endAt,
  ) => {
    const next = update(builder);
    onChange({
      ...plan,
      builder: next,
      removed: false,
      endAt: next.frequency === "custom" ? (nextEndAt ?? undefined) : undefined,
    });
  };
  function selectFrequency(frequency: CronFrequency) {
    if (frequency === "custom") return setCustomRepeatOpen(true);
    setBuilder((prev) => ({
      ...prev,
      frequency,
      weekdays: frequency === "weekdays" ? [1, 2, 3, 4, 5] : prev.weekdays,
    }));
  }
  const custom = builder.frequency === "custom";
  const unit = custom ? builder.customUnit : builder.frequency;

  const removeButton = (
    <button
      type="button"
      data-testid="automation-schedule-delete"
      onClick={handleRemoveSchedule}
      className="absolute right-2 top-2 flex size-5 items-center justify-center text-foreground-subtle transition-colors hover:text-foreground"
      aria-label="删除"
    >
      <AutomationTrashIcon />
    </button>
  );
  return (
    <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
      <span className="inline-flex items-center gap-1.5 text-ui-base font-normal leading-5 text-foreground-subtle">
        调度
      </span>
      {readOnly ? (
        <div
          data-testid="automation-schedule-preview"
          className="relative flex h-9 items-center overflow-hidden rounded-xl border border-input-border bg-input px-2 pr-9 text-ui-base leading-5 text-foreground-subtle transition-colors hover:border-input-border-hover focus-within:border-input-border-focused focus-within:bg-input-focused"
        >
          <span className="min-w-0 truncate">自定义</span>
          {removeButton}
        </div>
      ) : scheduleRemoved ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="automation-schedule-add"
              aria-invalid={invalid}
              className={cn(
                "flex h-9 w-full items-center gap-1 rounded-xl border bg-input px-2 text-ui-base font-normal leading-5 text-foreground-subtle transition-colors hover:border-input-border-hover hover:text-foreground focus-visible:border-input-border-focused focus-visible:bg-input-focused data-[state=open]:border-input-border-focused data-[state=open]:bg-input-focused data-[state=open]:text-foreground",
                invalid ? "!border-destructive !ring-2 !ring-destructive/20" : "border-input-border",
              )}
            >
              <span className="flex size-5 shrink-0 items-center justify-center">
                <Plus size={16} strokeWidth={2} aria-hidden="true" />
              </span>
              添加计划
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={4} className="w-[148px] p-1.5">
            {FREQUENCIES.map((frequency) => (
              <DropdownMenuItem
                key={frequency}
                data-testid={`automation-frequency-option-${frequency}`}
                className="min-h-8 px-2 py-2 text-ui-base text-foreground-subtle data-[highlighted]:bg-menu-hover data-[highlighted]:text-foreground"
                onSelect={() => selectFrequency(frequency)}
              >
                {frequencyLabels[frequency]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <div className="relative flex h-9 flex-nowrap items-center gap-1 overflow-hidden rounded-xl border border-input-border bg-input py-1 pl-[7px] pr-9 text-ui-base leading-5 text-foreground transition-colors hover:border-input-border-hover focus-within:border-input-border-focused focus-within:bg-input-focused">
          <Select
            value={builder.frequency}
            onValueChange={(value) => selectFrequency(value as CronFrequency)}
          >
            <SelectTrigger
              variant="ghost"
              data-testid="automation-frequency-select"
              className="h-auto min-w-24 rounded-full border-0 bg-hover py-px pl-2 text-ui-base leading-5 text-foreground hover:bg-selected aria-expanded:bg-selected"
              indicator={<AutomationChevronDownIcon />}
            >
              <SelectValue>{frequencyLabels[builder.frequency]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {FREQUENCIES.map((freq) => (
                <SelectItem key={freq} value={freq} data-testid={`automation-frequency-option-${freq}`}>
                  {frequencyLabels[freq]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {builder.frequency === "monthly" ? (
            <Select
              value={String(builder.dayOfMonth)}
              onValueChange={(value) => {
                setBuilder((prev) => ({
                  ...prev,
                  dayOfMonth: Number(value),
                }));
              }}
            >
              <SelectTrigger
                variant="ghost"
                className="h-auto w-auto rounded-full border-0 bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground hover:bg-selected aria-expanded:bg-selected"
                indicator={<AutomationChevronDownIcon />}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-60">
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                  <SelectItem key={day} value={String(day)}>
                    {`${day} 号`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          {builder.frequency === "weekly" ? (
            <WeekdayPicker
              weekdays={builder.weekdays}
              onChange={(weekdays) => {
                setBuilder((prev) => ({ ...prev, weekdays }));
              }}
            />
          ) : null}

          {builder.frequency === "custom" ? (
            <button
              type="button"
              data-testid="automation-custom-repeat-edit"
              onClick={() => setCustomRepeatOpen(true)}
              className="inline-flex h-auto items-center gap-0.5 rounded-full bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground hover:bg-selected"
            >
              <span>
                每{builder.customInterval}
                {unitLabels[builder.customUnit]}
              </span>
              <AutomationChevronDownIcon />
            </button>
          ) : null}

          {unit === "hourly" ? (
            <div className="flex items-center gap-1 text-ui-base leading-5 text-foreground">
              <span>第</span>
              <Select
                value={String(builder.minute)}
                onValueChange={(value) => {
                  setBuilder((prev) => ({
                    ...prev,
                    minute: Number(value),
                  }));
                }}
              >
                <SelectTrigger
                  variant="ghost"
                  className={cn(
                    "h-auto rounded-full border-0 bg-hover py-px pl-2 text-ui-base leading-5 tabular-nums hover:bg-selected",
                    custom ? "w-16" : "w-14",
                  )}
                >
                  <SelectValue>{pad2(builder.minute)}</SelectValue>
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  {Array.from({ length: 60 }, (_, value) => (
                    <SelectItem key={value} value={String(value)}>
                      {pad2(value)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span>分钟</span>
            </div>
          ) : null}

          {unit === "yearly" ? (
            <MonthDayPicker
              month={builder.customMonth}
              day={builder.customMonthDays[0] ?? 1}
              onChange={(month, day) => {
                setBuilder((prev) => ({
                  ...prev,
                  customMonth: month,
                  customMonthDays: [day],
                }));
              }}
            />
          ) : null}

          {unit !== "hourly" && unit !== "minute" ? (
            <>
              <span className="text-foreground">于</span>
              <TimeOfDayPicker
                hour={builder.hour}
                minute={builder.minute}
                onChange={(hour, minute) => {
                  setBuilder((prev) => ({ ...prev, hour, minute }));
                }}
              />
              <span className="text-foreground-subtle">{formatGmtOffset()}</span>
            </>
          ) : null}

          <span
            data-testid="automation-schedule-preview"
            className="min-w-0 flex-1 truncate text-ui-base text-foreground-subtle sm:ml-1"
          >
            {describeCronBuilder(builder)}
          </span>
          {removeButton}
        </div>
      )}

      {customRepeatOpen && (
        <CustomRepeatDialog
          builder={builder}
          endAt={endAt}
          onOpenChange={setCustomRepeatOpen}
          onConfirm={({ interval, unit, weekdays, monthDays, monthlyMode, endAt: nextEndAt }) => {
            setBuilder(
              (prev) => ({
                ...prev,
                frequency: "custom",
                customInterval: interval,
                customUnit: unit,
                customWeekdays: weekdays,
                customMonthDays: monthDays,
                customMonthlyMode: monthlyMode,
              }),
              nextEndAt ?? null,
            );
          }}
        />
      )}
    </div>
  );
}
