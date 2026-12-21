"use client";

/**
 * Screening review queue (#873).
 *
 * Operator-facing queue for reviewing flagged screening results and recording
 * a disposition (acknowledged / escalated / dismissed-with-note). It consumes
 * screening results through the typed interface in
 * `frontend/lib/compliance/screening.ts` (mock source in dev/tests; no live
 * provider integration).
 *
 * Hard behavioural boundaries, reflected in copy:
 *  - The queue records operator review only. It does not block or unblock
 *    streams, freeze funds, or make a legal/compliance determination.
 *  - StreamPay does not custody funds or collect KYC.
 *  - Disposition notes must not contain sensitive personal data.
 *
 * Persistence: dispositions are stored per wallet+network in localStorage
 * (see frontend/lib/compliance/dispositions.ts), mirroring the
 * frontend/lib/storage.ts scoping pattern.
 */

import { useCallback, useState } from "react";
import { useWallet } from "@/lib/wallet-context";
import { useT } from "@/lib/i18n/provider";
import { NETWORK_LABEL } from "@/lib/stellar";
import { sanitizeAddress } from "@/lib/privacy";
import {
  isMockScreeningEnabled,
  isStale,
  listScreeningResults,
  SCREENING_STALENESS_THRESHOLD_MS,
  type ScreeningDisposition,
  type ScreeningResult,
  type ScreeningStatus,
} from "@/lib/compliance/screening";
import {
  getDisposition,
  recordDisposition,
  removeDisposition,
} from "@/lib/compliance/dispositions";

const PAGE_SIZE = 10;

type StatusFilter = "all" | "clear" | "flagged" | "inconclusive";

function statusLabelKey(status: ScreeningStatus): "screening.statusClear" | "screening.statusFlagged" | "screening.statusInconclusive" {
  switch (status) {
    case "clear":
      return "screening.statusClear";
    case "flagged":
      return "screening.statusFlagged";
    case "inconclusive":
      return "screening.statusInconclusive";
  }
}

function statusColor(status: ScreeningStatus): string {
  switch (status) {
    case "clear":
      return "var(--success)";
    case "flagged":
      return "var(--danger)";
    case "inconclusive":
      return "var(--warning)";
  }
}

function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function buildDisposition(
  kind: ScreeningDisposition["kind"],
  note: string,
  recordedBy: string
): ScreeningDisposition {
  return {
    kind,
    ...(note ? { note } : {}),
    recordedAt: Date.now(),
    recordedBy,
  };
}

/** Latest screenedAt per subject, to mark the "current" result. */
function latestPerSubject(results: ScreeningResult[]): Map<string, number> {
  const latest = new Map<string, number>();
  for (const r of results) {
    const prev = latest.get(r.subject);
    if (prev === undefined || r.screenedAt > prev) latest.set(r.subject, r.screenedAt);
  }
  return latest;
}

/**
 * Derive the ordered review list from raw results plus dispositions.
 *
 * Ordering: flagged first, then inconclusive, then clear; oldest first within
 * each bucket ("oldest-flagged first").
 */
function deriveReviewItems(
  results: ScreeningResult[],
  dispositionMap: Record<string, ScreeningDisposition | undefined>
): {
  items: ScreeningResult[];
  needsReviewCount: number;
} {
  const items = [...results].sort((a, b) => {
    const rank = (s: ScreeningStatus) => (s === "flagged" ? 0 : s === "inconclusive" ? 1 : 2);
    const ra = rank(a.status);
    const rb = rank(b.status);
    if (ra !== rb) return ra - rb;
    return a.screenedAt - b.screenedAt;
  });

  const needsReviewCount = items.filter(
    (r) => (r.status === "flagged" || r.status === "inconclusive") && !dispositionMap[r.providerReferenceId]
  ).length;

  return { items, needsReviewCount };
}

