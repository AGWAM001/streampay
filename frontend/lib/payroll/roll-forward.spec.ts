import { describe, expect, it } from "vitest";
import {
  addCalendarDays,
  addCalendarMonths,
  daysInMonth,
  isLeapYear,
  periodDurationSeconds,
  rollForwardPeriod,
  type PayrollPeriod,
} from "./roll-forward";

describe("payroll/roll-forward", () => {
  it("identifies leap years and days in month accurately", () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2026)).toBe(false);
    expect(isLeapYear(2000)).toBe(true);
    expect(isLeapYear(1900)).toBe(false);
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
    expect(daysInMonth(2026, 1)).toBe(31);
  });

  it("rolls weekly cadence forward by 7 calendar days", () => {
    const res = rollForwardPeriod(
      { startDate: "2026-01-05", endDate: "2026-01-12", timeZone: "UTC" },
      "weekly",
    );
    expect(res.period).toEqual({
      startDate: "2026-01-12",
      endDate: "2026-01-19",
      timeZone: "UTC",
    });
    expect(res.durationSeconds).toBe(7n * 86_400n);
    expect(res.clampedMonthEnd).toBe(false);
    expect(res.dstAdjusted).toBe(false);
  });

  it("clamps monthly roll-forward at month-end in non-leap and leap February", () => {
    // Non-leap year: Jan 31 -> Feb 28
    const nonLeap = rollForwardPeriod(
      { startDate: "2026-01-31", endDate: "2026-02-28", timeZone: "UTC" },
      "monthly",
    );
    expect(nonLeap.period.startDate).toBe("2026-02-28");
    expect(nonLeap.period.endDate).toBe("2026-03-28");
    expect(nonLeap.clampedMonthEnd).toBe(true);

    // End-date clamping: Jan 1..Jan 31 -> Feb 1..Feb 28 (2026)
    const nonLeapEnd = rollForwardPeriod(
      { startDate: "2026-01-01", endDate: "2026-01-31", timeZone: "UTC" },
      "monthly",
    );
    expect(nonLeapEnd.period.startDate).toBe("2026-02-01");
    expect(nonLeapEnd.period.endDate).toBe("2026-02-28");
    expect(nonLeapEnd.clampedMonthEnd).toBe(true);
    expect(nonLeapEnd.notes.some((n) => n.includes("clamped"))).toBe(true);

    // Leap year: Jan 1..Jan 31 -> Feb 1..Feb 29 (2024)
    const leapEnd = rollForwardPeriod(
      { startDate: "2024-01-01", endDate: "2024-01-31", timeZone: "UTC" },
      "monthly",
    );
    expect(leapEnd.period.startDate).toBe("2024-02-01");
    expect(leapEnd.period.endDate).toBe("2024-02-29");
    expect(leapEnd.clampedMonthEnd).toBe(true);

    // 31-day to 30-day month: Mar 31 -> Apr 30
    expect(addCalendarMonths("2026-03-31", 1)).toEqual({
      date: "2026-04-30",
      clamped: true,
    });
  });

  it("rolls across DST spring-forward and fall-back by calendar dates, not fixed seconds", () => {
    // America/New_York springs forward on 2026-03-08 (23-hour day).
    const spring = rollForwardPeriod(
      {
        startDate: "2026-03-01",
        endDate: "2026-03-08",
        timeZone: "America/New_York",
      },
      "weekly",
    );
    expect(spring.period).toEqual({
      startDate: "2026-03-08",
      endDate: "2026-03-15",
      timeZone: "America/New_York",
    });
    expect(spring.dstAdjusted).toBe(true);
    // 7 days minus 1 hour = 601_200s
    expect(spring.durationSeconds).toBe(7n * 86_400n - 3600n);
    expect(spring.notes.some((n) => n.includes("DST"))).toBe(true);

    // America/New_York falls back on 2026-11-01 (25-hour day).
    const fall = rollForwardPeriod(
      {
        startDate: "2026-10-25",
        endDate: "2026-11-01",
        timeZone: "America/New_York",
      },
      "weekly",
    );
    expect(fall.period).toEqual({
      startDate: "2026-11-01",
      endDate: "2026-11-08",
      timeZone: "America/New_York",
    });
    expect(fall.dstAdjusted).toBe(true);
    // 7 days plus 1 hour = 608_400s
    expect(fall.durationSeconds).toBe(7n * 86_400n + 3600n);
  });

  it("handles biweekly cadence across year-end and 27-period years without drift", () => {
    // Starting 2026-01-01 (Thursday): 27 biweekly starts land on 2026-12-31
    // (26 * 14 = 364 days), and the 27th period crosses cleanly into 2027-01-14.
    let period: PayrollPeriod = {
      startDate: "2026-01-01",
      endDate: "2026-01-15",
      timeZone: "UTC",
    };
    for (let i = 0; i < 26; i += 1) {
      period = rollForwardPeriod(period, "biweekly").period;
    }
    expect(period.startDate).toBe("2026-12-31");
    expect(period.endDate).toBe("2027-01-14");

    const next = rollForwardPeriod(period, "biweekly");
    expect(next.period.startDate).toBe("2027-01-14");
    expect(next.period.endDate).toBe("2027-01-28");
    expect(next.durationSeconds).toBe(14n * 86_400n);
  });

  it("rejects invalid dates and inverted periods", () => {
    expect(() => addCalendarDays("2026-02-29", 1)).toThrow(RangeError);
    expect(() =>
      periodDurationSeconds({ startDate: "2026-03-10", endDate: "2026-03-10" }),
    ).toThrow(RangeError);
    expect(() =>
      periodDurationSeconds({ startDate: "2026-03-10", endDate: "2026-03-09" }),
    ).toThrow(RangeError);
  });
});
