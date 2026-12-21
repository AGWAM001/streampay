"use client";

/**
 * Per-asset payroll funding shortfall panel (issue #857).
 *
 * Compares upcoming/pending run requirements per asset (cumulative across
 * runs) with the funding account's balance read through the existing Stellar
 * read path (`readAssetPreflightAction`). Re-checks on view load and whenever
 * the roster/run inputs change. Balance-read failure renders "Unknown", never
 * funded and never zero. New or worsened shortfalls notify opted-in operators
 * (deduped per run + asset, persisted per funding account in this browser).
 */

import { useEffect, useMemo, useState } from "react";
import type { RosterEmployee } from "@/lib/payroll-roster";
import {
  AVAILABLE_DEFINITION,
  checkPayrollFunding,
  isFundingCheckStale,
  planFundingAlerts,
  rosterRunRequirements,
  type FundingAlertState,
  type FundingBalanceRead,
  type FundingBalanceReader,
  type FundingCheckResult,
  type FundingRun,
} from "@/lib/payroll/funding-check";
import type { FundingAlertNotification } from "@/lib/notifications/funding-alerts";
import { useT } from "@/lib/i18n/provider";

const ALERT_STATE_PREFIX = "streampay.payroll-funding-alerts.v1";
const EMPTY_ROSTER: RosterEmployee[] = [];
const EMPTY_RUNS: FundingRun[] = [];

function alertStorageKey(address: string): string {
  return `${ALERT_STATE_PREFIX}.${encodeURIComponent(address)}`;
}

function defaultReadBalance(
  assetId: string,
  fundingAccount: string,
): Promise<FundingBalanceRead> {
  return import("@/app/actions").then(async ({ readAssetPreflightAction }) => {
    const view = await readAssetPreflightAction(assetId, fundingAccount, fundingAccount);
    return {
      balance: view.balance === null ? null : BigInt(view.balance),
      trustline: view.trustline,
    };
  });
}

function defaultNotify(alerts: FundingAlertNotification[]) {
  return import("@/app/actions").then(({ notifyPayrollFundingAction }) =>
    notifyPayrollFundingAction(alerts),
  );
}

