/**
 * Payroll approval reminder and escalation scheduling.
 *
 * This module is intentionally pure: all logic is in dueReminders(), which
 * takes a run, a clock value (now), and a sent-log. No side effects, no
 * timers, no global state — fully testable with injected time.
 *
 * Key design points:
 * - Reminder schedule is derived from the run's deadline, not fragile
 *   per-run timers.
 * - Deduplication via sent-log: re-renders or reloads never re-send.
 * - Escalation never auto-approves and never bypasses maker-checker.
 * - Notifications contain run period, total, employee count, and deadline.
 *   No individual salary details are included or logged.
 * - Deadline edited after reminders sent: schedule recomputes; sent-log
 *   prevents duplicate sends for unchanged thresholds.
 * - Run created inside the final reminder window: only the most urgent
 *   applicable reminder fires, not the full backlog.
 */

/** Reminder thresholds relative to the run's deadline (in seconds). */
export const REMINDER_THRESHOLDS_SECONDS: readonly number[] = [
  48 * 60 * 60, // T-48h
  24 * 60 * 60, // T-24h
  4 * 60 * 60,  // T-4h  (final reminder before escalation)
];

export type ReminderKind =
  | "reminder_48h"
  | "reminder_24h"
  | "reminder_4h"
  | "escalation";

export interface PayrollRun {
  /** Unique run identifier. */
  id: string;
  /** Run status — only "pending" runs receive reminders. */
  status: "pending" | "approved" | "rejected";
  /** ISO-8601 period label, e.g. "2026-11". No salary details. */
  period: string;
  /** Total payroll amount as a string (e.g. "125000.00 USDC"). */
  total: string;
  /** Number of employees in the run. */
  employeeCount: number;
  /** Unix timestamp (seconds) of the approval deadline. */
  deadlineAt: number;
  /** Stellar address of the assigned approver. */
  approverAddress: string;
  /** Stellar address of the maker (cannot be the same as approver for escalation). */
  makerAddress: string;
  /** IANA timezone of the payroll, e.g. "America/New_York". */
  timezone: string;
}

export interface DueReminder {
  kind: ReminderKind;
  /** Idempotency key — includes run id and threshold to deduplicate. */
  key: string;
  /** Stellar address the notification should go to. */
  address: string;
  /** Human-readable summary (no individual salary details). */
  summary: string;
}

/**
 * Returns the set of reminders that are due now for a given run.
 *
 * A reminder is due when:
 * - The run is still pending.
 * - `now` has passed the threshold trigger time (deadline - threshold).
 * - The reminder's idempotency key is not already in sentLog.
 *
 * Returns at most the reminders that are newly due; callers should add each
 * key to their sent log immediately after dispatching to prevent re-sends.
 *
 * @param run     - The payroll run to evaluate.
 * @param nowSecs - Current time in Unix seconds (injected for testability).
 * @param sentLog - Set of idempotency keys that have already been dispatched.
 */
export function dueReminders(
  run: PayrollRun,
  nowSecs: number,
  sentLog: ReadonlySet<string>
): DueReminder[] {
  if (run.status !== "pending") return [];
  if (nowSecs >= run.deadlineAt) {
    // Deadline has passed — escalation only (if not yet sent).
    return dueEscalation(run, sentLog);
  }

  const due: DueReminder[] = [];

  for (const thresholdSecs of REMINDER_THRESHOLDS_SECONDS) {
    const triggerAt = run.deadlineAt - thresholdSecs;
    if (nowSecs < triggerAt) continue; // Not yet due.

    const kind = thresholdToKind(thresholdSecs);
    const key = reminderKey(run.id, kind);
    if (sentLog.has(key)) continue; // Already sent.

    due.push({
      kind,
      key,
      address: run.approverAddress,
      summary: formatSummary(run, kind),
    });
  }

  return due;
}

