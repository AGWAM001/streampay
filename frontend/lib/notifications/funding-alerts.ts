/**
 * Payroll funding shortfall notifications (issue #857).
 *
 * Turns shortfall alerts from `frontend/lib/payroll/funding-check.ts` into
 * StreamPay notification events and dispatches them through the existing
 * dispatcher. Only operators who opted in (an active subscription for the
 * funding account with `payroll_funding_shortfall` in `eventTypes`) receive
 * them; everyone else is untouched. Dedupe per run + asset happens before
 * this call via `planFundingAlerts`.
 */

import type { NotificationDispatcher } from "./dispatcher";
import type { StreamEvent, StreamEventPayload } from "./types";

export const PAYROLL_FUNDING_EVENT_TYPE = "payroll_funding_shortfall" as const;

export interface FundingAlertNotification {
  runId: string;
  assetId: string;
  required: string;
  cumulativeRequired: string;
  available: string;
  shortfall: string;
  kind: "new" | "worsened";
  message: string;
  fundingAccount: string;
  checkedAt: number;
}

export function fundingAlertId(alert: FundingAlertNotification): string {
  return `payroll-funding:${alert.runId}:${alert.assetId}:${alert.shortfall}`;
}

export function fundingAlertToEvent(
  alert: FundingAlertNotification,
): StreamEvent {
  const payload: StreamEventPayload = {
    streamId: alert.runId,
    sender: alert.fundingAccount,
    recipient: alert.fundingAccount,
    token: alert.assetId,
    deposit: alert.cumulativeRequired,
    amount: alert.shortfall,
    reason: alert.message,
  };
  return {
    id: fundingAlertId(alert),
    type: PAYROLL_FUNDING_EVENT_TYPE,
    address: alert.fundingAccount,
    timestamp: alert.checkedAt,
    payload,
  };
}

export async function dispatchPayrollFundingAlerts(
  dispatcher: NotificationDispatcher,
  alerts: readonly FundingAlertNotification[],
): Promise<{ dispatched: number; alerts: number }> {
  let dispatched = 0;
  for (const alert of alerts) {
    const result = await dispatcher.dispatchStreamEvent(
      fundingAlertToEvent(alert),
    );
    dispatched += result.dispatchedCount;
  }
  return { dispatched, alerts: alerts.length };
}
