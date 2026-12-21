/**
 * Bulk pause/resume of employee streams with reason codes (issue #853).
 *
 * Pure planning + result aggregation over the existing per-stream pause/resume
 * paths. No contract changes: the contract's `pause_stream` / `resume_stream`
 * are sender-only and have no memo field, so the reason code + note live
 * off-chain in this browser's action log (per wallet, exported only by
 * reading it here) and are shown in the stream/payroll history.
 *
 * Contract semantics surfaced in the preview copy:
 *  - pause freezes accrual at the stream's current clock (`paused_at`);
 *    amounts accrued before the pause stay withdrawable by the recipient,
 *    and nothing further accrues until resume.
 *  - resume shifts the stream window (and any rate segments) forward by the
 *    paused length, so accrual continues from the frozen amount at the
 *    original rate and the full deposit still streams.
 *
 * Authorization: only the stream's sender can pause/resume it — the same
 * authority as pausing one stream at a time. Streams sent by another address
 * are blocked, never silently included.
 */

export const BULK_REASON_CODES = [
  "leave",
  "role-change",
  "funding",
  "compliance-hold",
  "other",
] as const;

export type BulkReasonCode = (typeof BULK_REASON_CODES)[number];

export const BULK_REASON_LABELS: Record<BulkReasonCode, string> = {
  leave: "Leave",
  "role-change": "Role change",
  funding: "Funding gap",
  "compliance-hold": "Compliance hold",
  other: "Other",
};

export const BULK_ACCRUAL_COPY =
  "Pausing freezes accrual at the stream's current clock. Amounts already " +
  "accrued before the pause stay withdrawable by the recipient; nothing " +
  "further accrues until resume. Resuming shifts the stream window (and any " +
  "rate segments) forward by the paused length, so the full deposit still " +
  "streams at the original rate.";

export const BULK_AUTHORITY_COPY =
  "You can only pause or resume streams you send — the same sender-only " +
  "authority as pausing one stream at a time.";

export type BulkStatusAction = "pause" | "resume";
export type BulkTargetStatus = "Paused" | "Active";

export interface BulkStreamInput {
  id: string;
  sender: string;
  recipient: string;
  /** Asset/token id; mixed assets are allowed and labelled, never netted. */
  token: string;
  status: string;
  department?: string;
  /** Last off-chain pause reason recorded for this stream, when known. */
  pausedReason?: BulkReasonCode;
}

export type BulkTransitionKind = "execute" | "noop" | "blocked";

export interface BulkTransitionItem {
  streamId: string;
  assetId: string;
  recipient: string;
  department?: string;
  currentStatus: string;
  targetStatus: BulkTargetStatus;
  transition: BulkTransitionKind;
  /** Human-readable intended state/transition text for the preview. */
  description: string;
  /** True when resuming a stream paused for compliance-hold. */
  needsComplianceConfirmation: boolean;
  error?: string;
}

export interface BulkTransitionPlan {
  action: BulkStatusAction;
  reasonCode: BulkReasonCode;
  note?: string;
  items: BulkTransitionItem[];
  executableIds: string[];
  noopIds: string[];
  blocked: { streamId: string; error: string }[];
  requiresComplianceConfirmation: boolean;
  groupsByAsset: { assetId: string; streamIds: string[] }[];
  reasonError: string | null;
  canConfirm: boolean;
}

export function validateBulkReason(
  reasonCode: BulkReasonCode,
  note?: string,
): string | null {
  if (!BULK_REASON_CODES.includes(reasonCode)) {
    return `Unknown reason code "${String(reasonCode)}".`;
  }
  if (reasonCode === "other" && !note?.trim()) {
    return 'Reason "Other" needs a short note.';
  }
  if (note !== undefined && note.trim().length > 280) {
    return "Note must be 280 characters or fewer.";
  }
  return null;
}

function targetStatusFor(action: BulkStatusAction): BulkTargetStatus {
  return action === "pause" ? "Paused" : "Active";
}

/**
 * Builds the preview: each selected stream's current state and intended
 * transition. Already-in-target-state streams are `noop` (never errors or
 * successes); cancelled/depleted streams and streams not sent by the operator
 * are blocked with an explicit reason while the rest of the batch continues.
 */
