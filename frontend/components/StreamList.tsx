"use client";

import Link from "next/link";
import { useState } from "react";
import { isNativeXlm, type StreamView } from "@/lib/stellar";
import { MAX_WITHDRAW_BATCH } from "@/lib/withdrawal";
import { useT } from "@/lib/i18n/provider";
import {
  decodeSelection,
  updateUrlSelection,
} from "@/lib/batch";

export default function StreamList({
  streams,
  onWithdraw,
  onWithdrawMax,
  onClaimBatch,
  onTopUp,
  onCancel,
  onRefresh,
  onBulkStatusAction,
}: {
  streams: StreamView[];
  onWithdraw: (id: string, amount: string) => Promise<void>;
  onWithdrawMax: (id: string) => Promise<void>;
  /**
   * Claims the selected streams in one `withdraw_many` transaction. Omitted
   * while the feature flag is off, and then the list offers no selection UI —
   * every row keeps its single-stream claims.
   */
  onClaimBatch?: (ids: string[]) => Promise<void>;
  onTopUp: (id: string, amount: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onRefresh: (id: string) => void | Promise<void>;
  /**
   * Opens the bulk pause/resume preview for the selected streams (#853).
   * Selection checkboxes are shown whenever this is provided, even without
   * the batch-claim flag. Sender-only authority is enforced in the preview.
   */
  onBulkStatusAction?: (ids: string[]) => void;
}) {
  const t = useT();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    const params = new URLSearchParams(window.location.search);
    return decodeSelection(params.get("selected"));
  });

  if (streams.length === 0) {
    return (
      <p className="muted">
        {t("streamList.empty")}
      </p>
    );
  }

  const batching = Boolean(onClaimBatch);
  const selectable = batching || Boolean(onBulkStatusAction);
  const atCap = batching && selected.length >= MAX_WITHDRAW_BATCH;

  function updateSelection(next: string[]) {
    setSelected(next);
    updateUrlSelection(next);
  }

  function toggle(id: string) {
    const next = selected.includes(id)
      ? selected.filter((item) => item !== id)
      : [...selected, id];
    updateSelection(next);
  }

  return (
    <>
      {onBulkStatusAction && (
        <div className="row">
          <button
            type="button"
            disabled={selected.length === 0}
            onClick={() => {
              if (onBulkStatusAction && selected.length > 0) {
                onBulkStatusAction([...selected]);
              }
            }}
            aria-label={`Open bulk pause or resume preview for the ${selected.length} selected stream(s)`}
          >
            {t("streamList.bulkPauseResume", { count: selected.length })}
          </button>
          <span className="muted">
            {t("streamList.bulkPreviewNote")}
          </span>
        </div>
      )}
      {batching && (
        <div className="row">
          <button
            type="button"
            disabled={selected.length === 0}
            onClick={async () => {
              if (!onClaimBatch || selected.length === 0) return;
              const ids = [...selected];
              updateSelection([]);
              await onClaimBatch(ids);
            }}
            aria-label={`Claim the ${selected.length} selected stream(s) in one transaction`}
          >
            {t("streamList.claimSelected", { count: selected.length })}
          </button>
          <span className="muted">
            {t("streamList.claimCap", { count: MAX_WITHDRAW_BATCH })}
          </span>
        </div>
      )}
      <table>
        {/* Caption provides an accessible table summary (WCAG 1.3.1) */}
        <caption className="sr-only">{t("streamList.caption")}</caption>
        <thead>
          <tr>
            {selectable && (
              <th scope="col">
                <label className="sr-only" htmlFor="stream-select-all">
                  {t("streamList.selectAll")}
                </label>
                <input
                  id="stream-select-all"
                  type="checkbox"
                  checked={selected.length > 0 && selected.length === streams.length}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? streams
                          .map((stream) => stream.id)
                          .slice(0, batching ? MAX_WITHDRAW_BATCH : streams.length)
                      : [];
                    updateSelection(next);
                  }}
                />
              </th>
            )}
            <th scope="col">#</th>
            <th scope="col">{t("streamList.token")}</th>
            <th scope="col">{t("streamList.recipient")}</th>
            <th scope="col">{t("streamList.deposit")}</th>
            <th scope="col">{t("streamList.withdrawn")}</th>
            <th scope="col">{t("streamList.status")}</th>
            <th scope="col">{t("streamList.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {streams.map((s) => {
            // Stable ID for the per-row amount input so label can reference it
            const amountInputId = `stream-amount-${s.id}`;

            return (
              <tr key={s.id} className={selected.includes(s.id) ? "selected-row" : undefined}>
                {selectable && (
                  <td>
                    <label className="sr-only" htmlFor={`stream-select-${s.id}`}>
                      {t("streamList.selectStream", { id: s.id })}
                    </label>
                    <input
                      id={`stream-select-${s.id}`}
                      type="checkbox"
                      checked={selected.includes(s.id)}
                      // The contract refuses a batch over its cap before reading
                      // anything, so the list refuses to build one.
                      disabled={!selected.includes(s.id) && atCap}
                      onChange={() => toggle(s.id)}
                    />
                  </td>
                )}
                <td className="mono">
                  <Link href={`/stream/${s.id}`}>#{s.id}</Link>
                </td>
                <td className="mono" title={s.token}>
                  {isNativeXlm(s.token) ? "XLM" : `${s.token.slice(0, 10)}…`}
                </td>
                <td className="mono">{s.recipient.slice(0, 8)}…</td>
                <td className="mono">{s.deposit}</td>
                <td className="mono">{s.withdrawn}</td>
                <td>
                  {/* Status badge uses colour + text — WCAG 1.4.1 */}
                  <span className={`status-badge status-${s.status.toLowerCase()}`}>
                    {s.status}
                  </span>
                </td>
                <td>
                  {/*
                   * role="group" with a label provides context for all the
                   * per-row buttons, satisfying WCAG 1.3.1 and 4.1.2.
                   * Each button has a unique aria-label incorporating the
                   * stream ID so AT can distinguish "Withdraw #1" from
                   * "Withdraw #2" (WCAG 2.4.6 Headings and Labels).
                   */}
                  <div
                    className="row"
                    role="group"
                    aria-label={`Actions for stream #${s.id}`}
                  >
                    {/* Visible label is sr-only; the stream ID in aria-label
                        above gives context; placeholder text gives visual hint */}
                    <label htmlFor={amountInputId} className="sr-only">
                      {t("streamList.amountFor", { id: s.id })}
                    </label>
                    <input
                      id={amountInputId}
                      type="number"
                      min="1"
                      placeholder={t("streamList.amountPlaceholder")}
                      value={amounts[s.id] ?? ""}
                      onChange={(e) =>
                        setAmounts((prev) => ({
                          ...prev,
                          [s.id]: e.target.value,
                        }))
                      }
                      aria-label={`Amount for stream #${s.id}`}
                    />
                    <button
                      type="button"
                      onClick={() => onWithdraw(s.id, amounts[s.id] ?? "0")}
                      aria-label={`Withdraw from stream #${s.id}`}
                    >
                      {t("streamList.withdraw")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onWithdrawMax(s.id)}
                      title={t("streamList.withdrawMaxTitle")}
                      aria-label={`Withdraw maximum from stream #${s.id}`}
                    >
                      {t("streamList.max")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onTopUp(s.id, amounts[s.id] ?? "0")}
                      aria-label={`Top up stream #${s.id}`}
                    >
                      {t("streamList.topUp")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onCancel(s.id)}
                      aria-label={`Cancel stream #${s.id}`}
                    >
                      {t("streamList.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onRefresh(s.id)}
                      aria-label={`Refresh stream #${s.id}`}
                    >
                      {/* The ↻ glyph is decorative; the aria-label above is
                          the accessible name (WCAG 4.1.2) */}
                      <span aria-hidden="true">↻</span>
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
