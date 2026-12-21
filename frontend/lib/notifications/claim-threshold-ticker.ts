import type { ClaimThresholdEvaluator } from "./claim-threshold-evaluator.ts";

export const CLAIM_THRESHOLD_TICK_INTERVAL_MS = 60_000;

export interface ClaimThresholdTickerOptions {
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface ClaimThresholdTicker {
  tick(): Promise<void>;
  stop(): void;
}

const TICKER_KEY = Symbol.for("streampay.notifications.claimThresholdTicker");
type TickerGlobal = typeof globalThis & { [TICKER_KEY]?: ClaimThresholdTicker };

export function startClaimThresholdTicker(
  evaluator: Pick<ClaimThresholdEvaluator, "evaluate">,
  options: ClaimThresholdTickerOptions = {},
): ClaimThresholdTicker {
  const global = globalThis as TickerGlobal;
  const existing = global[TICKER_KEY];
  if (existing) return existing;

  const onError = options.onError ?? ((error: unknown) => {
    console.error("[notifications] claim threshold evaluation failed:", error);
  });
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await evaluator.evaluate();
    } catch (error) {
      onError(error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, options.intervalMs ?? CLAIM_THRESHOLD_TICK_INTERVAL_MS);
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
  const ticker: ClaimThresholdTicker = {
    tick,
    stop() {
      clearInterval(timer);
      if (global[TICKER_KEY] === ticker) delete global[TICKER_KEY];
    },
  };
  global[TICKER_KEY] = ticker;
  return ticker;
}