export function planBulkStatusAction(input: {
  streams: readonly BulkStreamInput[];
  selectedIds: readonly string[];
  action: BulkStatusAction;
  reasonCode: BulkReasonCode;
  note?: string;
  operator: string;
}): BulkTransitionPlan {
  const targetStatus = targetStatusFor(input.action);
  const reasonError = validateBulkReason(input.reasonCode, input.note);
  const byId = new Map(input.streams.map((stream) => [stream.id, stream]));
  const seen = new Set<string>();
  const items: BulkTransitionItem[] = [];

  for (const rawId of input.selectedIds) {
    const streamId = String(rawId).trim();
    if (!streamId || seen.has(streamId)) continue;
    seen.add(streamId);
    const stream = byId.get(streamId);
    if (!stream) {
      items.push({
        streamId,
        assetId: "unknown",
        recipient: "unknown",
        currentStatus: "not found",
        targetStatus,
        transition: "blocked",
        description: "Blocked: stream not found in the current list.",
        needsComplianceConfirmation: false,
        error: `Stream #${streamId} was not found.`,
      });
      continue;
    }

    const status = stream.status.toLowerCase();
    const normalized = status === "active"
      ? "Active"
      : status === "paused"
        ? "Paused"
        : stream.status;
    const base = {
      streamId,
      assetId: stream.token,
      recipient: stream.recipient,
      ...(stream.department ? { department: stream.department } : {}),
      currentStatus: normalized,
      targetStatus,
      needsComplianceConfirmation: false,
    };

    if (stream.sender !== input.operator) {
      items.push({
        ...base,
        transition: "blocked",
        description: `Blocked: only the stream sender can ${input.action} stream #${streamId}.`,
        error: "Not authorized: connected wallet is not the stream sender.",
      });
      continue;
    }

    if (status === "cancelled" || status === "depleted") {
      items.push({
        ...base,
        transition: "blocked",
        description: `Blocked: stream is ${normalized}; it cannot be ${input.action === "pause" ? "paused" : "resumed"}.`,
        error: `Stream #${streamId} is ${normalized} and cannot change state.`,
      });
      continue;
    }

    if (input.action === "pause") {
      if (status === "paused") {
        items.push({
          ...base,
          transition: "noop",
          description: "No change: already Paused (reported as a no-op).",
        });
      } else if (status === "active") {
        items.push({
          ...base,
          transition: "execute",
          description: "Active → Paused",
        });
      } else {
        items.push({
          ...base,
          transition: "blocked",
          description: `Blocked: stream status ${normalized} cannot be paused.`,
          error: `Stream #${streamId} status ${normalized} cannot be paused.`,
        });
      }
    } else {
      if (status === "active") {
        items.push({
          ...base,
          transition: "noop",
          description: "No change: already Active (reported as a no-op).",
        });
      } else if (status === "paused") {
        const compliance = stream.pausedReason === "compliance-hold";
        items.push({
          ...base,
          transition: "execute",
          description: compliance
            ? "Paused (compliance hold) → Active — needs extra confirmation"
            : "Paused → Active",
          needsComplianceConfirmation: compliance,
        });
      } else {
        items.push({
          ...base,
          transition: "blocked",
          description: `Blocked: stream status ${normalized} cannot be resumed.`,
          error: `Stream #${streamId} status ${normalized} cannot be resumed.`,
        });
      }
    }
  }

  const executableIds = items.filter((i) => i.transition === "execute").map((i) => i.streamId);
  const noopIds = items.filter((i) => i.transition === "noop").map((i) => i.streamId);
  const blocked = items
    .filter((i) => i.transition === "blocked")
    .map((i) => ({ streamId: i.streamId, error: i.error ?? "Blocked." }));
  const requiresComplianceConfirmation = items.some((i) => i.needsComplianceConfirmation);

  const groupMap = new Map<string, string[]>();
  for (const item of items) {
    if (item.transition === "blocked" && item.assetId === "unknown") continue;
    const key = item.department
      ? `${item.assetId} · ${item.department}`
      : item.assetId;
    groupMap.set(key, [...(groupMap.get(key) ?? []), item.streamId]);
  }

  return {
    action: input.action,
    reasonCode: input.reasonCode,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    items,
    executableIds,
    noopIds,
    blocked,
    requiresComplianceConfirmation,
    groupsByAsset: [...groupMap.entries()].map(([assetId, streamIds]) => ({
      assetId,
      streamIds,
    })),
    reasonError,
    canConfirm:
      reasonError === null &&
      (executableIds.length > 0 || noopIds.length > 0),
  };
}

