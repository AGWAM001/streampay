import type { NotificationDispatcher } from "./dispatcher.ts";
import type { StreamEvent } from "./types.ts";
import type { ClaimThresholdStore } from "./claim-thresholds.ts";

export type ReadRecipientBalances = (address: string) => Promise<Map<string, bigint>>;

export interface ClaimThresholdEvaluation {
  skipped: boolean;
  evaluatedRules: number;
  alertsQueued: number;
}

export class ClaimThresholdEvaluator {
  private running = false;
  private readonly store: ClaimThresholdStore;
  private readonly dispatcher: Pick<NotificationDispatcher, "dispatchStreamEvent">;
  private readonly readBalances: ReadRecipientBalances;
  private readonly appUrl: string;

  constructor(
    store: ClaimThresholdStore,
    dispatcher: Pick<NotificationDispatcher, "dispatchStreamEvent">,
    readBalances: ReadRecipientBalances,
    appUrl = process.env.STREAMPAY_APP_URL || "http://localhost:3000",
  ) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.readBalances = readBalances;
    this.appUrl = appUrl;
  }

  async evaluate(nowMs = Date.now()): Promise<ClaimThresholdEvaluation> {
    if (this.running) return { skipped: true, evaluatedRules: 0, alertsQueued: 0 };
    this.running = true;
    try {
      const rules = this.store.list();
      const addresses = [...new Set(rules.map((rule) => rule.address))];
      const balances = new Map<string, Map<string, bigint>>();
      for (const address of addresses) {
        balances.set(address, await this.readBalances(address));
      }

      let alertsQueued = 0;
      for (const rule of rules) {
        const balance = balances.get(rule.address)?.get(rule.asset) ?? 0n;
        if (this.store.shouldAlert(rule.id, balance)) {
          const claimUrl = new URL(`/address/${encodeURIComponent(rule.address)}`, this.appUrl).toString();
          const event: StreamEvent = {
            id: `claim_threshold_${rule.id}_${rule.crossings + 1}`,
            type: "claim",
            address: rule.address,
            timestamp: Math.floor(nowMs / 1000),
            payload: {
              streamId: `threshold-${rule.id}`,
              sender: rule.address,
              recipient: rule.address,
              token: rule.asset,
              deposit: rule.threshold,
              amount: balance.toString(),
              reason: "Claimable balance crossed your threshold.",
              claimThreshold: {
                threshold: rule.threshold,
                claimable: balance.toString(),
                claimUrl,
              },
            },
          };
          const result = await this.dispatcher.dispatchStreamEvent(event);
          if (
            result.failureCount > 0 ||
            (result.successCount === 0 &&
              result.queuedCount === 0 &&
              (result.deferredCount ?? 0) === 0)
          ) {
            continue;
          }
          alertsQueued++;
        }
        this.store.observe(rule.id, balance, nowMs);
      }

      return { skipped: false, evaluatedRules: rules.length, alertsQueued };
    } finally {
      this.running = false;
    }
  }
}
