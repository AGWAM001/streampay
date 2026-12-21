"use client";

/**
 * Bulk pause/resume preview, confirmation, results and history (issue #853).
 *
 * Selection comes from StreamList; this panel previews each selected stream's
 * current state and intended transition, requires a reason code, groups mixed
 * assets/departments, asks for extra confirmation before resuming a stream
 * paused for compliance-hold, executes per stream through the existing
 * pause/resume path, reports every stream's outcome (including partial
 * failure) and retries failures only. Reason code + note are stored off-chain
 * in this browser's per-wallet action log and shown in the history below.
 */

import { useMemo, useRef, useState } from "react";
import { useT } from "@/lib/i18n/provider";
import type { StreamView } from "@/lib/stream-types";
import type { TxSigner } from "@/lib/stellar";
import {
  BULK_ACCRUAL_COPY,
  BULK_AUTHORITY_COPY,
  BULK_REASON_CODES,
  BULK_REASON_LABELS,
  appendBulkActionRecords,
  executeBulkStatusAction,
  failedStreamIds,
  latestPausedReasons,
  loadBulkActionRecords,
  mergeRetryResults,
  planBulkStatusAction,
  recordsFromSummary,
  type BulkActionRecord,
  type BulkExecutionSummary,
  type BulkReasonCode,
  type BulkStatusAction,
  type BulkStreamInput,
} from "@/lib/payroll/bulk-action";

export interface BulkStatusActionPanelProps {
  streams: StreamView[];
  selectedIds: string[];
  operator: string;
  signer?: TxSigner;
  /** Injectable per-stream executor for tests; defaults to stellar pause/resume. */
  executeFn?: (
    operator: string,
    streamId: string,
    action: BulkStatusAction,
  ) => Promise<void>;
  onApplied?: (streamIds: string[]) => void | Promise<void>;
  onClose?: () => void;
  /** Injectable clock/storage for tests. */
  now?: () => number;
  storage?: Storage | null;
}

function reasonLabel(code: BulkReasonCode): string {
  return BULK_REASON_LABELS[code] ?? code;
}