// --- Per-stream execution + result aggregation ------------------------------

export type BulkItemOutcome = "succeeded" | "noop" | "failed";

export interface BulkStreamResult {
  streamId: string;
  action: BulkStatusAction;
  outcome: BulkItemOutcome;
  error?: string;
}

export interface BulkExecutionSummary {
  action: BulkStatusAction;
  reasonCode: BulkReasonCode;
  note?: string;
  operator: string;
  results: BulkStreamResult[];
  succeeded: string[];
  noops: string[];
  failed: { streamId: string; error: string }[];
}

export function summarizeBulkResults(input: {
  action: BulkStatusAction;
  reasonCode: BulkReasonCode;
  note?: string;
  operator: string;
  results: BulkStreamResult[];
}): BulkExecutionSummary {
  return {
    action: input.action,
    reasonCode: input.reasonCode,
    ...(input.note ? { note: input.note } : {}),
    operator: input.operator,
    results: input.results,
    succeeded: input.results.filter((r) => r.outcome === "succeeded").map((r) => r.streamId),
    noops: input.results.filter((r) => r.outcome === "noop").map((r) => r.streamId),
    failed: input.results
      .filter((r) => r.outcome === "failed")
      .map((r) => ({ streamId: r.streamId, error: r.error ?? "Unknown error" })),
  };
}

/**
 * Executes the plan per stream through `executeFn` (the existing pause/resume
 * path). Each stream settles independently: a failure is recorded with its
 * underlying error and the batch continues. `noop` items are reported as
 * no-ops and never sent. `onlyStreamIds` restricts the run — used to retry
 * failures only, without re-applying previous successes.
 */