function readAlertState(storage: Storage | null, address: string): FundingAlertState {
  if (!storage) return {};
  try {
    const raw = storage.getItem(alertStorageKey(address));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: FundingAlertState = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && /^\d+$/.test(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAlertState(storage: Storage | null, address: string, state: FundingAlertState): void {
  if (!storage) return;
  try {
    storage.setItem(alertStorageKey(address), JSON.stringify(state));
  } catch {
    // Storage full/unavailable: dedupe resets next load, never blocks the check.
  }
}

export interface PayrollFundingPanelProps {
  address?: string | null;
  roster?: RosterEmployee[];
  /** Extra pending/upcoming runs (e.g. a draft run) to include in the cumulative check. */
  runs?: FundingRun[];
  /** Bump to force a re-check after a roster save/edit. */
  rosterVersion?: number;
  /** Injectable balance reader for tests. */
  readBalance?: FundingBalanceReader;
  /** Injectable notifier for tests. */
  notify?: (alerts: FundingAlertNotification[]) => Promise<unknown>;
  staleAfterSeconds?: number;
  /** Injectable clock for tests (unix seconds). */
  now?: number;
  /** Injectable storage for tests. */
  storage?: Storage | null;
}

export default function PayrollFundingPanel({
  address,
  roster = EMPTY_ROSTER,
  runs = EMPTY_RUNS,
  rosterVersion = 0,
  readBalance = defaultReadBalance,
  notify = defaultNotify,
  staleAfterSeconds,
  now: fixedNow,
  storage,
}: PayrollFundingPanelProps) {
  const t = useT();
  const [result, setResult] = useState<FundingCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [clock, setClock] = useState(() => fixedNow ?? Math.floor(Date.now() / 1000));
  const [notifyStatus, setNotifyStatus] = useState("");

  const rosterSignature = useMemo(
    () =>
      roster
        .map((e) => `${e.id}:${e.assetId}:${e.salaryPerPeriod.toString()}:${e.periodSeconds}:${e.status}`)
        .join("|"),
    [roster],
  );
  const runsSignature = useMemo(
    () =>
      runs
        .map((r) => `${r.id}:${r.requirements.map((x) => `${x.assetId}=${x.amount.toString()}`).join(",")}`)
        .join("|"),
    [runs],
  );

  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = setInterval(() => setClock(Math.floor(Date.now() / 1000)), 15_000);
    return () => clearInterval(timer);
  }, [fixedNow]);

  const upcomingRuns: FundingRun[] = useMemo(() => [
    ...(roster.length > 0 ? [rosterRunRequirements(roster, "roster-upcoming")] : []),
    ...runs,
  ], [roster, runs]);
  const hasRequirements = useMemo(
    () => upcomingRuns.some((run) => run.requirements.some((req) => req.amount > 0n)),
    [upcomingRuns],
  );

  useEffect(() => {
    if (!address || !hasRequirements) return;
    let cancelled = false;
    const checkedAt = fixedNow ?? Math.floor(Date.now() / 1000);
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setChecking(true);
      try {
        const fresh = await checkPayrollFunding({
          fundingAccount: address,
          runs: upcomingRuns,
          readBalance,
          checkedAt,
          ...(staleAfterSeconds !== undefined ? { staleAfterSeconds } : {}),
        });
        if (cancelled) return;
        setResult(fresh);
        const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
        const previous = readAlertState(store, address);
        const { alerts, state } = planFundingAlerts(fresh, previous);
        writeAlertState(store, address, state);
        if (alerts.length > 0) {
          const notifications: FundingAlertNotification[] = alerts.map((alert) => ({
            runId: alert.runId,
            assetId: alert.assetId,
            required: alert.required.toString(),
            cumulativeRequired: alert.cumulativeRequired.toString(),
            available: alert.available.toString(),
            shortfall: alert.shortfall.toString(),
            kind: alert.kind,
            message: alert.message,
            fundingAccount: address,
            checkedAt: fresh.checkedAt,
          }));
          try {
            await notify(notifications);
            if (!cancelled) {
              setNotifyStatus(
                `${alerts.length} shortfall alert${alerts.length === 1 ? "" : "s"} sent to opted-in operators.`,
              );
            }
          } catch {
            if (!cancelled) setNotifyStatus("Shortfall alert delivery failed; it will retry on the next check.");
          }
        } else {
          if (!cancelled) setNotifyStatus("");
        }
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // rosterSignature/runsSignature capture content changes even without a version bump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, hasRequirements, rosterVersion, rosterSignature, runsSignature, upcomingRuns, refreshTick, readBalance, fixedNow, staleAfterSeconds]);

  const stale = result ? isFundingCheckStale(result, clock) : false;
  const totalRuns = Math.max(
    0,
    ...(result?.assets.map((asset) => asset.runs.length) ?? [0]),
  );

  return (
    <section aria-labelledby="payroll-funding-heading">
      <h3 id="payroll-funding-heading">{t("payrollFunding.title")}</h3>
      <p className="muted">{AVAILABLE_DEFINITION}</p>
      {!address && (
        <p className="muted">{t("payrollFunding.connect")}</p>
      )}
      {address && (
        <div className="row">
          <button
            type="button"
            onClick={() => setRefreshTick((value) => value + 1)}
            disabled={checking}
          >
            {checking ? "Checking…" : "Re-check funding"}
          </button>
          {result && (
            <span className="muted" data-testid="funding-check-timestamp">
              {t("payrollFunding.checkedAt")} {new Date(result.checkedAt * 1000).toISOString()}
              {stale ? " (stale — re-check recommended)" : ""}
            </span>
          )}
        </div>
      )}
      {checking && <p className="muted">{t("payrollFunding.checkingBalances")}</p>}
      {address && !checking && !hasRequirements && (
        <p className="muted">{t("payrollFunding.noRuns")}</p>
      )}
      {result && hasRequirements && result.assets.length > 0 && (
        <>
          <p className="muted">
            {t("payrollFunding.cumulative", { count: totalRuns })} <code>{result.fundingAccount}</code>.
          </p>
          <table>
            <caption className="sr-only">{t("payrollFunding.caption")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("payrollFunding.asset")}</th>
                <th scope="col">{t("payrollFunding.required")}</th>
                <th scope="col">{t("payrollFunding.available")}</th>
                <th scope="col">{t("payrollFunding.status")}</th>
                <th scope="col">{t("payrollFunding.details")}</th>
              </tr>
            </thead>
            <tbody>
              {result.assets.map((asset) => (
                <tr key={asset.assetId} data-testid={`funding-row-${asset.assetId}`} data-state={asset.state}>
                  <td className="mono" title={asset.assetId}>{asset.assetId}</td>
                  <td className="mono">{asset.required.toString()}</td>
                  <td className="mono">
                    {asset.available === null ? "Unknown" : asset.available.toString()}
                  </td>
                  <td>
                    {asset.state === "funded" && (
                      <span className="status-badge status-active">{t("payrollFunding.funded")}</span>
                    )}
                    {asset.state === "shortfall" && (
                      <span className="status-badge status-failed">
                        {t("payrollFunding.shortfall", { amount: asset.shortfall?.toString() ?? "" })}
                      </span>
                    )}
                    {asset.state === "unknown" && (
                      <span className="status-badge status-paused">{t("payrollFunding.unknown")}</span>
                    )}
                  </td>
                  <td>
                    <p>{asset.message}</p>
                    {asset.runs.length > 0 && (
                      <ul>
                        {asset.runs.map((usage) => (
                          <li key={usage.runId}>
                            {t("payrollFunding.runRequires", { run: usage.runId, required: usage.required.toString(), cumulative: usage.cumulativeRequired.toString() })}
                            {usage.shortfall !== null && usage.shortfall > 0n
                              ? `, adds ${usage.shortfall.toString()} shortfall`
                              : ""}
                            {asset.state === "unknown" ? ", shortfall unknown" : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {notifyStatus && <p role="status">{notifyStatus}</p>}
    </section>
  );
}