export default function BulkStatusActionPanel({
  streams,
  selectedIds,
  operator,
  signer,
  executeFn,
  onApplied,
  onClose,
  now = () => Math.floor(Date.now() / 1000),
  storage,
}: BulkStatusActionPanelProps) {
  const t = useT();
  const [action, setAction] = useState<BulkStatusAction>("pause");
  const [reasonCode, setReasonCode] = useState<BulkReasonCode>("leave");
  const [note, setNote] = useState("");
  const [complianceConfirmed, setComplianceConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [summary, setSummary] = useState<BulkExecutionSummary | null>(null);
  const [message, setMessage] = useState("");
  const [recordsVersion, setRecordsVersion] = useState(0);
  const busyRef = useRef(false);
  const progressRef = useRef<HTMLDivElement | null>(null);

  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  const records = useMemo<BulkActionRecord[]>(() => {
    void recordsVersion;
    if (!store) return [];
    return loadBulkActionRecords(store, operator);
  }, [store, operator, recordsVersion]);

  const pausedReasons = useMemo(() => latestPausedReasons(records), [records]);

  const inputs: BulkStreamInput[] = useMemo(
    () =>
      streams.map((stream) => ({
        id: stream.id,
        sender: stream.sender,
        recipient: stream.recipient,
        token: stream.token,
        status: stream.status,
        pausedReason: pausedReasons[stream.id],
      })),
    [streams, pausedReasons],
  );

  const plan = useMemo(
    () =>
      planBulkStatusAction({
        streams: inputs,
        selectedIds,
        action,
        reasonCode,
        note,
        operator,
      }),
    [inputs, selectedIds, action, reasonCode, note, operator],
  );

  async function runExecutor(streamId: string, streamAction: BulkStatusAction) {
    if (executeFn) {
      await executeFn(operator, streamId, streamAction);
      return;
    }
    if (!signer) throw new Error("Wallet signer required to pause or resume streams.");
    const stellar = await import("@/lib/stellar");
    if (streamAction === "pause") {
      await stellar.pauseStream(operator, streamId, signer);
    } else {
      await stellar.resumeStream(operator, streamId, signer);
    }
  }

  async function confirmExecute() {
    if (busyRef.current) return;
    if (!plan.canConfirm) return;
    if (plan.requiresComplianceConfirmation && !complianceConfirmed) return;
    busyRef.current = true;
    setBusy(true);
    setMessage("");
    setProgress({ done: 0, total: plan.items.length });
    try {
      const pass = await executeBulkStatusAction({
        plan,
        operator,
        executeFn: runExecutor,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      setSummary(pass);
      const at = now();
      try {
        if (store) {
          appendBulkActionRecords(store, operator, recordsFromSummary(pass, at, operator));
          setRecordsVersion((value) => value + 1);
        }
      } catch {
        setMessage("Action finished, but the off-chain reason record could not be saved in this browser.");
      }
      if (pass.succeeded.length > 0) {
        await onApplied?.([...pass.succeeded, ...pass.noops]);
      } else {
        await onApplied?.(pass.noops);
      }
      if (pass.failed.length > 0) {
        setMessage(
          `Batch finished with ${pass.succeeded.length} succeeded, ${pass.noops.length} no-op, ${pass.failed.length} failed. Failures are shown below and can be retried.`,
        );
      } else {
        setMessage(
          `Batch finished: ${pass.succeeded.length} succeeded, ${pass.noops.length} no-op.`,
        );
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      setProgress(null);
    }
  }

  async function retryFailed() {
    if (!summary || busyRef.current) return;
    const ids = failedStreamIds(summary);
    if (ids.length === 0) return;
    busyRef.current = true;
    setBusy(true);
    setMessage("");
    setProgress({ done: 0, total: ids.length });
    try {
      const retried = await executeBulkStatusAction({
        plan,
        operator,
        executeFn: runExecutor,
        onlyStreamIds: ids,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      const merged = mergeRetryResults(summary, retried);
      setSummary(merged);
      try {
        if (store) {
          appendBulkActionRecords(
            store,
            operator,
            recordsFromSummary(retried, now(), operator),
          );
          setRecordsVersion((value) => value + 1);
        }
      } catch {
        setMessage("Retry finished, but the off-chain reason record could not be saved in this browser.");
      }
      if (retried.succeeded.length > 0) await onApplied?.(retried.succeeded);
      setMessage(
        merged.failed.length > 0
          ? `Retry finished: ${merged.succeeded.length} total succeeded, ${merged.failed.length} still failed.`
          : `Retry finished: all ${merged.succeeded.length} succeeded.`,
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
      setProgress(null);
    }
  }

  const needsCompliance =
    plan.requiresComplianceConfirmation && !complianceConfirmed;
  const canConfirm = plan.canConfirm && !busy && !needsCompliance;

  return (
    <section className="card" aria-labelledby="bulk-status-heading">
      <h3 id="bulk-status-heading">{t("bulkStatus.title")}</h3>
      <p className="muted">{BULK_AUTHORITY_COPY}</p>
      <p className="muted">{BULK_ACCRUAL_COPY}</p>

      <div className="row">
        <label>
          {t("bulkStatus.action")}{" "}
          <select
            value={action}
            disabled={busy}
            onChange={(e) => {
              setAction(e.target.value as BulkStatusAction);
              setComplianceConfirmed(false);
            }}
          >
            <option value="pause">{t("bulkStatus.pause")}</option>
            <option value="resume">{t("bulkStatus.resume")}</option>
          </select>
        </label>
        <label>
          {t("bulkStatus.reasonCode")}{" "}
          <select
            value={reasonCode}
            disabled={busy}
            onChange={(e) => setReasonCode(e.target.value as BulkReasonCode)}
          >
            {BULK_REASON_CODES.map((code) => (
              <option key={code} value={code}>
                {reasonLabel(code)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("bulkStatus.noteOptional")}
          <input
            type="text"
            value={note}
            maxLength={280}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </div>
      {plan.reasonError && (
        <p className="err" role="alert">
          {plan.reasonError}
        </p>
      )}

      <h4>{t("bulkStatus.preview", { count: plan.items.length })}</h4>
      {plan.groupsByAsset.length > 0 && (
        <p className="muted">
          {t("bulkStatus.groupedBy")}{" "}
          {plan.groupsByAsset
            .map((group) => `${group.assetId}: ${group.streamIds.map((id) => `#${id}`).join(", ")}`)
            .join(" | ")}
        </p>
      )}
      <table>
        <caption className="sr-only">{t("bulkStatus.previewCaption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("bulkStatus.stream")}</th>
            <th scope="col">{t("bulkStatus.assetTeam")}</th>
            <th scope="col">{t("bulkStatus.currentState")}</th>
            <th scope="col">{t("bulkStatus.intendedTransition")}</th>
          </tr>
        </thead>
        <tbody>
          {plan.items.map((item) => (
            <tr key={item.streamId} data-testid={`bulk-preview-${item.streamId}`}>
              <td>#{item.streamId}</td>
              <td className="mono">
                {item.assetId}
                {item.department ? ` · ${item.department}` : ""}
              </td>
              <td>{item.currentStatus}</td>
              <td>{item.description}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {plan.requiresComplianceConfirmation && (
        <div role="alert">
          <p>
            {t("bulkStatus.complianceWarning")}
          </p>
          <label>
            <input
              type="checkbox"
              checked={complianceConfirmed}
              disabled={busy}
              onChange={(e) => setComplianceConfirmed(e.target.checked)}
            />{" "}
            {t("bulkStatus.complianceConfirm")}
          </label>
        </div>
      )}

      <div className="row">
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => void confirmExecute()}
        >
          {busy
            ? progress
              ? `Executing… ${progress.done}/${progress.total}`
              : "Executing…"
            : `Confirm ${action} (${plan.executableIds.length})`}
        </button>
        {onClose && (
          <button type="button" disabled={busy} onClick={onClose}>
            {t("bulkStatus.close")}
          </button>
        )}
      </div>

      {busy && progress && (
        <div
          ref={progressRef}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          aria-label={t("bulkStatus.progressAria")}
        >
          {t("bulkStatus.progress", { done: progress.done, total: progress.total })}
        </div>
      )}
      {message && <p role="status">{message}</p>}

      {summary && (
        <div>
          <h4>{t("bulkStatus.results")}</h4>
          <table>
            <caption className="sr-only">{t("bulkStatus.resultsCaption")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("bulkStatus.stream")}</th>
                <th scope="col">{t("bulkStatus.outcome")}</th>
                <th scope="col">{t("bulkStatus.details")}</th>
              </tr>
            </thead>
            <tbody>
              {summary.results.map((result) => (
                <tr key={result.streamId} data-testid={`bulk-result-${result.streamId}`}>
                  <td>#{result.streamId}</td>
                  <td>
                    {result.outcome === "succeeded"
                      ? "Succeeded"
                      : result.outcome === "noop"
                        ? "No-op (already in target state)"
                        : "Failed"}
                  </td>
                  <td>{result.error ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {summary.failed.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void retryFailed()}
            >
              {t("bulkStatus.retryFailed", { count: summary.failed.length })}
            </button>
          )}
        </div>
      )}

      <h4>{t("bulkStatus.historyTitle")}</h4>
      <p className="muted">
        {t("bulkStatus.historyNote")}
      </p>
      {records.length === 0 ? (
        <p className="muted">{t("bulkStatus.historyEmpty")}</p>
      ) : (
        <ul>
          {[...records].reverse().slice(0, 20).map((record) => (
            <li key={record.id}>
              {new Date(record.at * 1000).toISOString()} · #{record.streamId} ·{" "}
              {record.action} · {reasonLabel(record.reasonCode)}
              {record.note ? ` — ${record.note}` : ""} · {record.outcome}
              {record.error ? ` (${record.error})` : ""}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
