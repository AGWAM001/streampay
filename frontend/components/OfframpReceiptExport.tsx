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
import { useT } from "@/lib/i18n/provider";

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
  const t = useT();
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
      <h2 id="offramp-receipt-title">{t("offrampReceipt.title")}</h2>

      {(isError || isRefunded) && (
        <p className="err" role="alert">
          {t("offrampReceipt.terminalBefore")} <strong>{statusLabel}</strong>{t("offrampReceipt.terminalAfter")}
        </p>
      )}

      <dl className="receipt-summary">
        <dt>{t("offrampReceipt.status")}</dt>
        <dd>{statusLabel}</dd>

        <dt>{t("offrampReceipt.asset")}</dt>
        <dd>{asset}</dd>

        <dt>{t("offrampReceipt.anchor")}</dt>
        <dd>
          {anchor.name ?? "not reported by anchor"}
          {anchor.domain ? ` (${anchor.domain})` : ""}
        </dd>

        <dt>{t("offrampReceipt.sep24Tx")}</dt>
        <dd>{sep24Transaction.id}</dd>

        <dt>{t("offrampReceipt.amountOut")}</dt>
        <dd>
          {sep24Transaction.amount_out
            ? `${sep24Transaction.amount_out} ${asset} (anchor-reported)`
            : "not reported by anchor"}
        </dd>

        <dt>{t("offrampReceipt.fee")}</dt>
        <dd>
          {sep24Transaction.amount_fee
            ? `${sep24Transaction.amount_fee} ${asset} (anchor-reported)`
            : "not reported by anchor"}
        </dd>

        {sep24Transaction.quoted_amount_out && (
          <>
            <dt>{t("offrampReceipt.quotedAmountOut")}</dt>
            <dd>{sep24Transaction.quoted_amount_out} {asset} {t("offrampReceipt.anchorReported")}</dd>
          </>
        )}

        {sep24Transaction.quoted_fee && (
          <>
            <dt>{t("offrampReceipt.quotedFee")}</dt>
            <dd>{sep24Transaction.quoted_fee} {asset} {t("offrampReceipt.anchorReported")}</dd>
          </>
        )}

        <dt>{withdrawals.length !== 1 ? t("offrampReceipt.streams") : t("offrampReceipt.stream")}</dt>
        <dd>{withdrawals.map((w) => w.stream_id).join(", ")}</dd>

        <dt>{withdrawals.length !== 1 ? t("offrampReceipt.withdrawalTxs") : t("offrampReceipt.withdrawalTx")}</dt>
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
        {t("offrampReceipt.note")}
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
          {t("offrampReceipt.print")}
        </button>
      </div>

      {status && !busy && <p role="status">{status}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </section>
  );
}