export async function executeBulkStatusAction(input: {
  plan: BulkTransitionPlan;
  operator: string;
  executeFn: (streamId: string, action: BulkStatusAction) => Promise<void>;
  onlyStreamIds?: readonly string[];
  onProgress?: (
    done: number,
    total: number,
    result: BulkStreamResult,
  ) => void;
}): Promise<BulkExecutionSummary> {
  const { plan } = input;
  const only = input.onlyStreamIds ? new Set(input.onlyStreamIds) : null;
  const items = plan.items.filter((item) => {
    if (only && !only.has(item.streamId)) return false;
    if (item.transition === "noop") return true;
    if (item.transition === "blocked") return true;
    return true;
  });
  const total = items.length;
  let done = 0;
  const results: BulkStreamResult[] = [];

  for (const item of items) {
    let result: BulkStreamResult;
    if (item.transition === "noop") {
      result = { streamId: item.streamId, action: plan.action, outcome: "noop" };
    } else if (item.transition === "blocked") {
      result = {
        streamId: item.streamId,
        action: plan.action,
        outcome: "failed",
        error: item.error ?? "Blocked.",
      };
    } else {
      try {
        await input.executeFn(item.streamId, plan.action);
        result = { streamId: item.streamId, action: plan.action, outcome: "succeeded" };
      } catch (error) {
        result = {
          streamId: item.streamId,
          action: plan.action,
          outcome: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    results.push(result);
    done += 1;
    input.onProgress?.(done, total, result);
  }

  return summarizeBulkResults({
    action: plan.action,
    reasonCode: plan.reasonCode,
    ...(plan.note ? { note: plan.note } : {}),
    operator: input.operator,
    results,
  });
}

/**
 * Merges a retry pass into the earlier summary: retried stream results
 * replace their old entries; previous successes and no-ops are left intact
 * (never re-applied).
 */
export function mergeRetryResults(
  previous: BulkExecutionSummary,
  retried: BulkExecutionSummary,
): BulkExecutionSummary {
  const byId = new Map<string, BulkStreamResult>();
  for (const result of previous.results) byId.set(result.streamId, result);
  for (const result of retried.results) byId.set(result.streamId, result);
  return summarizeBulkResults({
    action: retried.action,
    reasonCode: retried.reasonCode,
    ...(retried.note ? { note: retried.note } : {}),
    operator: retried.operator,
    results: [...byId.values()],
  });
}

export function failedStreamIds(summary: BulkExecutionSummary): string[] {
  return summary.failed.map((failure) => failure.streamId);
}

// --- Off-chain action records + history ------------------------------------

/** Browser-local action log key prefix; scoped per wallet (never synced). */
export const BULK_ACTION_STORAGE_KEY = "streampay.payroll-bulk-actions.v1";
export const BULK_ACTION_LOG_LIMIT = 500;

export interface BulkActionRecord {
  id: string;
  /** Unix seconds. */
  at: number;
  actor: string;
  streamId: string;
  action: BulkStatusAction;
  targetStatus: BulkTargetStatus;
  reasonCode: BulkReasonCode;
  note?: string;
  outcome: BulkItemOutcome;
  error?: string;
  /** Where the off-chain record lives (the contract has no memo field). */
  storage: "off-chain-browser-local";
}

export interface BulkActionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function bulkActionStorageKey(walletAddress: string | null | undefined): string | null {
  const wallet = walletAddress?.trim();
  return wallet ? `${BULK_ACTION_STORAGE_KEY}.${encodeURIComponent(wallet)}` : null;
}

export function recordsFromSummary(
  summary: BulkExecutionSummary,
  at: number,
  actor: string,
): BulkActionRecord[] {
  return summary.results.map((result, index) => ({
    id: `${at}-${summary.action}-${result.streamId}-${index}`,
    at,
    actor,
    streamId: result.streamId,
    action: summary.action,
    targetStatus: targetStatusFor(summary.action),
    reasonCode: summary.reasonCode,
    ...(summary.note ? { note: summary.note } : {}),
    outcome: result.outcome,
    ...(result.error ? { error: result.error } : {}),
    storage: "off-chain-browser-local",
  }));
}

export function loadBulkActionRecords(
  storage: BulkActionStorageLike,
  walletAddress: string | null | undefined,
): BulkActionRecord[] {
  const key = bulkActionStorageKey(walletAddress);
  if (!key) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is BulkActionRecord =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as BulkActionRecord).streamId === "string" &&
      typeof (entry as BulkActionRecord).reasonCode === "string" &&
      BULK_REASON_CODES.includes((entry as BulkActionRecord).reasonCode),
    );
  } catch {
    return [];
  }
}

export function appendBulkActionRecords(
  storage: BulkActionStorageLike,
  walletAddress: string | null | undefined,
  records: readonly BulkActionRecord[],
): BulkActionRecord[] {
  const key = bulkActionStorageKey(walletAddress);
  if (!key) {
    throw new Error("Connect a wallet before recording a bulk action; records are stored per wallet.");
  }
  const existing = loadBulkActionRecords(storage, walletAddress);
  const merged = [...existing, ...records].slice(-BULK_ACTION_LOG_LIMIT);
  storage.setItem(key, JSON.stringify(merged));
  return merged;
}

/**
 * Most recent recorded pause reason for each stream (used so resuming a
 * stream paused for compliance-hold requires explicit extra confirmation).
 */
export function latestPausedReasons(
  records: readonly BulkActionRecord[],
): Record<string, BulkReasonCode> {
  const latest = new Map<string, { at: number; reason: BulkReasonCode }>();
  for (const record of records) {
    if (record.action !== "pause") continue;
    if (record.outcome !== "succeeded") continue;
    const previous = latest.get(record.streamId);
    if (!previous || record.at >= previous.at) {
      latest.set(record.streamId, { at: record.at, reason: record.reasonCode });
    }
  }
  return Object.fromEntries(
    [...latest.entries()].map(([streamId, value]) => [streamId, value.reason]),
  );
}

export function streamActionHistory(
  records: readonly BulkActionRecord[],
  streamId: string,
): BulkActionRecord[] {
  return records.filter((record) => record.streamId === streamId);
}
