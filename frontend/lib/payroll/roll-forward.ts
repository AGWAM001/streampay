/**
 * Pure calendar-date cadence roll-forward for recurring payroll runs.
 *
 * Timezone & DST handling
 * -----------------------
 * Payroll periods are represented as timezone-independent calendar dates
 * (`YYYY-MM-DD`) plus an optional IANA timezone (`timeZone`, defaulting to
 * `"UTC"`).
 *
 * 1. Date roll-forward ALWAYS operates on calendar dates (year, month, day),
 *    never by adding fixed seconds (e.g. `7 * 86400`) to a Unix timestamp.
 *    Consequently, periods spanning a spring-forward (23 h) or fall-back
 *    (25 h) DST transition roll cleanly to the expected wall-clock calendar
 *    dates without shifting by an hour or drifting across days.
 * 2. Monthly roll-forward clamps month-end dates to the target month's last
 *    day: e.g. `2026-01-31` + 1 month -> `2026-02-28`, and in a leap year
 *    `2024-01-31` + 1 month -> `2024-02-29`.
 * 3. Biweekly roll-forward advances by exactly 14 calendar days, so 27-period
 *    years (e.g. 2026/2027) roll across year boundaries without drift.
 * 4. When converting a calendar period `[startDate, endDate)` to stream
 *    `durationSeconds`, `periodDurationSeconds` resolves local midnight
 *    (`00:00:00`) in `timeZone` via `Intl.DateTimeFormat`, so the resulting
 *    duration reflects the actual elapsed seconds in that timezone and flags
 *    `dstAdjusted: true` whenever the UTC offset changes between start and end.
 */

export type PayrollCadence = "weekly" | "biweekly" | "monthly";

export interface PayrollPeriod {
  /** Inclusive period start date in YYYY-MM-DD. */
  startDate: string;
  /** Exclusive period end date in YYYY-MM-DD (must be after startDate). */
  endDate: string;
  /** Optional IANA timezone (e.g. "UTC", "America/New_York"). Defaults to "UTC". */
  timeZone?: string;
}

