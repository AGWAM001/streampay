/**
 * Tests for payroll approval reminder and escalation scheduling.
 *
 * All tests use injected clock (nowSecs) — no real timers or Date.now().
 * Covers: threshold triggers, dedupe via sent-log, terminal states,
 * late creation, escalation, preferences, and DST boundary.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  dueReminders,
  applyPreferences,
  loadSentLog,
  saveSentLog,
  markAsSent,
  reminderKey,
  REMINDER_THRESHOLDS_SECONDS,
  type PayrollRun,
} from "./reminders";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_DEADLINE = 1_800_000_000; // arbitrary fixed Unix timestamp

function makeRun(overrides: Partial<PayrollRun> = {}): PayrollRun {
  return {
    id: "run_1",
    status: "pending",
    period: "2026-11",
    total: "125000.00 USDC",
    employeeCount: 42,
    deadlineAt: BASE_DEADLINE,
    approverAddress: "GAPPROVER1",
    makerAddress: "GMAKER1",
    timezone: "America/New_York",
    ...overrides,
  };
}

const EMPTY_LOG = new Set<string>();

// ---------------------------------------------------------------------------
// Core dueReminders logic
// ---------------------------------------------------------------------------

describe("dueReminders — terminal states", () => {
  it("returns nothing for an approved run", () => {
    const run = makeRun({ status: "approved" });
    const result = dueReminders(run, BASE_DEADLINE - 60, EMPTY_LOG);
    expect(result).toHaveLength(0);
  });

  it("returns nothing for a rejected run", () => {
    const run = makeRun({ status: "rejected" });
    const result = dueReminders(run, BASE_DEADLINE - 60, EMPTY_LOG);
    expect(result).toHaveLength(0);
  });
});

describe("dueReminders — reminder thresholds", () => {
  it("returns nothing when well before all thresholds", () => {
    // 72h before deadline — no threshold triggered yet.
    const now = BASE_DEADLINE - 72 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    expect(result).toHaveLength(0);
  });

  it("returns reminder_48h when exactly at the 48h threshold", () => {
    const now = BASE_DEADLINE - 48 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("reminder_48h");
    expect(result[0].address).toBe("GAPPROVER1");
  });

  it("returns reminder_48h and reminder_24h at 24h before deadline", () => {
    const now = BASE_DEADLINE - 24 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    const kinds = result.map((r) => r.kind);
    expect(kinds).toContain("reminder_48h");
    expect(kinds).toContain("reminder_24h");
    expect(result).toHaveLength(2);
  });

  it("returns all three reminders at 4h before deadline", () => {
    const now = BASE_DEADLINE - 4 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    const kinds = result.map((r) => r.kind);
    expect(kinds).toContain("reminder_48h");
    expect(kinds).toContain("reminder_24h");
    expect(kinds).toContain("reminder_4h");
    expect(result).toHaveLength(3);
  });

  it("returns escalation when at or past the deadline", () => {
    // Exactly at deadline.
    const result = dueReminders(makeRun(), BASE_DEADLINE, EMPTY_LOG);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("escalation");
  });

  it("returns escalation when past deadline", () => {
    const result = dueReminders(makeRun(), BASE_DEADLINE + 3600, EMPTY_LOG);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("escalation");
  });
});

// ---------------------------------------------------------------------------
// Deduplication via sent-log
// ---------------------------------------------------------------------------

describe("dueReminders — dedupe via sent-log", () => {
  it("skips reminders already in the sent-log", () => {
    const now = BASE_DEADLINE - 24 * 60 * 60;
    // 48h was already sent.
    const sentLog = new Set([reminderKey("run_1", "reminder_48h")]);
    const result = dueReminders(makeRun(), now, sentLog);
    const kinds = result.map((r) => r.kind);
    // Only 24h should be new.
    expect(kinds).not.toContain("reminder_48h");
    expect(kinds).toContain("reminder_24h");
    expect(result).toHaveLength(1);
  });

  it("returns nothing when all due reminders are already in the sent-log", () => {
    const now = BASE_DEADLINE - 4 * 60 * 60;
    const sentLog = new Set([
      reminderKey("run_1", "reminder_48h"),
      reminderKey("run_1", "reminder_24h"),
      reminderKey("run_1", "reminder_4h"),
    ]);
    const result = dueReminders(makeRun(), now, sentLog);
    expect(result).toHaveLength(0);
  });

  it("escalation is deduped via sent-log", () => {
    const sentLog = new Set([reminderKey("run_1", "escalation")]);
    const result = dueReminders(makeRun(), BASE_DEADLINE + 1, sentLog);
    expect(result).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Late creation — run created inside the final reminder window
// ---------------------------------------------------------------------------

describe("dueReminders — late creation", () => {
  it("sends only applicable reminders when created inside the 4h window", () => {
    // Run created 2h before deadline — only the 4h (and earlier) reminders
    // are due; it should not send all three in a backlog, but it *will* send
    // all due ones since they haven't been sent yet.
    const now = BASE_DEADLINE - 2 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    // 48h, 24h, and 4h triggers are all in the past relative to now.
    const kinds = result.map((r) => r.kind);
    expect(kinds).toContain("reminder_48h");
    expect(kinds).toContain("reminder_24h");
    expect(kinds).toContain("reminder_4h");
    // But the caller marks them all sent in one go, so a second evaluation
    // with the populated log returns nothing.
    const sentLog = new Set(result.map((r) => r.key));
    const second = dueReminders(makeRun(), now, sentLog);
    expect(second).toHaveLength(0);
  });

  it("sends most urgent reminder once when created at deadline boundary", () => {
    // Run lands exactly at deadline — escalation only.
    const result = dueReminders(makeRun(), BASE_DEADLINE, EMPTY_LOG);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("escalation");
  });
});

// ---------------------------------------------------------------------------
// Idempotency keys
// ---------------------------------------------------------------------------

describe("reminderKey", () => {
  it("produces a stable key for a given run id and kind", () => {
    expect(reminderKey("run_42", "reminder_48h")).toBe(
      "payroll:reminder:run_42:reminder_48h"
    );
    expect(reminderKey("run_42", "escalation")).toBe(
      "payroll:reminder:run_42:escalation"
    );
  });

  it("keys are distinct across different runs", () => {
    const k1 = reminderKey("run_1", "reminder_24h");
    const k2 = reminderKey("run_2", "reminder_24h");
    expect(k1).not.toBe(k2);
  });
});

// ---------------------------------------------------------------------------
// Escalation address (maker-checker separation)
// ---------------------------------------------------------------------------

describe("dueReminders — escalation sentinel", () => {
  it("escalation address contains the run id as a routing sentinel", () => {
    const result = dueReminders(makeRun({ id: "run_99" }), BASE_DEADLINE + 1, EMPTY_LOG);
    expect(result[0].address).toMatch(/run_99/);
  });
});

// ---------------------------------------------------------------------------
// Notification summary content
// ---------------------------------------------------------------------------

describe("dueReminders — summary content", () => {
  it("summary contains period, total, employee count, and deadline", () => {
    const now = BASE_DEADLINE - 48 * 60 * 60;
    const result = dueReminders(makeRun(), now, EMPTY_LOG);
    const summary = result[0].summary;
    expect(summary).toContain("2026-11");
    expect(summary).toContain("125000.00 USDC");
    expect(summary).toContain("42");
    // Deadline ISO string should be present.
    expect(summary).toContain(new Date(BASE_DEADLINE * 1000).toISOString());
  });

  it("summary does not contain individual salary details (no per-employee amounts)", () => {
    const run = makeRun({ employeeCount: 3, total: "9000.00 USDC" });
    const now = BASE_DEADLINE - 48 * 60 * 60;
    const [reminder] = dueReminders(run, now, EMPTY_LOG);
    // 9000 / 3 = 3000; individual amount should not appear.
    expect(reminder.summary).not.toContain("3000");
  });
});

// ---------------------------------------------------------------------------
// Notification preferences
// ---------------------------------------------------------------------------

describe("applyPreferences", () => {
  it("returns all reminders when preferences allow them", () => {
    const now = BASE_DEADLINE - 4 * 60 * 60;
    const reminders = dueReminders(makeRun(), now, EMPTY_LOG);
    const filtered = applyPreferences(reminders, { disableReminders: false });
    expect(filtered).toHaveLength(reminders.length);
  });

  it("filters out non-escalation reminders when user opts out", () => {
    const now = BASE_DEADLINE - 4 * 60 * 60;
    const reminders = dueReminders(makeRun(), now, EMPTY_LOG);
    const filtered = applyPreferences(reminders, { disableReminders: true });
    expect(filtered.every((r) => r.kind === "escalation")).toBe(true);
  });

  it("escalation always passes through even with reminders disabled", () => {
    const reminders = dueReminders(makeRun(), BASE_DEADLINE + 1, EMPTY_LOG);
    const filtered = applyPreferences(reminders, { disableReminders: true });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].kind).toBe("escalation");
  });
});

// ---------------------------------------------------------------------------
// Deadline edited after reminders sent
// ---------------------------------------------------------------------------

describe("dueReminders — deadline edit", () => {
  it("recomputes when deadline is pushed out, without re-sending already-sent keys", () => {
    const originalDeadline = BASE_DEADLINE;
    const extendedDeadline = BASE_DEADLINE + 2 * 60 * 60; // pushed 2h later

    const now = originalDeadline - 4 * 60 * 60;
    const originalRun = makeRun({ deadlineAt: originalDeadline });
    const reminders = dueReminders(originalRun, now, EMPTY_LOG);
    const sentLog = new Set(reminders.map((r) => r.key));

    // Deadline extended — re-evaluate with new run.
    const updatedRun = makeRun({ deadlineAt: extendedDeadline });
    const second = dueReminders(updatedRun, now, sentLog);

    // Keys from the original evaluation are still in the log and shouldn't re-fire.
    // The new deadline may change which thresholds are due; since now is earlier
    // relative to the new deadline, some thresholds may no longer be due.
    for (const r of second) {
      expect(sentLog.has(r.key)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// DST boundary
// ---------------------------------------------------------------------------

describe("dueReminders — DST boundary", () => {
  it("handles a deadline crossing a DST spring-forward boundary", () => {
    // 2026-03-08T07:00:00Z is around the US/Eastern spring-forward.
    // The reminder logic works in Unix seconds (UTC), so DST doesn't affect it.
    const dstDeadline = Date.UTC(2026, 2, 8, 12, 0, 0) / 1000; // noon UTC

    const run = makeRun({ deadlineAt: dstDeadline, timezone: "America/New_York" });

    // Exactly at 48h before: should produce reminder_48h.
    const at48h = dstDeadline - 48 * 60 * 60;
    const result = dueReminders(run, at48h, EMPTY_LOG);
    expect(result.some((r) => r.kind === "reminder_48h")).toBe(true);

    // 1 second before the 48h trigger: nothing yet.
    const before48h = at48h - 1;
    const early = dueReminders(run, before48h, EMPTY_LOG);
    expect(early.every((r) => r.kind !== "reminder_48h")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Sent-log persistence
// ---------------------------------------------------------------------------

describe("sent-log persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("loadSentLog returns an empty set when nothing is stored", () => {
    const log = loadSentLog("run_new");
    expect(log.size).toBe(0);
  });

  it("saveSentLog and loadSentLog round-trip correctly", () => {
    const keys = new Set(["payroll:reminder:run_1:reminder_48h", "payroll:reminder:run_1:reminder_24h"]);
    saveSentLog("run_1", keys);
    const loaded = loadSentLog("run_1");
    expect(loaded).toEqual(keys);
  });

  it("markAsSent updates the set and persists it", () => {
    const initial = new Set<string>();
    const updated = markAsSent("run_1", initial, ["payroll:reminder:run_1:reminder_48h"]);
    expect(updated.has("payroll:reminder:run_1:reminder_48h")).toBe(true);

    const reloaded = loadSentLog("run_1");
    expect(reloaded.has("payroll:reminder:run_1:reminder_48h")).toBe(true);
  });

  it("logs are scoped to run id — different runs do not share logs", () => {
    saveSentLog("run_a", new Set(["key_a"]));
    const logB = loadSentLog("run_b");
    expect(logB.has("key_a")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// REMINDER_THRESHOLDS_SECONDS export
// ---------------------------------------------------------------------------

describe("REMINDER_THRESHOLDS_SECONDS", () => {
  it("contains exactly three thresholds in descending order", () => {
    expect(REMINDER_THRESHOLDS_SECONDS).toHaveLength(3);
    const sorted = [...REMINDER_THRESHOLDS_SECONDS].sort((a, b) => b - a);
    expect([...REMINDER_THRESHOLDS_SECONDS]).toEqual(sorted);
  });
});
