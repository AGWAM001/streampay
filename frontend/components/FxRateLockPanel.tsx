"use client";

import React, { useEffect, useState } from "react";
import { useT } from "../lib/i18n/provider";
import {
  conversionEstimate,
  evaluateRateLock,
  monotonicNowMs,
  type RateLockState,
  type ServerClockAnchor,
} from "../lib/fx-rate-lock";

export interface FxRateLockPanelProps {
  state: RateLockState;
  /** Server/ledger-anchored clock; countdown never uses naive local time. */
  clock: ServerClockAnchor;
  /** Monotonic reading source (injectable for tests). */
  monotonicNow?: () => number;
  onRequote: () => void;
  onConfirmRequote: () => void;
  onRejectRequote: () => void;
  onAbandon: () => void;
  requoting?: boolean;
}

/**
 * Rate-lock window for claim planning (issue #798): anchor-expiry
 * countdown, expiring/expired warnings, and explicit re-quote diff
 * confirmation. Presentational — the state machine in
 * `lib/fx-rate-lock.ts` owns every transition and the conversion gate.
 * streampay never guarantees a rate; the lock, if any, is the anchor's,
 * and this panel says so.
 */
export default function FxRateLockPanel({
  state,
  clock,
  monotonicNow,
  onRequote,
  onConfirmRequote,
  onRejectRequote,
  onAbandon,
  requoting = false,
}: FxRateLockPanelProps) {
  const t = useT();
  const nowFn = monotonicNow ?? (() => monotonicNowMs());
  const [monotonicMs, setMonotonicMs] = useState<number>(() => nowFn());

  useEffect(() => {
    const timer = setInterval(() => setMonotonicMs(nowFn()), 1000);
    return () => clearInterval(timer);
    // nowFn identity is stable enough for a 1s countdown tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!state.activeQuote) return null;
  const quote = state.activeQuote;
  const evaluation = evaluateRateLock(state, clock, monotonicMs);
  const estimate = conversionEstimate(state, clock, monotonicMs);
  const remainingSeconds = Math.ceil(evaluation.remainingMs / 1000);
  const diff = state.pendingDiff;

  return (
    <div
      style={{
        marginTop: "1rem",
        padding: "0.75rem",
        border: "1px solid var(--border-control)",
        borderRadius: 6,
      }}
    >
      <h3>{t("fx.rateLock.title")}</h3>
      <p className="muted">
        {quote.firm
          ? t("fx.rateLock.disclaimerFirm", { anchor: quote.anchorName })
          : t("fx.rateLock.disclaimerIndicative", { anchor: quote.anchorName })}
      </p>
      <p>
        {t("fx.rateLock.claimFixed", {
          amount: state.claimAmountSmallestUnits.toString(),
          asset: state.streamAsset,
        })}
      </p>
      {estimate ? (
        <p role="status">
          {t("fx.rateLock.estimate", {
            buyAmount: estimate.buyAmount,
            buyAsset: estimate.buyAsset,
            price: estimate.price,
          })}
        </p>
      ) : null}

      {evaluation.phase === "expired" ? (
        <p role="alert" style={{ color: "var(--status-danger)" }}>
          {t("fx.rateLock.expired")}
        </p>
      ) : (
        <p role="status">
          {t("fx.rateLock.countdown", {
            seconds: remainingSeconds,
            expiresAt: new Date(quote.expiresAtMs).toISOString(),
          })}
        </p>
      )}
      {evaluation.phase === "expiring" ? (
        <p role="alert">{t("fx.rateLock.expiring")}</p>
      ) : null}

      {state.phase === "requoted" && diff ? (
        <div role="alert" style={{ marginTop: "0.5rem" }}>
          <p>
            <strong>{t("fx.rateLock.diffTitle")}</strong>
          </p>
          <p>
            {t("fx.rateLock.diff", {
              oldPrice: diff.oldPrice,
              newPrice: diff.newPrice,
              deltaBps: diff.priceDeltaBps.toString(),
              oldBuyAmount: diff.oldBuyAmount,
              newBuyAmount: diff.newBuyAmount,
              buyDelta: diff.buyAmountDelta,
            })}
          </p>
          {diff.expiryShortened ? (
            <p>{t("fx.rateLock.diffShortened")}</p>
          ) : null}
          <div
            style={{
              display: "flex",
              gap: "0.75rem",
              flexWrap: "wrap",
              marginTop: "0.5rem",
            }}
          >
            <button type="button" onClick={onConfirmRequote}>
              {t("fx.rateLock.confirmRequote")}
            </button>
            <button type="button" onClick={onRejectRequote}>
              {t("fx.rateLock.rejectRequote")}
            </button>
          </div>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            gap: "0.75rem",
            flexWrap: "wrap",
            marginTop: "0.5rem",
          }}
        >
          <button type="button" onClick={onRequote} disabled={requoting}>
            {requoting
              ? t("fx.rateLock.requoting")
              : t("fx.rateLock.requote")}
          </button>
          <button type="button" onClick={onAbandon}>
            {t("fx.rateLock.abandon")}
          </button>
        </div>
      )}
    </div>
  );
}
