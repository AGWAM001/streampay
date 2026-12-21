/**
 * Next.js instrumentation hook: runs once when the server starts.
 *
 * Starts the notification tickers so scheduled digests are flushed and claim
 * thresholds are evaluated in production. They run only in the Node.js
 * runtime and can be switched off with `STREAMPAY_DIGEST_TICKER=off`, e.g.
 * when an external cron calls `POST /api/notifications/digests` instead.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.STREAMPAY_DIGEST_TICKER === "off") return;

  const { defaultDispatcher } = await import("./lib/notifications/dispatcher");
  const { startDigestTicker } = await import("./lib/notifications/digest-ticker");
  startDigestTicker(defaultDispatcher);

  const { defaultClaimThresholdEvaluator } = await import("./lib/notifications/claim-threshold-runtime");
  const { startClaimThresholdTicker } = await import("./lib/notifications/claim-threshold-ticker");
  startClaimThresholdTicker(defaultClaimThresholdEvaluator);
}
