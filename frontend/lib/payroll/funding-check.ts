/**
 * Per-asset payroll funding shortfall check (issue #857).
 *
 * Pure, deterministic comparison of upcoming/pending payroll runs against
 * the funding account's token balances. Amounts are `bigint` smallest units
 * per asset; assets are never summed or converted (no cross-asset netting,
 * no price oracle). No I/O happens here: balance reads are injected, so the
 * UI, tests and notifications all evaluate the same rules.
 *
 * What "available" means
 * ----------------------
 * Available is the funding account's token balance read on-chain through the
 * existing Stellar read path (`readAssetPreflight` -> token `balance(account)`).
 * Stream deposits already committed to active streams are held by the
 * streaming contract, not by the funding account, so they are not part of
 * that balance and are NOT subtracted again here. A failed read is `unknown`:
 * it is never rendered as funded and never treated as zero.
 */

import { salaryToRate, type RosterEmployee } from "../payroll-roster";

export const AVAILABLE_DEFINITION =
  "Available = the funding account's on-chain token balance (token balance read). " +
  "Amounts already deposited into active streams are held by the contract, so they " +
  "are not part of this balance and are not subtracted again. Required is the sum " +
  "of all upcoming/pending run amounts for the asset. Assets are never netted " +
  "against each other and no price conversion is applied.";

export type FundingRunStatus = "upcoming" | "pending" | "draft";

export interface FundingRequirement {
  assetId: string;
  /** Required amount in smallest units of the asset. */
  amount: bigint;
}

export interface FundingRun {
  id: string;
  label?: string;
  status: FundingRunStatus;
  requirements: readonly FundingRequirement[];
}

export interface FundingBalanceRead {
  /** Balance in smallest units, or null when the read failed. */
  balance: bigint | null;
  /** Funding account trustline/authorization, or null when unreadable. */
  trustline: boolean | null;
  error?: string;
  /** Unix seconds when this read happened; defaults to the check time. */
  readAt?: number;
}

export type FundingBalanceReader = (
  assetId: string,
  fundingAccount: string,
) => Promise<FundingBalanceRead>;

export interface FundingCheckInput {
  fundingAccount: string;
  runs: readonly FundingRun[];
  readBalance: FundingBalanceReader;
  /** Unix seconds; defaults to now. */
  checkedAt?: number;
  /** A result older than this is shown as stale. Default: 120 seconds. */
  staleAfterSeconds?: number;
}

export type AssetFundingState = "funded" | "shortfall" | "unknown";

export interface RunAssetUsage {
  runId: string;
  assetId: string;
  required: bigint;
  /** Cumulative requirement through this run. */
  cumulativeRequired: bigint;
  /** Shortfall added by this run (cumulative shortfall delta), or null when unknown. */
  shortfall: bigint | null;
}

export interface AssetFundingStatus {
  assetId: string;
  /** Cumulative requirement across all runs. */
  required: bigint;
  /** Read balance in smallest units; null when unknown. */
  available: bigint | null;
  /** Exact missing amount; null when unknown. */
  shortfall: bigint | null;
  state: AssetFundingState;
  trustlineMissing: boolean;
  trustlineKnown: boolean;
  runs: RunAssetUsage[];
  checkedAt: number;
  error?: string;
  message: string;
}

export interface FundingCheckResult {
  fundingAccount: string;
  checkedAt: number;
  staleAfterSeconds: number;
  assets: AssetFundingStatus[];
  allFunded: boolean;
  hasShortfall: boolean;
  hasUnknown: boolean;
}

export const DEFAULT_STALE_AFTER_SECONDS = 120;

function assertAmount(amount: bigint, field: string): void {
  if (typeof amount !== "bigint") {
    throw new TypeError(`${field} must be a bigint (smallest units)`);
  }
  if (amount < 0n) {
    throw new RangeError(`${field} must not be negative`);
  }
}

function assetMessage(
  assetId: string,
  required: bigint,
  available: bigint | null,
  shortfall: bigint | null,
  trustlineMissing: boolean,
  error?: string,
): string {
  if (available === null) {
    return `Unknown: the balance read for ${assetId} failed${error ? ` (${error})` : ""}. Funding status is not known and is not treated as zero or funded.`;
  }
  if (shortfall !== null && shortfall > 0n) {
    const base = `Shortfall: need ${shortfall.toString()} more smallest units of ${assetId} (required ${required.toString()}, available ${available.toString()}).`;
    return trustlineMissing
      ? `${base} The funding account has no trustline/authorization for this asset — this is different from a zero balance.`
      : base;
  }
  return `Funded: required ${required.toString()}, available ${available.toString()} smallest units of ${assetId}.`;
}

