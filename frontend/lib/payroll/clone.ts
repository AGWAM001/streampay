/**
 * Payroll run cloning with cadence roll-forward, state reset, flagged-entry
 * detection, and source-run lineage tracking.
 *
 * Guarantees:
 * - Pure transform: the source run is never mutated.
 * - Cloning a draft, pending, approved, rejected, or executed run all work.
 * - The clone always starts as a fresh draft (`revision: 1`, fresh
 *   `instanceId`, cleared `approvals`, no `executedAt`, no `previousRun`,
 *   and no carried-over `streamId` references).
 * - Roster entries whose employee or stream has since been removed or
 *   terminated are carried forward AND explicitly flagged for operator review
 *   (never silently dropped or silently kept clean).
 * - When the source run was edited mid-run (`revision > 1` or `previousRun`
 *   present), the clone uses the final source values and records a clear
 *   notice stating so.
 * - Cloning the same run twice produces two independent drafts with distinct
 *   ids/instanceIds, both carrying lineage back to the source run.
 * - No on-chain action or transaction is ever submitted by cloning.
 */

import {
  appendAuditEntry,
  hashPayrollRun,
  type PayrollLineItem,
  type PayrollRun,
} from "../payroll-approvals";
import type { StoredPayrollRun } from "../payroll-approval-store";
import type { RosterEmployee } from "../payroll-roster";
import {
  fallbackPeriodFromRun,
  inferCadenceFromDuration,
  periodDurationSeconds,
  rollForwardPeriod,
  type PayrollCadence,
  type PayrollPeriod,
  type RollForwardResult,
} from "./roll-forward";

export interface PayrollRunLineage {
  sourceRunId: string;
  sourceRunHash: string;
  sourceRevision: number;
  sourcePeriod?: PayrollPeriod;
  /** Unix seconds when the clone was created. */
  clonedAt: number;
  /**
   * True when the source run was edited mid-run (`revision > 1` or had a
   * `previousRun`), indicating that the clone carried the final source values.
   */
  usedFinalSourceValues: boolean;
}

export type FlaggedEntryReason =
  | "employee_removed"
  | "employee_terminated"
  | "stream_removed"
  | "stream_terminated";

export interface FlaggedCloneEntry {
  /** 0-based index into the cloned run's `lineItems`. */
  index: number;
  recipient: string;
  label?: string;
  reason: FlaggedEntryReason;
  message: string;
}

export interface ClonePayrollRunOptions {
  /** Source run view (draft, pending, approved, rejected, or executed). */
  source: StoredPayrollRun;
  /** Cadence for rolling the period forward. Defaults to source.run.cadence or inferred from duration. */
  cadence?: PayrollCadence;
  /** Source period override if source.run.period is absent. */
  sourcePeriod?: PayrollPeriod;
  /** Operator-adjusted period dates for the cloned draft (replaces auto-rolled dates). */
  periodOverride?: PayrollPeriod;
  /** Current Unix timestamp in seconds. */
  now: number;
  /** Optional explicit instanceId (primarily for deterministic tests). */
  instanceId?: string;
  /** Optional maker override; defaults to source.run.maker. */
  maker?: string;
  /** Current local roster used to flag removed or terminated employees. */
  roster?: RosterEmployee[];
  /** Optional set/list of recipients whose stream has been terminated/cancelled. */
  terminatedStreamRecipients?: Iterable<string>;
  /** Optional set/list of currently active stream recipients; recipients absent from this set are flagged as stream_removed. */
  activeStreamRecipients?: Iterable<string>;
}

export interface ClonedPayrollDraft {
  run: PayrollRun;
  stored: StoredPayrollRun;
  rollForward: RollForwardResult;
  flaggedEntries: FlaggedCloneEntry[];
  usedFinalSourceValues: boolean;
  notices: string[];
}

let cloneCounter = 0;

