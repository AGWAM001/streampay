"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  readAvailableAction,
  readRefundTargetAction,
  readStreamAction,
} from "@/app/actions";
import { describeError } from "@/lib/errors";
import { type StreamSnapshot } from "@/lib/accrual";
import {
  INITIAL_STATE,
  startLiveAccrual,
  type LiveAccrual,
  type LiveAccrualState,
} from "@/lib/live-accrual";
import type { StreamView } from "@/lib/stream-types";
import { useWallet } from "@/lib/wallet-context";
import { formatAmount } from "@/lib/format";
import {
  confirmCashOutAmount,
  validateCashOutAmount,
  type AnchorLimits,
} from "@/lib/offramp/amount";
import CashOutAmountStep from "@/components/offramp/CashOutAmountStep";
import {
  APP_NETWORK_LABEL,
  PUBLIC_PASSPHRASE,
  TESTNET_PASSPHRASE,
} from "@/lib/network";
import type { AssetMeta } from "@/lib/stellar";
import PathPaymentClaimPanel from "./PathPaymentClaimPanel";
import StreamTimeline from "./StreamTimeline";
import AssetMetaCard from "./AssetMetaCard";
import ContractorInvoiceMatcher from "./ContractorInvoiceMatcher";
import { ConnectedTrustlineAssistant } from "./TrustlineAssistant";
import PublicStreamShareActions from "./PublicStreamShareActions";
import {
  BULK_REASON_LABELS,
  loadBulkActionRecords,
  streamActionHistory,
} from "@/lib/payroll/bulk-action";
import CashOutPanel from "@/components/CashOutPanel";
import StreamSepPanels from "./StreamSepPanels";

function fmtUnits(value: bigint, meta?: AssetMeta | null): string {
  return meta ? `${formatAmount(value, meta.decimals)} ${meta.code}` : value.toString();
}

function snapshotFromStream(stream: StreamView): StreamSnapshot {
  return {
    deposit: BigInt(stream.deposit),
    startTime: stream.startTime,
    endTime: stream.endTime,
    withdrawn: BigInt(stream.withdrawn),
    status: stream.status,
  };
}

const MIN_CLAIM = 1n;

