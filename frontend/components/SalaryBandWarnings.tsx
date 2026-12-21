"use client";

import { useId } from "react";
import {
  formatBandWarningText,
  type BandCheckResult,
} from "@/lib/stream-validation";

export interface BandCheckRow {
  /** Optional row label (e.g. batch row number and recipient). */
  label?: string;
  check: BandCheckResult;
}

/**
 * Shows salary-band warnings and asset-mismatch notes. Out-of-band rows need
 * an explicit checkbox acknowledgement before the form may submit.
 */
export default function SalaryBandWarnings({
  rows,
  acknowledged,
  onAcknowledgeChange,
}: {
  rows: BandCheckRow[];
  acknowledged: boolean;
  onAcknowledgeChange: (acknowledged: boolean) => void;
}) {
  const id = useId();
  const warnings = rows.filter(
    (row): row is { label?: string; check: Extract<BandCheckResult, { status: "out_of_band" }> } =>
      row.check.status === "out_of_band"
  );
  const notes = rows.filter(
    (row): row is { label?: string; check: Extract<BandCheckResult, { status: "asset_mismatch" }> } =>
      row.check.status === "asset_mismatch"
  );
  if (warnings.length === 0 && notes.length === 0) return null;

  const checkboxId = `${id}-ack`;
  const titleId = `${id}-title`;

  return (
    <div
      role="alert"
      aria-labelledby={titleId}
      style={{
        border: "1px solid var(--status-warning-border)",
        background: "var(--status-warning-subtle)",
        borderRadius: "8px",
        padding: "12px 16px",
        margin: "14px 0",
        fontSize: "0.9rem",
      }}
    >
      <div id={titleId} style={{ fontWeight: 700, marginBottom: "6px" }}>
        // i18n-ignore: salary-band guardrail UI
        Salary-band warning
      </div>
      {warnings.length > 0 && (
        <ul style={{ margin: "0 0 8px", paddingLeft: "18px" }}>
          {warnings.map((row, index) => (
            <li key={`${row.check.band.id}-${index}`} style={{ marginBottom: "4px" }}>
              {row.label && <strong>{row.label}: </strong>}
              {formatBandWarningText(row.check)}
            </li>
          ))}
        </ul>
      )}
      {notes.map((row, index) => (
        <p key={`note-${index}`} className="muted" style={{ margin: "4px 0", fontSize: "0.85rem" }}>
          {row.label && <strong>{row.label}: </strong>}
          {row.check.note}
        </p>
      ))}
      {warnings.length > 0 && (
        <label htmlFor={checkboxId} style={{ display: "flex", gap: "8px", alignItems: "flex-start" }}>
          <input
            id={checkboxId}
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => onAcknowledgeChange(e.target.checked)}
            style={{ marginTop: "3px" }}
          />
          <span>
            // i18n-ignore: salary-band guardrail UI
            I understand the entered rate is outside the configured salary band and
            want to continue anyway.
          </span>
        </label>
      )}
    </div>
  );
}