function mintCloneInstanceId(now: number): string {
  cloneCounter += 1;
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `clone-${cryptoObj.randomUUID()}`;
  }
  return `clone-${now}-${cloneCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Inspects source line items against the current roster and/or stream status
 * to flag removed or terminated entries without silently dropping them.
 */
export function detectFlaggedEntries(
  lineItems: PayrollLineItem[],
  opts: {
    roster?: RosterEmployee[];
    terminatedStreamRecipients?: Iterable<string>;
    activeStreamRecipients?: Iterable<string>;
  },
): FlaggedCloneEntry[] {
  const flagged: FlaggedCloneEntry[] = [];
  const roster = opts.roster;
  const terminatedStreams = opts.terminatedStreamRecipients
    ? new Set(opts.terminatedStreamRecipients)
    : null;
  const activeStreams = opts.activeStreamRecipients
    ? new Set(opts.activeStreamRecipients)
    : null;

  lineItems.forEach((item, index) => {
    const labelSuffix = item.label ? ` (${item.label})` : "";

    if (roster !== undefined) {
      const matches = roster.filter(
        (emp) =>
          emp.payoutAddress === item.recipient ||
          (item.label !== undefined &&
            (emp.id === item.label || emp.displayName === item.label)),
      );
      if (matches.length === 0) {
        flagged.push({
          index,
          recipient: item.recipient,
          ...(item.label !== undefined ? { label: item.label } : {}),
          reason: "employee_removed",
          message:
            roster.length === 0
              ? `Current roster is empty; recipient ${item.recipient}${labelSuffix} cannot be verified — review before approval.`
              : `Recipient ${item.recipient}${labelSuffix} is no longer on the current roster — review before approval.`,
        });
        return;
      }
      if (matches.every((emp) => emp.status === "ended")) {
        flagged.push({
          index,
          recipient: item.recipient,
          ...(item.label !== undefined ? { label: item.label } : {}),
          reason: "employee_terminated",
          message: `Employee ${item.recipient}${labelSuffix} is marked ended/terminated on the roster — review before approval.`,
        });
        return;
      }
    }

    if (terminatedStreams && terminatedStreams.has(item.recipient)) {
      flagged.push({
        index,
        recipient: item.recipient,
        ...(item.label !== undefined ? { label: item.label } : {}),
        reason: "stream_terminated",
        message: `Prior stream for ${item.recipient}${labelSuffix} was terminated — review before approval.`,
      });
      return;
    }

    if (activeStreams && !activeStreams.has(item.recipient)) {
      flagged.push({
        index,
        recipient: item.recipient,
        ...(item.label !== undefined ? { label: item.label } : {}),
        reason: "stream_removed",
        message: `No active stream found for ${item.recipient}${labelSuffix} — review before approval.`,
      });
    }
  });

  return flagged;
}

/**
 * Strips any runtime/legacy stream reference fields from a line item and
 * returns a clean copy with the rolled period duration.
 */
function cloneLineItem(
  item: PayrollLineItem,
  durationSeconds: bigint,
): PayrollLineItem {
  return {
    recipient: item.recipient,
    amount: item.amount,
    durationSeconds,
    ...(item.label !== undefined ? { label: item.label } : {}),
  };
}

/**
 * Clones a previous payroll run (draft, pending, approved, rejected, or
 * executed) into a brand-new draft with rolled-forward period, cleared
 * approvals/execution state, stripped stream references, flagged removed or
 * terminated entries, and recorded source-run lineage.
 */
export function clonePayrollRun(
  options: ClonePayrollRunOptions,
): ClonedPayrollDraft {
  const { source, now } = options;
  const sourceRun = source.run;
  const firstDuration = sourceRun.lineItems[0]?.durationSeconds ?? 2_592_000n;
  const cadence: PayrollCadence =
    options.cadence ??
    sourceRun.cadence ??
    inferCadenceFromDuration(firstDuration);

  const sourcePeriod: PayrollPeriod =
    options.sourcePeriod ??
    sourceRun.period ??
    fallbackPeriodFromRun(sourceRun.createdAt, firstDuration);

  let rollForward: RollForwardResult;
  if (options.periodOverride) {
    const { durationSeconds, dstAdjusted } = periodDurationSeconds(
      options.periodOverride,
    );
    const notes: string[] = [];
    if (dstAdjusted) {
      notes.push(
        `Adjusted period spans a DST transition in ${options.periodOverride.timeZone ?? "UTC"}; duration reflects ${durationSeconds.toString()}s elapsed.`,
      );
    }
    rollForward = {
      period: { ...options.periodOverride },
      durationSeconds,
      clampedMonthEnd: false,
      dstAdjusted,
      notes,
    };
  } else {
    rollForward = rollForwardPeriod(sourcePeriod, cadence, 1);
  }

  const usedFinalSourceValues =
    sourceRun.revision > 1 || source.previousRun !== undefined;

  const sourceRunHash = hashPayrollRun(sourceRun);
  const lineage: PayrollRunLineage = {
    sourceRunId: sourceRun.id,
    sourceRunHash,
    sourceRevision: sourceRun.revision,
    sourcePeriod: { ...sourcePeriod },
    clonedAt: now,
    usedFinalSourceValues,
  };

  const clonedItems = sourceRun.lineItems.map((item) =>
    cloneLineItem(item, rollForward.durationSeconds),
  );

  const flaggedEntries = detectFlaggedEntries(clonedItems, {
    roster: options.roster,
    terminatedStreamRecipients: options.terminatedStreamRecipients,
    activeStreamRecipients: options.activeStreamRecipients,
  });

  const notices: string[] = [...rollForward.notes];
  if (clonedItems.length === 0) {
    notices.push(
      `Warning: source run ${sourceRun.id} has no line items — cloned draft is empty and invalid until entries are added.`,
    );
  }
  if (options.roster !== undefined && options.roster.length === 0) {
    notices.push(
      "Warning: current roster is empty — cloned entries could not be verified against an active roster and are flagged for review.",
    );
  }
  if (usedFinalSourceValues) {
    notices.push(
      `Source run ${sourceRun.id} was edited mid-run (rev ${sourceRun.revision}); cloned draft uses the final source values.`,
    );
  }
  if (flaggedEntries.length > 0) {
    notices.push(
      `${flaggedEntries.length} ${flaggedEntries.length === 1 ? "entry is" : "entries are"} flagged for review (removed or terminated).`,
    );
  }

  const draftBase: PayrollRun = {
    id: "payroll-clone-pending",
    maker: options.maker ?? sourceRun.maker,
    asset: sourceRun.asset,
    lineItems: clonedItems,
    createdAt: now,
    revision: 1,
    instanceId: options.instanceId ?? mintCloneInstanceId(now),
    ...(sourceRun.cancelable !== undefined
      ? { cancelable: sourceRun.cancelable }
      : {}),
    ...(sourceRun.note !== undefined ? { note: sourceRun.note } : {}),
    cadence,
    period: rollForward.period,
    clonedFrom: lineage,
    ...(flaggedEntries.length > 0 ? { flaggedEntries } : {}),
  };

  const run: PayrollRun = {
    ...draftBase,
    id: `payroll-${hashPayrollRun(draftBase).slice(0, 16)}`,
  };

  const detailParts = [
    `cloned from ${sourceRun.id} (rev ${sourceRun.revision})`,
    `period ${rollForward.period.startDate}..${rollForward.period.endDate}`,
  ];
  if (usedFinalSourceValues) {
    detailParts.push("using final source values");
  }
  if (flaggedEntries.length > 0) {
    detailParts.push(`${flaggedEntries.length} flagged for review`);
  }

  const auditLog = appendAuditEntry([], {
    at: now,
    actor: run.maker,
    action: "run_created",
    runId: run.id,
    runHash: hashPayrollRun(run),
    detail: detailParts.join("; "),
  });

  const stored: StoredPayrollRun = {
    run,
    approvals: [],
    auditLog,
  };

  return {
    run,
    stored,
    rollForward,
    flaggedEntries,
    usedFinalSourceValues,
    notices,
  };
}