export default function StreamDetailClient({
  initialStream,
  anchorLimits = null,
}: {
  initialStream: StreamView;
  /** Terms reported by the selected anchor, in smallest token units. */
  anchorLimits?: AnchorLimits | null;
}) {
  const id = initialStream.id;
  const [stream, setStream] = useState<StreamView>(initialStream);
  const [live, setLive] = useState<LiveAccrualState>(INITIAL_STATE);
  const [assetMeta, setAssetMeta] = useState<AssetMeta | null>(null);
  const [sourceIsNativeXlm, setSourceIsNativeXlm] = useState(false);
  const [amount, setAmount] = useState("");
  const [status, setStatus] = useState("");
  const [actionError, setActionError] = useState("");
  const [refundTarget, setRefundTarget] = useState<string | null>(null);
  const engineRef = useRef<LiveAccrual | null>(null);

  // Get address + signer from the wallet context.
  const { address, signTransaction } = useWallet();
  useEffect(() => {
    let active = true;
    import("@/lib/stellar").then(({ fetchAssetMeta, isNativeXlm }) => {
      if (active) setSourceIsNativeXlm(isNativeXlm(stream.token));
      fetchAssetMeta(stream.token).then((meta) => {
        if (active) setAssetMeta(meta);
      });
    });
    return () => {
      active = false;
    };
  }, [stream.token]);

  // -------------------------------------------------------------------------
  // Live-region throttle: announce the accrued balance to screen readers at
  // most once every 5 seconds (WCAG 1.4.13 / live-region best practice).
  // A polite aria-live region is used so announcements do not interrupt speech.
  // -------------------------------------------------------------------------
  const announceRef = useRef<HTMLSpanElement | null>(null);
  const lastAnnouncedRef = useRef<bigint | null>(null);
  const lastAnnounceTimeRef = useRef<number>(0);
  const ANNOUNCE_THROTTLE_MS = 5_000;

  // Unique IDs for ARIA label associations
  const withdrawHeadingId = useId();
  const withdrawAmountId = useId();
  const withdrawMaxHintId = useId();
  const cancelHeadingId = useId();
  const cancelWarningId = useId();
  const refundWarningId = useId();
  const tableCapId = useId();
  const progressId = useId();

  useEffect(() => {
    const engine = startLiveAccrual({
      readStream: async () => {
        const next = await readStreamAction(id);
        setStream(next);
        return snapshotFromStream(next);
      },
      readAvailable: async () => BigInt(await readAvailableAction(id)),
      onUpdate: setLive,
    });
    engineRef.current = engine;
    return () => {
      engineRef.current = null;
      engine.stop();
    };
  }, [id]);

  // The refund routing is an annotation on the cancel card, not part of the
  // accrual clock, so it is read separately and a failed read shows nothing.
  useEffect(() => {
    let active = true;
    readRefundTargetAction(id)
      .then((value) => {
        if (active) setRefundTarget(value);
      })
      .catch(() => {
        if (active) setRefundTarget(null);
      });
    return () => {
      active = false;
    };
  }, [id]);

  const available = live.available;
  const displayAvailable = live.displayAvailable;
  const actionHistory = useMemo(() => {
    if (!address || typeof window === "undefined") return [];
    try {
      return streamActionHistory(
        loadBulkActionRecords(window.localStorage, address),
        id,
      );
    } catch {
      return [];
    }
  }, [address, id]);

  const snapshot = live.snapshot ?? snapshotFromStream(initialStream);
  const error =
    (live.error ? describeError(live.error) : "") || actionError;

  // Polite live-region announcements of the accrued balance, throttled to at
  // most once every 5 seconds (WCAG 1.4.13).
  useEffect(() => {
    const value = live.displayAvailable;
    const el = announceRef.current;
    if (value === null || el === null || snapshot.status !== "Active") return;
    if (lastAnnouncedRef.current !== null && lastAnnouncedRef.current === value) {
      return;
    }
    if (Date.now() - lastAnnounceTimeRef.current < ANNOUNCE_THROTTLE_MS) return;
    lastAnnouncedRef.current = value;
    lastAnnounceTimeRef.current = Date.now();
    // Clear first so the mutation fires even if text is identical
    el.textContent = "";
    // Use rAF to let the clear flush before setting the new text
    requestAnimationFrame(() => {
      if (announceRef.current) {
        announceRef.current.textContent = `Available balance: ${value.toLocaleString()} units`;
      }
    });
  }, [live.displayAvailable, live.snapshot, snapshot.status]);

  // address and signTransaction come from WalletContext (set via useWallet()).
  // No useEffect needed — context is reactive.

  const deposit = BigInt(stream.deposit);
  const withdrawn = BigInt(stream.withdrawn);
  const progress =
    deposit > 0n ? Math.min(100, Number((withdrawn * 100n) / deposit)) : 0;
  const isRecipient = address !== null && address === stream.recipient;
  const isSender = address !== null && address === stream.sender;
  const decimalsReady = assetMeta !== null;
  const withdrawTerms = {
    decimals: assetMeta?.decimals ?? 0,
    code: assetMeta?.code ?? "units",
    minAmount: anchorLimits?.minAmount ?? MIN_CLAIM,
    maxAmount: anchorLimits?.maxAmount ?? null,
  };
  // Live validation against the canonical available balance and anchor limits.
  const validation = decimalsReady
    ? validateCashOutAmount(amount, available, withdrawTerms)
    : { valid: false, amount: 0n, error: "Loading asset decimals…" };

  // Current displayed value for the live counter
  const displayRaw =
    snapshot?.status === "Active"
      ? (displayAvailable ?? available)
      : available;
  const displayValue =
    displayRaw === null
      ? "…"
      : assetMeta
      ? `${formatAmount(displayRaw, assetMeta.decimals)} ${assetMeta.code}`
      : displayRaw.toString();

  async function doWithdraw(max: boolean) {
    if (!address || !decimalsReady) return;
    setActionError("");
    setStatus("");
    try {
      const freshAvailable = BigInt(await readAvailableAction(id));
      if (max) {
        const confirmMax = confirmCashOutAmount(
          freshAvailable,
          freshAvailable,
          withdrawTerms
        );
        if (!confirmMax.valid) {
          setActionError(confirmMax.error ?? "Amount is not valid.");
          return;
        }
        const { withdrawMaxFromStream } = await import("@/lib/stellar");
        const paid = await withdrawMaxFromStream(address, stream.id, signTransaction);
        setStatus(`Claimed ${fmtUnits(paid, assetMeta)}.`);
      } else {
        if (!validation.valid) {
          setActionError(validation.error ?? "Enter a valid amount.");
          return;
        }
        // Confirmation re-validates against a fresh accrued read. The amount
        // is never silently increased.
        const confirm = confirmCashOutAmount(
          validation.amount,
          freshAvailable,
          withdrawTerms
        );
        if (!confirm.valid) {
          setActionError(confirm.error ?? "Amount is not valid.");
          return;
        }
        const { withdrawFromStream } = await import("@/lib/stellar");
        await withdrawFromStream(
          address,
          stream.id,
          confirm.amount.toString(),
          signTransaction
        );
        setStatus(
          `Withdrawal sent: ${formatAmount(
            confirm.amount,
            withdrawTerms.decimals
          )} ${withdrawTerms.code}.`
        );
      }
      setAmount("");
      await engineRef.current?.refresh();
    } catch (e) {
      setActionError(describeError(e));
    }
  }

  async function doCancel() {
    if (!address) return;
    setActionError("");
    try {
      const { cancelStream } = await import("@/lib/stellar");
      await cancelStream(address, stream.id, signTransaction);
      setStatus("Stream cancelled.");
      await engineRef.current?.refresh();
    } catch (e) {
      setActionError(describeError(e));
    }
  }

  const isStreaming = stream.status === "Active";
  // The contract's `refund_target` view answers with the sender for an
  // unrouted stream, so "differs from sender" is the only signal that a routing
  // exists. A failed read (null) says nothing and shows nothing.
  const refundRouted = refundTarget !== null && refundTarget !== stream.sender;

  return (
    <main className="wrap">
      <p className="kicker mono">STREAM #{stream.id}</p>

      <h1>
        {/* Emoji decorative; screen reader gets the text node next to it */}
        <span aria-hidden="true">{isStreaming ? "⚡ " : "⏹ "}</span>
        {isStreaming ? "Streaming" : stream.status}
      </h1>

      {/* Status / error announcements — role="status" for non-urgent, "alert" for errors */}
      {status && (
        <p className="ok" role="status" aria-live="polite">
          {status}
        </p>
      )}
      {error && (
        <p className="err" role="alert" aria-live="assertive">
          {error}
        </p>
      )}

      {/* Hidden polite live-region for throttled accrual announcements */}
      <span
        ref={announceRef}
        className="sr-only"
        aria-live="polite"
        aria-atomic="true"
      />

      <section className="card" aria-labelledby={tableCapId}>
        <h2 id={tableCapId} className="sr-only">
          Stream details for stream #{stream.id}
        </h2>

        {/* Progress bar — role=progressbar carries the semantic value */}
        <div className="row" style={{ alignItems: "center" }}>
          <div
            id={progressId}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            aria-label={`Withdrawal progress: ${progress}% withdrawn`}
            style={{
              flex: 1,
              height: 8,
              background: "var(--line)",
              borderRadius: 999,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${progress}%`,
                height: "100%",
                background: "linear-gradient(90deg, var(--accent), var(--accent2))",
                borderRadius: 999,
                transition: "width 0.3s ease",
              }}
            />
          </div>
          <span className="mono" aria-hidden="true">{progress}% withdrawn</span>
        </div>

        <table aria-labelledby={tableCapId}>
          <tbody>
            <tr>
              <th scope="row">Sender</th>
              <td className="mono">{stream.sender}</td>
            </tr>
            <tr>
              <th scope="row">Recipient</th>
              <td className="mono">{stream.recipient}</td>
            </tr>
            <tr>
              <th scope="row">Token</th>
              <td className="mono">
                {assetMeta ? `${assetMeta.code} — ${stream.token}` : stream.token}
              </td>
            </tr>
            <tr>
              <th scope="row">Deposit</th>
              <td className="mono" title={`${stream.deposit} base units`}>
                {assetMeta
                  ? `${formatAmount(BigInt(stream.deposit), assetMeta.decimals)} ${assetMeta.code}`
                  : stream.deposit}
              </td>
            </tr>
            <tr>
              <th scope="row">Withdrawn</th>
              <td className="mono" title={`${stream.withdrawn} base units`}>
                {assetMeta
                  ? `${formatAmount(BigInt(stream.withdrawn), assetMeta.decimals)} ${assetMeta.code}`
                  : stream.withdrawn}
              </td>
            </tr>
            <tr>
              <th scope="row">Available now</th>
              <td>
                {/* Visible numeric display — updated every second by JS */}
                <span
                  className="mono"
                  aria-label={`Available balance: ${displayValue}`}
                >
                  {displayValue}
                </span>
              </td>
            </tr>
            <tr>
              <th scope="row">Window</th>
              <td className="mono">
                {new Date(stream.startTime * 1000).toISOString()} →{" "}
                {new Date(stream.endTime * 1000).toISOString()}
              </td>
            </tr>
            <tr>
              <th scope="row">Cancelable</th>
              <td>{String(stream.cancelable)}</td>
            </tr>
            <tr>
              <th scope="row">Status</th>
              <td>{stream.status}</td>
            </tr>
          </tbody>
        </table>
      </section>

      {/* Asset identity card — issue #864 */}
      <AssetMetaCard
        token={stream.token}
        connectedAccount={address ?? undefined}
        compact
      />

      {isRecipient && isStreaming && (
        <ConnectedTrustlineAssistant
          token={stream.token}
          actionLabel="claim"
          expectedStroops={available}
        />
      )}

      {isRecipient && isStreaming && (
        <section className="card" aria-labelledby={withdrawHeadingId}>
          <h2 id={withdrawHeadingId}>Withdraw accrued funds</h2>
          <CashOutAmountStep
            available={available}
            decimals={withdrawTerms.decimals}
            code={withdrawTerms.code}
            anchorLimits={anchorLimits}
            amount={amount}
            onAmountChange={setAmount}
            inputId={withdrawAmountId}
            inputLabel={`Withdrawal amount in ${withdrawTerms.code}`}
          />
          <div className="row">
            <button
              type="button"
              onClick={() => void doWithdraw(false)}
              disabled={!validation.valid}
            >
              Withdraw
            </button>
            <button
              type="button"
              onClick={() => void doWithdraw(true)}
              disabled={available === null || available === 0n}
              aria-describedby={withdrawMaxHintId}
            >
              Withdraw max
            </button>
            <span id={withdrawMaxHintId} className="sr-only">
              Atomically claims the full accrued balance in one transaction
              (withdraw_max).
            </span>
          </div>
        </section>
      )}

      {isRecipient && address && (
        <PathPaymentClaimPanel
          address={address}
          signTransaction={signTransaction}
          networkPassphrase={
            APP_NETWORK_LABEL === "public" ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE
          }
          sourceHint={{ code: assetMeta?.code, native: sourceIsNativeXlm }}
          suggestedAmountStroops={available}
        />
      )}

      {isRecipient && isStreaming && (
        <CashOutPanel
          streamId={stream.id}
          availableAmount={available !== null ? available.toString() : ""}
          assetCode={assetMeta?.code}
          onCashOut={async (anchor, amt) => {
            setStatus(`Cash-out to ${anchor} for ${amt} submitted.`);
            await engineRef.current?.refresh();
          }}
        />
      )}

      <StreamSepPanels
        stream={stream}
        available={available}
        assetMeta={assetMeta}
        sourceIsNativeXlm={sourceIsNativeXlm}
        isRecipient={isRecipient}
      />

      {(isSender || (isRecipient && stream.cancelable)) && isStreaming && (
        <section className="card" aria-labelledby={cancelHeadingId}>
          <h2 id={cancelHeadingId}>Cancel stream</h2>
          <p className="muted">
            Pays the recipient everything accrued and refunds the sender the
            rest, atomically. This is irreversible.
          </p>
          {refundRouted && (
            <p id={refundWarningId} className="warn" role="note">
              <span aria-hidden="true">⚠</span>
              <span>
                Warning: the refund of the remainder is routed to{" "}
                <code>{refundTarget}</code>, not to the current sender. The
                sender role and who can cancel are unaffected.
              </span>
            </p>
          )}
          <button
            type="button"
            onClick={() => void doCancel()}
            aria-describedby={
              refundRouted
                ? `${cancelWarningId} ${refundWarningId}`
                : cancelWarningId
            }
          >
            Cancel stream
          </button>
          <p id={cancelWarningId} className="sr-only">
            Warning: cancellation is permanent and cannot be undone.
          </p>
        </section>
      )}

      <section className="card" aria-labelledby="pause-history-heading">
        <h2 id="pause-history-heading">Pause / resume history (off-chain)</h2>
        {actionHistory.length === 0 ? (
          <p className="muted">
            No recorded pause/resume actions for this stream in this browser.
          </p>
        ) : (
          <ul>
            {[...actionHistory].reverse().map((record) => (
              <li key={record.id}>
                {new Date(record.at * 1000).toISOString()} · {record.action} ·{" "}
                {BULK_REASON_LABELS[record.reasonCode] ?? record.reasonCode}
                {record.note ? ` — ${record.note}` : ""} · {record.outcome}
              </li>
            ))}
          </ul>
        )}
      </section>

      <StreamTimeline stream={stream} walletAddress={address} decimals={assetMeta?.decimals ?? 7} />
      <ContractorInvoiceMatcher stream={stream} decimals={assetMeta?.decimals ?? 7} assetCode={assetMeta?.code ?? "asset units"} />

      <section className="card">
        <PublicStreamShareActions streamId={stream.id} />
      </section>

      <p>
        <Link href="/">← All streams</Link>
      </p>
    </main>
  );
}