/**
 * Aggregates required amounts per asset across all upcoming/pending runs
 * (cumulative, not just the next run) and compares each asset against one
 * injected balance read. One read per asset, never per run.
 */
export async function checkPayrollFunding(
  input: FundingCheckInput,
): Promise<FundingCheckResult> {
  const checkedAt = input.checkedAt ?? Math.floor(Date.now() / 1000);
  const staleAfterSeconds =
    input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS;
  const runs = [...input.runs];
  const runIds = new Set<string>();
  for (const run of runs) {
    if (runIds.has(run.id)) {
      throw new Error(`Duplicate run id "${run.id}" in funding check.`);
    }
    runIds.add(run.id);
    for (const req of run.requirements) {
      assertAmount(req.amount, `run ${run.id} requirement for ${req.assetId}`);
    }
  }

  // Aggregate required per asset, preserving run order for cumulative attribution.
  const assetIds = new Set<string>();
  const requirementsByAsset = new Map<string, Map<string, bigint>>();
  for (const run of runs) {
    for (const req of run.requirements) {
      assetIds.add(req.assetId);
      const byRun = requirementsByAsset.get(req.assetId) ?? new Map<string, bigint>();
      byRun.set(run.id, (byRun.get(run.id) ?? 0n) + req.amount);
      requirementsByAsset.set(req.assetId, byRun);
    }
  }

  const assets: AssetFundingStatus[] = [];
  for (const assetId of [...assetIds].sort()) {
    let read: FundingBalanceRead;
    try {
      read = await input.readBalance(assetId, input.fundingAccount);
    } catch (error) {
      read = {
        balance: null,
        trustline: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const byRun = requirementsByAsset.get(assetId) ?? new Map<string, bigint>();
    const required = [...byRun.values()].reduce((sum, value) => sum + value, 0n);
    const balanceValid = read.balance !== null && read.balance >= 0n;
    const available = balanceValid ? read.balance : null;
    const readError = read.error ??
      (read.balance !== null && read.balance < 0n ? "negative balance returned" : undefined);
    const trustlineKnown = read.trustline === true || read.trustline === false;
    const trustlineMissing = read.trustline === false;

    const effectiveState: AssetFundingState =
      available === null ? "unknown" : required > available ? "shortfall" : "funded";
    const shortfall =
      available === null ? null : required > available ? required - available : 0n;

    const runUsages: RunAssetUsage[] = [];
    let cumulative = 0n;
    for (const run of runs) {
      const runRequired = byRun.get(run.id);
      if (runRequired === undefined) continue;
      const before = cumulative;
      cumulative += runRequired;
      let attributed: bigint | null = null;
      if (available !== null) {
        const shortfallBefore = before > available ? before - available : 0n;
        const shortfallAfter = cumulative > available ? cumulative - available : 0n;
        attributed = shortfallAfter - shortfallBefore;
      }
      runUsages.push({
        runId: run.id,
        assetId,
        required: runRequired,
        cumulativeRequired: cumulative,
        shortfall: attributed,
      });
    }

    assets.push({
      assetId,
      required,
      available,
      shortfall,
      state: effectiveState,
      trustlineMissing,
      trustlineKnown,
      runs: runUsages,
      checkedAt: read.readAt ?? checkedAt,
      ...(readError && !balanceValid ? { error: readError } : {}),
      message: assetMessage(
        assetId,
        required,
        available,
        shortfall,
        trustlineMissing,
        readError,
      ),
    });
  }

  return {
    fundingAccount: input.fundingAccount,
    checkedAt,
    staleAfterSeconds,
    assets,
    allFunded: assets.length > 0 && assets.every((a) => a.state === "funded"),
    hasShortfall: assets.some((a) => a.state === "shortfall"),
    hasUnknown: assets.some((a) => a.state === "unknown"),
  };
}

/** True when the whole check is older than its staleness window. */
export function isFundingCheckStale(
  result: Pick<FundingCheckResult, "checkedAt" | "staleAfterSeconds">,
  now: number,
): boolean {
  return now - result.checkedAt > result.staleAfterSeconds;
}

/**
 * Builds an upcoming run from a saved roster: each active employee contributes
 * what a full period actually streams for their asset (`effectivePerPeriod`,
 * floored per second — the remainder stays with the employer, matching
 * payroll-roster). Amounts stay per asset.
 */
export function rosterRunRequirements(
  employees: readonly RosterEmployee[],
  runId: string,
  opts: { label?: string; status?: FundingRunStatus } = {},
): FundingRun {
  const byAsset = new Map<string, bigint>();
  for (const employee of employees) {
    if (employee.status !== "active") continue;
    const { effectivePerPeriod } = salaryToRate(
      employee.salaryPerPeriod,
      employee.periodSeconds,
    );
    byAsset.set(
      employee.assetId,
      (byAsset.get(employee.assetId) ?? 0n) + effectivePerPeriod,
    );
  }
  return {
    id: runId,
    label: opts.label ?? `Roster run ${runId}`,
    status: opts.status ?? "upcoming",
    requirements: [...byAsset.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([assetId, amount]) => ({ assetId, amount })),
  };
}

// --- Alert dedupe (per run + asset) -----------------------------------------

export interface FundingAlertState {
  /** `${runId}:${assetId}` -> last alerted shortfall in smallest units (decimal string). */
  [key: string]: string;
}

export interface FundingAlert {
  key: string;
  runId: string;
  assetId: string;
  /** This run's requirement for the asset. */
  required: bigint;
  cumulativeRequired: bigint;
  available: bigint;
  shortfall: bigint;
  previousShortfall: bigint | null;
  kind: "new" | "worsened";
  message: string;
}

export function fundingAlertKey(runId: string, assetId: string): string {
  return `${runId}:${assetId}`;
}

/**
 * Decides which shortfall alerts to send and the next dedupe state.
 * - alerts on a new shortfall or a worsened (larger) shortfall, deduped per
 *   run + asset;
 * - unknown balance reads never alert and keep prior state (an outage does
 *   not re-fire alerts);
 * - a cleared shortfall (funded) drops its key so a later shortfall alerts
 *   again without manual dismissal.
 */
export function planFundingAlerts(
  result: FundingCheckResult,
  previous: FundingAlertState = {},
): { alerts: FundingAlert[]; state: FundingAlertState } {
  const alerts: FundingAlert[] = [];
  const next: FundingAlertState = { ...previous };
  const seenKeys = new Set<string>();

  for (const asset of result.assets) {
    if (asset.state === "unknown") {
      for (const usage of asset.runs) {
        const key = fundingAlertKey(usage.runId, asset.assetId);
        if (previous[key] !== undefined) seenKeys.add(key);
      }
      continue;
    }
    for (const usage of asset.runs) {
      const key = fundingAlertKey(usage.runId, asset.assetId);
      if (asset.state === "funded" || usage.shortfall === null || usage.shortfall <= 0n) {
        continue;
      }
      seenKeys.add(key);
      const priorText = previous[key];
      const prior = priorText !== undefined && /^\d+$/.test(priorText)
        ? BigInt(priorText)
        : null;
      if (prior !== null && usage.shortfall <= prior) continue;
      next[key] = usage.shortfall.toString();
      alerts.push({
        key,
        runId: usage.runId,
        assetId: asset.assetId,
        required: usage.required,
        cumulativeRequired: usage.cumulativeRequired,
        available: asset.available ?? 0n,
        shortfall: usage.shortfall,
        previousShortfall: prior,
        kind: prior === null ? "new" : "worsened",
        message:
          `Run ${usage.runId}: ${usage.shortfall.toString()} more smallest units of ` +
          `${asset.assetId} needed to fund payroll` +
          `${prior !== null ? ` (was ${prior.toString()})` : ""}.`,
      });
    }
  }

  // Clear keys that are no longer short (funded); keep unknown-run keys as-is.
  for (const key of Object.keys(next)) {
    if (!seenKeys.has(key)) {
      const assetStillUnknown = result.assets.some(
        (asset) =>
          asset.state === "unknown" &&
          asset.runs.some((usage) => fundingAlertKey(usage.runId, asset.assetId) === key),
      );
      if (!assetStillUnknown) delete next[key];
    }
  }

  return { alerts, state: next };
}
