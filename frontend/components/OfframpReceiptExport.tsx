"use client";

/**
 * OfframpReceiptExport — entry point for downloading or printing an off-ramp
 * receipt from a completed (or terminal) cash-out.
 *
 * Usage: drop this into any cash-out history/status view that has already
 * fetched the SEP-24 transaction and stream withdrawal data.
 *
 * Pattern mirrors TaxLotExport.tsx: no new download infrastructure, reuses
 * the receipt-download helper which uses the same File System Access path as
 * tax-lot-download.ts.
 */

import { useRef, useState } from "react";
import {
  assembleReceipt,
  type AnchorInfo,
  type OfframpTerminalStatus,
  type OfframpWithdrawal,
  type Sep24TransactionPayload,
} from "@/lib/offramp/receipt";
import { downloadReceiptBundle } from "@/lib/offramp/receipt-download";

export interface OfframpReceiptExportProps {
  /** Asset code shown in the receipt (e.g. "USDC"). */
  asset: string;
  /** Asset contract / issuer address. */
  assetContract: string;
  /** Number of decimal places for the asset. */
  decimals: number;
  /** Per-stream withdrawal records that funded this cash-out. */
  withdrawals: OfframpWithdrawal[];
  /** Anchor metadata. */
  anchor: AnchorInfo;
  /** Raw SEP-24 transaction as returned by the anchor. */
  sep24Transaction: Sep24TransactionPayload;
  /** Terminal status of the cash-out. */
  terminalStatus: OfframpTerminalStatus;
}

const STATUS_LABEL: Record<OfframpTerminalStatus, string> = {
  completed: "Completed",
  refunded: "Refunded",
  error: "Error",
};

export default function OfframpReceiptExport({
  asset,
  assetContract,
  decimals,
  withdrawals,
  anchor,
  sep24Transaction,
  terminalStatus,
}: OfframpReceiptExportProps) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);

  function buildReceipt() {
    return assembleReceipt({
      withdrawals,
      asset,
      asset_contract: assetContract,
      decimals,
      anchor,
      sep24Transaction,
      terminalStatus,
    });
  }

  async function handleDownload() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const receipt = buildReceipt();
      const result = await downloadReceiptBundle(receipt, controller.signal);
      setStatus(
        `Receipt saved: ${result.bytes.toLocaleString()} bytes${result.streamed ? " streamed to disk" : " downloaded"} — ${result.filename}`
      );
    } catch (cause) {
      if (controller.signal.aborted) {
        setStatus("Download cancelled.");
      } else {
        setError(cause instanceof Error ? cause.message : "Receipt download failed.");
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  function handlePrint() {
    window.print();
  }

  const statusLabel = STATUS_LABEL[terminalStatus];
  const isError = terminalStatus === "error";
  const isRefunded = terminalStatus === "refunded";

  return (
    <section className="card offramp-receipt-export" aria-labelledby="offramp-receipt-title">
      <h2 id="offramp-receipt-title">Cash-out receipt</h2>

      {(isError || isRefunded) && (
        <p className="err" role="alert">
          This cash-out ended with status: <strong>{statusLabel}</strong>. The receipt
          reflects the terminal state reported by the anchor.
        </p>
      )}

      <dl className="receipt-summary">
        <dt>Status</dt>
        <dd>{statusLabel}</dd>

        <dt>Asset</dt>
        <dd>{asset}</dd>

        <dt>Anchor</dt>
        <dd>
          {anchor.name ?? "not reported by anchor"}
          {anchor.domain ? ` (${anchor.domain})` : ""}
        </dd>

        <dt>SEP-24 transaction</dt>
        <dd>{sep24Transaction.id}</dd>

        <dt>Amount out</dt>
        <dd>
          {sep24Transaction.amount_out
            ? `${sep24Transaction.amount_out} ${asset} (anchor-reported)`
            : "not reported by anchor"}
        </dd>

        <dt>Fee</dt>
        <dd>
          {sep24Transaction.amount_fee
            ? `${sep24Transaction.amount_fee} ${asset} (anchor-reported)`
            : "not reported by anchor"}
        </dd>

        {sep24Transaction.quoted_amount_out && (
          <>
            <dt>Quoted amount out</dt>
            <dd>{sep24Transaction.quoted_amount_out} {asset} (anchor-reported)</dd>
          </>
        )}

        {sep24Transaction.quoted_fee && (
          <>
            <dt>Quoted fee</dt>
            <dd>{sep24Transaction.quoted_fee} {asset} (anchor-reported)</dd>
          </>
        )}

        <dt>Stream{withdrawals.length !== 1 ? "s" : ""}</dt>
        <dd>{withdrawals.map((w) => w.stream_id).join(", ")}</dd>

        <dt>Withdrawal tx{withdrawals.length !== 1 ? "s" : ""}</dt>
        <dd>
          {withdrawals.map((w) => (
            <div key={w.tx_hash}>
              <span className="mono">{w.tx_hash}</span>
              {" — "}
              {w.amount_display} {asset}
            </div>
          ))}
        </dd>
      </dl>

      <p className="muted">
        Amounts and fees are labelled as anchor-reported and may differ from the
        stream withdrawal total. StreamPay does not custody fiat or KYC data;
        this receipt records only what the anchor reported.
      </p>

      <div className="row" style={{ flexWrap: "wrap", gap: "0.5rem" }}>
        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? "Preparing…" : "Download receipt (JSON)"}
        </button>
        <button type="button" onClick={handlePrint} className="secondary">
          Print / save as PDF
        </button>
      </div>

      {status && !busy && <p role="status">{status}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </section>
  );
}