export default function ScreeningReviewQueue() {
  const { address } = useWallet();
  const t = useT();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [hideClear, setHideClear] = useState(true);
  const [page, setPage] = useState(1);
  const [selectedProviderRef, setSelectedProviderRef] = useState<string | null>(null);
  const [dispositionNote, setDispositionNote] = useState("");
  const [toast, setToast] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [dispositionVersion, setDispositionVersion] = useState(0);
  const [now] = useState(() => Date.now());

  // Mock data is gated off in production builds so real users never see
  // fabricated sanctions flags.
  const mockEnabled = isMockScreeningEnabled();
  const rawResults = listScreeningResults();

  // Disposition map keyed by providerReferenceId (only when wallet connected).
  // Reading dispositionVersion ensures updates/clears trigger a fresh read.
  const dispositionMap: Record<string, ScreeningDisposition | undefined> = {};
  if (dispositionVersion >= 0 && address) {
    for (const r of rawResults) {
      dispositionMap[r.providerReferenceId] = getDisposition(address, r.providerReferenceId);
    }
  }

  const { items, needsReviewCount } = deriveReviewItems(rawResults, dispositionMap);

  // Filtering.
  const filtered = items.filter((r) => {
    if (statusFilter !== "all" && r.status !== statusFilter) return false;
    if (hideClear && r.status === "clear") return false;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const latest = latestPerSubject(rawResults);
  const selected = paged.find((r) => r.providerReferenceId === selectedProviderRef) ?? paged[0] ?? null;
  const selectedDisposition = selected ? dispositionMap[selected.providerReferenceId] : undefined;

  const selectResult = (result: ScreeningResult) => {
    setSelectedProviderRef(result.providerReferenceId);
    setDispositionNote(dispositionMap[result.providerReferenceId]?.note ?? "");
  };

  const onRecordDisposition = (kind: ScreeningDisposition["kind"]) => {
    if (!selected || !address) return;
    const trimmedNote = dispositionNote.trim();
    const existing = dispositionMap[selected.providerReferenceId];
    recordDisposition(
      address,
      selected.providerReferenceId,
      buildDisposition(kind, trimmedNote, address)
    );
    setDispositionVersion((v) => v + 1);
    setSelectedProviderRef(selected.providerReferenceId);
    setDispositionNote(trimmedNote);
    const subjectLabel = sanitizeAddress(selected.subject);
    const message = existing
      ? existing.kind !== kind
        ? `Disposition updated from "${existing.kind}" to "${kind}" for ${subjectLabel}.`
        : `Disposition "${kind}" updated for ${subjectLabel}.`
      : `Disposition "${kind}" recorded for ${subjectLabel}.`;
    setToast({ kind: "success", message });
  };

  const onClearDisposition = () => {
    if (!selected || !address) return;
    if (!dispositionMap[selected.providerReferenceId]) return;
    removeDisposition(address, selected.providerReferenceId);
    setDispositionVersion((v) => v + 1);
    setDispositionNote("");
    setToast({
      kind: "success",
      message: `Disposition cleared for ${sanitizeAddress(selected.subject)}.`,
    });
  };

  const clearToast = useCallback(() => setToast(null), []);

  // Empty / source-unavailable states.
  const sourceUnavailable = !mockEnabled || rawResults.length === 0;
  const queueEmpty = filtered.length === 0 && !sourceUnavailable;

  if (!address) {
    return (
      <section className="wrap" aria-label={t("screening.title")}>
        <h2>{t("screening.title")}</h2>
        <p className="muted">{t("screening.connectPrompt")}</p>
        <p className="muted">{t("screening.boundaryShort")}</p>
      </section>
    );
  }

  return (
    <section className="wrap" aria-label={t("screening.title")}>
      <h2>{t("screening.title")}</h2>
      <p className="muted">
        {t("screening.intro", { address: sanitizeAddress(address), network: NETWORK_LABEL })}
      </p>

      {mockEnabled && !sourceUnavailable && (
        <div
          className="muted"
          role="note"
          style={{
            fontSize: 12,
            padding: "6px 10px",
            marginBottom: 12,
            border: "1px solid var(--border)",
            borderRadius: 4,
            background: "var(--muted-bg)",
          }}
        >
          {t("screening.mockNotice")}
        </div>
      )}

      {toast && (
        <div
          className="status-ok"
          role="status"
          aria-live="polite"
          style={{ marginBottom: 12, padding: 8, borderRadius: 4 }}
        >
          {toast.message}
          <button
            type="button"
            onClick={clearToast}
            style={{ marginLeft: 12, background: "none", border: "none", cursor: "pointer" }}
          >
            {t("screening.dismissToast")}
          </button>
        </div>
      )}

      <div className="filter-controls" style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <label style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6 }}>
          {t("screening.filterStatus")}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            style={{ marginLeft: 6 }}
          >
            <option value="all">{t("screening.statusAll")}</option>
            <option value="flagged">{t("screening.statusFlagged")}</option>
            <option value="inconclusive">{t("screening.statusInconclusive")}</option>
            <option value="clear">{t("screening.statusClear")}</option>
          </select>
        </label>
        <label style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            data-testid="hide-clear-checkbox"
            checked={hideClear}
            onChange={(e) => setHideClear(e.target.checked)}
          />{" "}
          {t("screening.hideClear")}
        </label>
        <span
          className="muted"
          style={{ fontSize: 12, marginLeft: 12 }}
        >
          {t("screening.needingReview", { count: needsReviewCount })}
        </span>
      </div>

      {sourceUnavailable ? (
        <div className="status-error" style={{ padding: 16, borderRadius: 4, marginBottom: 12 }}>
          <p>{t("screening.sourceUnavailableTitle")}</p>
          <p className="muted">{t("screening.sourceUnavailableBody")}</p>
        </div>
      ) : queueEmpty ? (
        <div className="status-ok" style={{ padding: 16, borderRadius: 4, marginBottom: 12 }}>
          <p>{t("screening.emptyFilter")}</p>
        </div>
      ) : (
        <>
          <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: 12 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--border)" }}>
                <th style={{ padding: 8, fontSize: 12 }}>{t("screening.colSubject")}</th>
                <th style={{ padding: 8, fontSize: 12 }}>{t("governance.status")}</th>
                <th style={{ padding: 8, fontSize: 12 }}>{t("screening.colReasonCodes")}</th>
                <th style={{ padding: 8, fontSize: 12 }}>{t("screening.colScreenedAt")}</th>
                <th style={{ padding: 8, fontSize: 12 }}></th>
              </tr>
            </thead>
            <tbody>
              {paged.map((r) => {
                const disposition = dispositionMap[r.providerReferenceId];
                const stale = isStale(r.screenedAt, now);
                const isCurrent = latest.get(r.subject) === r.screenedAt;
                const href = `https://stellar.expert/explorer/${NETWORK_LABEL}/account/${r.subject}`;
                return (
                  <tr
                    key={r.providerReferenceId}
                    style={{
                      borderBottom: "1px solid var(--border)",
                      background: disposition ? "var(--muted-bg)" : "transparent",
                    }}
                  >
                    <td style={{ padding: 8 }}>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>{sanitizeAddress(r.subject)}</div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>
                        {!isCurrent ? t("screening.history") : t("screening.current")}
                        {stale && ` · ${t("screening.stale")}`}
                      </div>
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ fontSize: 11, color: "var(--accent)", marginLeft: 6 }}
                      >
                        {t("screening.explorerShort")}
                      </a>
                    </td>
                    <td style={{ padding: 8 }}>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          color: statusColor(r.status),
                          border: `1px solid ${statusColor(r.status)}`,
                          padding: "2px 6px",
                          borderRadius: 10,
                          textTransform: "uppercase",
                        }}
                      >
                        {t(statusLabelKey(r.status))}
                      </span>
                    </td>
                    <td style={{ padding: 8, fontSize: 12 }}>
                      {r.reasonCodes.length > 0 ? (
                        r.reasonCodes.map((code) => (
                          <span
                            key={code}
                            style={{
                              fontSize: 11,
                              border: "1px solid var(--border)",
                              padding: "1px 5px",
                              borderRadius: 8,
                              marginRight: 4,
                              display: "inline-block",
                              marginBottom: 2,
                            }}
                          >
                            {code}
                          </span>
                        ))
                      ) : (
                        <span className="muted" style={{ fontSize: 11 }}>
                          —
                        </span>
                      )}
                    </td>
                    <td style={{ padding: 8, fontSize: 12 }}>{formatTimestamp(r.screenedAt)}</td>
                    <td style={{ padding: 8 }}>
                      <button
                        type="button"
                        onClick={() => selectResult(r)}
                        style={{
                          background: "none",
                          border: "none",
                          color: "var(--accent)",
                          cursor: "pointer",
                          fontSize: 12,
                          textDecoration: "underline",
                        }}
                      >
                        {t("screening.reviewAction")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, color: "var(--muted)", marginBottom: 12 }}>
            <span>
              {t("screening.pagination", {
                page: safePage,
                totalPages,
                count: filtered.length,
              })}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                disabled={safePage === 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                ←
              </button>
              <button
                type="button"
                disabled={safePage === totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                →
              </button>
            </div>
          </div>

          {selected && (
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 16,
                marginTop: 12,
                background: "var(--panel-bg)",
              }}
            >
              <h3 style={{ marginTop: 0, fontSize: 16 }}>{t("screening.detailHeading")}</h3>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <tbody>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("screening.colSubject")}</td>
                    <td style={{ padding: 6 }}>
                      <div style={{ fontWeight: 600 }}>{sanitizeAddress(selected.subject)}</div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>{selected.subject}</div>
                      <a
                        href={`https://stellar.expert/explorer/${NETWORK_LABEL}/account/${selected.subject}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ fontSize: 11, color: "var(--accent)", marginTop: 4, display: "inline-block" }}
                      >
                        {t("screening.openExplorer")}
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("governance.status")}</td>
                    <td style={{ padding: 6, fontSize: 13, fontWeight: 600, color: statusColor(selected.status) }}>
                      {t(statusLabelKey(selected.status))}
                      {isStale(selected.screenedAt, now) ? ` ${t("screening.staleSuffix")}` : ""}
                    </td>
                  </tr>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("screening.colReasonCodes")}</td>
                    <td style={{ padding: 6, fontSize: 13 }}>
                      {selected.reasonCodes.length > 0 ? (
                        selected.reasonCodes.map((code) => (
                          <span
                            key={code}
                            style={{
                              fontSize: 11,
                              border: "1px solid var(--border)",
                              padding: "1px 5px",
                              borderRadius: 8,
                              marginRight: 4,
                              display: "inline-block",
                              marginBottom: 2,
                            }}
                          >
                            {code}
                          </span>
                        ))
                      ) : (
                        <span className="muted" style={{ fontSize: 11 }}>
                          {t("screening.noReasonCodes")}
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("screening.colScreenedAt")}</td>
                    <td style={{ padding: 6, fontSize: 13 }}>{formatTimestamp(selected.screenedAt)}</td>
                  </tr>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("screening.providerRef")}</td>
                    <td style={{ padding: 6, fontSize: 13 }}>{selected.providerReferenceId}</td>
                  </tr>
                  <tr>
                    <td style={{ width: 150, padding: 6, verticalAlign: "top", fontSize: 12 }}>{t("screening.existingDisposition")}</td>
                    <td style={{ padding: 6, fontSize: 13 }}>
                      {selectedDisposition ? (
                        <>
                          {t("screening.dispositionRecordedAt", {
                            kind: selectedDisposition.kind,
                            time: formatTimestamp(selectedDisposition.recordedAt),
                          })}
                          {selectedDisposition.note && (
                            <div style={{ marginTop: 4, fontSize: 12 }}>
                              {t("screening.notePrefix", { note: selectedDisposition.note })}
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="muted">{t("screening.awaitingReview")}</span>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>

              <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
                <h4 style={{ margin: "0 0 8px 0", fontSize: 14 }}>
                  {selectedDisposition ? t("screening.updateHeading") : t("screening.recordHeading")}
                </h4>
                <p className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                  {t("screening.dispositionDisclaimer")}
                </p>
                {selectedDisposition && (
                  <p className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                    {t("screening.currentDispositionNote", { kind: selectedDisposition.kind })}
                  </p>
                )}
                <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    aria-pressed={selectedDisposition?.kind === "acknowledged"}
                    onClick={() => onRecordDisposition("acknowledged")}
                    style={{
                      cursor: "pointer",
                      fontWeight: selectedDisposition?.kind === "acknowledged" ? 700 : 400,
                    }}
                  >
                    {t("screening.actionAcknowledged")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={selectedDisposition?.kind === "escalated"}
                    onClick={() => onRecordDisposition("escalated")}
                    style={{
                      cursor: "pointer",
                      fontWeight: selectedDisposition?.kind === "escalated" ? 700 : 400,
                    }}
                  >
                    {t("screening.actionEscalated")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={selectedDisposition?.kind === "dismissed"}
                    onClick={() => onRecordDisposition("dismissed")}
                    style={{
                      cursor: "pointer",
                      fontWeight: selectedDisposition?.kind === "dismissed" ? 700 : 400,
                    }}
                  >
                    {t("screening.actionDismissed")}
                  </button>
                  {selectedDisposition && (
                    <button
                      type="button"
                      onClick={onClearDisposition}
                      style={{ cursor: "pointer", marginLeft: "auto" }}
                    >
                      {t("screening.clearDisposition")}
                    </button>
                  )}
                </div>
                <label style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                  {t("screening.optionalNote")}
                </label>
                <textarea
                  value={dispositionNote}
                  onChange={(e) => setDispositionNote(e.target.value)}
                  rows={2}
                  style={{ width: "100%", fontSize: 12 }}
                  placeholder={t("screening.notePlaceholder")}
                />
              </div>
            </div>
          )}
        </>
      )}

      <p className="muted" style={{ fontSize: 11, marginTop: 16 }}>
        {t("screening.footerNote", {
          days: Math.round(SCREENING_STALENESS_THRESHOLD_MS / (24 * 60 * 60 * 1000)),
        })}
      </p>
    </section>
  );
}