export interface CalendarDate {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

export interface RollForwardResult {
  period: PayrollPeriod;
  /** Elapsed seconds between startDate 00:00 and endDate 00:00 in period.timeZone. */
  durationSeconds: bigint;
  /** True if monthly roll-forward clamped startDate or endDate to a shorter month. */
  clampedMonthEnd: boolean;
  /** True if the UTC offset of period.timeZone changed across the rolled period. */
  dstAdjusted: boolean;
  /** Human-readable notes (clamping, DST transition). */
  notes: string[];
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SECONDS_PER_DAY = 86_400n;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`month must be an integer 1..12, got ${month}`);
  }
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function parseCalendarDate(dateStr: string): CalendarDate {
  const match = DATE_RE.exec(dateStr);
  if (!match) {
    throw new RangeError(`Invalid calendar date "${dateStr}": expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`Invalid calendar date "${dateStr}": not a real calendar date.`);
  }
  return { year, month, day };
}

export function formatCalendarDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Adds `days` calendar days using UTC calendar arithmetic so local or target
 * DST transitions never shift the resulting date.
 */
export function addCalendarDays(dateStr: string, days: number): string {
  if (!Number.isInteger(days)) {
    throw new RangeError(`days must be an integer, got ${days}`);
  }
  const { year, month, day } = parseCalendarDate(dateStr);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return formatCalendarDate(
    utc.getUTCFullYear(),
    utc.getUTCMonth() + 1,
    utc.getUTCDate(),
  );
}

/**
 * Adds `months` calendar months, clamping the day to the target month's last
 * day (e.g. Jan 31 + 1 month -> Feb 28/29).
 */
export function addCalendarMonths(
  dateStr: string,
  months: number,
  anchorDay?: number,
): { date: string; clamped: boolean } {
  if (!Number.isInteger(months)) {
    throw new RangeError(`months must be an integer, got ${months}`);
  }
  const { year, month, day } = parseCalendarDate(dateStr);
  const desiredDay = anchorDay ?? day;
  const totalMonths = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const maxDay = daysInMonth(targetYear, targetMonth);
  const targetDay = Math.min(desiredDay, maxDay);
  return {
    date: formatCalendarDate(targetYear, targetMonth, targetDay),
    clamped: targetDay !== desiredDay,
  };
}

/**
 * Returns the timezone offset in seconds (local - UTC) at `epochMs` for
 * `timeZone`. E.g. America/New_York in EST is -18000, in EDT is -14400.
 */
function timeZoneOffsetSeconds(epochMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  const localAsUtcMs = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return Math.round((localAsUtcMs - epochMs) / 1000);
}

/**
 * Computes the Unix epoch second of `00:00:00` local time on `dateStr` in
 * `timeZone`. Uses a two-pass offset refinement so transitions right at
 * midnight resolve accurately.
 */
export function zonedMidnightEpochSeconds(
  dateStr: string,
  timeZone: string = "UTC",
): number {
  const { year, month, day } = parseCalendarDate(dateStr);
  const utcMidnightMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  if (timeZone === "UTC" || timeZone === "Etc/UTC") {
    return Math.floor(utcMidnightMs / 1000);
  }
  // Pass 1: estimate offset at UTC midnight.
  const offset1 = timeZoneOffsetSeconds(utcMidnightMs, timeZone);
  const guessMs = utcMidnightMs - offset1 * 1000;
  // Pass 2: refine offset at the guessed local midnight.
  const offset2 = timeZoneOffsetSeconds(guessMs, timeZone);
  return Math.floor((utcMidnightMs - offset2 * 1000) / 1000);
}

/**
 * Computes the elapsed stream duration in seconds for `[startDate, endDate)`
 * in `period.timeZone` (default `"UTC"`), reporting whether a DST offset
 * change occurred across the period.
 */
export function periodDurationSeconds(period: PayrollPeriod): {
  durationSeconds: bigint;
  dstAdjusted: boolean;
} {
  const start = parseCalendarDate(period.startDate);
  const end = parseCalendarDate(period.endDate);
  const utcStartDays = Math.floor(Date.UTC(start.year, start.month - 1, start.day) / 86_400_000);
  const utcEndDays = Math.floor(Date.UTC(end.year, end.month - 1, end.day) / 86_400_000);
  if (utcEndDays <= utcStartDays) {
    throw new RangeError(
      `Invalid payroll period: endDate (${period.endDate}) must be after startDate (${period.startDate}).`,
    );
  }
  const tz = period.timeZone ?? "UTC";
  const calendarSeconds = BigInt(utcEndDays - utcStartDays) * SECONDS_PER_DAY;
  if (tz === "UTC" || tz === "Etc/UTC") {
    return { durationSeconds: calendarSeconds, dstAdjusted: false };
  }
  const startEpoch = zonedMidnightEpochSeconds(period.startDate, tz);
  const endEpoch = zonedMidnightEpochSeconds(period.endDate, tz);
  const durationSeconds = BigInt(endEpoch - startEpoch);
  return {
    durationSeconds,
    dstAdjusted: durationSeconds !== calendarSeconds,
  };
}

/**
 * Rolls a payroll period forward by `steps` periods (default 1) according to
 * `cadence`. Pure calendar math: never drifts across DST transitions or
 * 27-period biweekly years, and clamps month-end dates for monthly cadence.
 */
export function rollForwardPeriod(
  period: PayrollPeriod,
  cadence: PayrollCadence,
  steps: number = 1,
): RollForwardResult {
  if (!Number.isInteger(steps) || steps < 1) {
    throw new RangeError(`steps must be a positive integer, got ${steps}`);
  }
  // Validate source period ordering first.
  periodDurationSeconds(period);

  const tz = period.timeZone;
  let nextStart: string;
  let nextEnd: string;
  let clampedMonthEnd = false;
  const notes: string[] = [];

  if (cadence === "weekly") {
    nextStart = addCalendarDays(period.startDate, 7 * steps);
    nextEnd = addCalendarDays(period.endDate, 7 * steps);
  } else if (cadence === "biweekly") {
    nextStart = addCalendarDays(period.startDate, 14 * steps);
    nextEnd = addCalendarDays(period.endDate, 14 * steps);
  } else {
    const startRes = addCalendarMonths(period.startDate, steps);
    const endRes = addCalendarMonths(period.endDate, steps);
    nextStart = startRes.date;
    nextEnd = endRes.date;
    clampedMonthEnd = startRes.clamped || endRes.clamped;
    if (clampedMonthEnd) {
      notes.push(
        `Month-end date clamped for monthly cadence (${nextStart} to ${nextEnd}).`,
      );
    }
  }

  const nextPeriod: PayrollPeriod = {
    startDate: nextStart,
    endDate: nextEnd,
    ...(tz !== undefined ? { timeZone: tz } : {}),
  };

  const { durationSeconds, dstAdjusted } = periodDurationSeconds(nextPeriod);
  if (dstAdjusted) {
    notes.push(
      `Period spans a DST transition in ${tz}; dates rolled by calendar and duration reflects ${durationSeconds.toString()}s elapsed.`,
    );
  }

  return {
    period: nextPeriod,
    durationSeconds,
    clampedMonthEnd,
    dstAdjusted,
    notes,
  };
}

/**
 * Infers a default cadence from a stream duration in seconds when a legacy
 * run has no explicit cadence stored.
 */
export function inferCadenceFromDuration(durationSeconds: bigint): PayrollCadence {
  const days = Number(durationSeconds / SECONDS_PER_DAY);
  if (days <= 10) return "weekly";
  if (days <= 20) return "biweekly";
  return "monthly";
}

/**
 * Derives a fallback calendar period from a legacy run's `createdAt` and
 * `durationSeconds` when the source run has no explicit `period`.
 */
export function fallbackPeriodFromRun(
  createdAt: number,
  durationSeconds: bigint,
  timeZone: string = "UTC",
): PayrollPeriod {
  const startUtc = new Date(createdAt * 1000);
  const startDate = formatCalendarDate(
    startUtc.getUTCFullYear(),
    startUtc.getUTCMonth() + 1,
    startUtc.getUTCDate(),
  );
  const days = Math.max(1, Math.round(Number(durationSeconds) / 86_400));
  const endDate = addCalendarDays(startDate, days);
  return { startDate, endDate, timeZone };
}