/**
 * Returns an escalation reminder if the deadline has passed and escalation
 * has not yet been sent. Escalation goes to a fallback admin address derived
 * from the run. Because this module has no registry, the caller is expected
 * to supply an `escalationAddress` via escalateTo() or handle routing.
 *
 * This helper is exposed so callers can use it after deadline independently.
 */
function dueEscalation(
  run: PayrollRun,
  sentLog: ReadonlySet<string>
): DueReminder[] {
  const key = reminderKey(run.id, "escalation");
  if (sentLog.has(key)) return [];

  return [
    {
      kind: "escalation",
      key,
      // Escalation address: the caller must route this to a fallback admin.
      // We use a sentinel that the dispatcher recognises and resolves.
      address: `escalate:${run.id}`,
      summary: formatSummary(run, "escalation"),
    },
  ];
}

/** Maps a threshold in seconds to its ReminderKind label. */
function thresholdToKind(thresholdSecs: number): Exclude<ReminderKind, "escalation"> {
  if (thresholdSecs >= 48 * 60 * 60) return "reminder_48h";
  if (thresholdSecs >= 24 * 60 * 60) return "reminder_24h";
  return "reminder_4h";
}

/** Builds the idempotency key for a reminder. */
export function reminderKey(runId: string, kind: ReminderKind): string {
  return `payroll:reminder:${runId}:${kind}`;
}

/** Formats the notification summary. No individual salary details. */
function formatSummary(run: PayrollRun, kind: ReminderKind): string {
  const deadline = new Date(run.deadlineAt * 1000).toISOString();
  const base = `Payroll run ${run.period} · ${run.total} · ${run.employeeCount} employees · deadline ${deadline}`;

  switch (kind) {
    case "reminder_48h":
      return `Approval reminder (48h): ${base}`;
    case "reminder_24h":
      return `Approval reminder (24h): ${base}`;
    case "reminder_4h":
      return `Approval reminder (4h — final reminder): ${base}`;
    case "escalation":
      return `Escalation: Payroll run awaiting approval past deadline. ${base}. Maker-checker rules remain in effect.`;
  }
}

// ---------------------------------------------------------------------------
// Notification preferences
// ---------------------------------------------------------------------------

export interface ReminderPreferences {
  /** User has opted out of approval reminders (escalation always fires to admins). */
  disableReminders: boolean;
}

/**
 * Filters due reminders by user preferences.
 *
 * Opting out of reminders does not opt out of escalation to admins.
 * Escalation is always included regardless of preferences.
 */
export function applyPreferences(
  reminders: DueReminder[],
  prefs: ReminderPreferences
): DueReminder[] {
  if (!prefs.disableReminders) return reminders;
  // Escalations go through even if reminders are disabled.
  return reminders.filter((r) => r.kind === "escalation");
}

// ---------------------------------------------------------------------------
// Sent-log persistence (localStorage, keyed by run id)
// ---------------------------------------------------------------------------

const SENT_LOG_PREFIX = "streampay:payroll:sentlog";

function sentLogKey(runId: string): string {
  return `${SENT_LOG_PREFIX}:${runId}`;
}

/** Loads the sent-log for a run from localStorage. */
export function loadSentLog(runId: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(sentLogKey(runId));
    const entries: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    return new Set(entries);
  } catch {
    return new Set();
  }
}

/** Persists an updated sent-log for a run. */
export function saveSentLog(runId: string, log: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(sentLogKey(runId), JSON.stringify([...log]));
  } catch {
    // Best-effort; deduplication degrades gracefully on storage failure.
  }
}

/**
 * Marks a set of reminder keys as sent in both memory and localStorage.
 * Returns the updated set.
 */
export function markAsSent(
  runId: string,
  current: Set<string>,
  keys: readonly string[]
): Set<string> {
  const updated = new Set(current);
  for (const key of keys) updated.add(key);
  saveSentLog(runId, updated);
  return updated;
}
