"use client";

/**
 * AssetMetaCard — issue #864
 *
 * A compact, read-only card that shows asset identity before a stream is
 * signed. Covers every required state:
 *
 *   • native XLM — simplified view, no issuer/trustline fields
 *   • classic asset (SAC) — issuer, home domain, trustline status
 *   • pure Soroban token — explains no-issuer/no-trustline concept
 *   • unverified — metadata resolution failed; card renders as unverified
 *   • loading — skeleton placeholders, non-blocking
 *
 * The card is purely presentational and read-only: it never creates a
 * trustline or makes any mutating call.
 */

import { useEffect, useId, useRef, useState } from "react";
import {
  fetchExtendedAssetMeta,
  getCachedExtendedAssetMeta,
  type ExtendedAssetMeta,
  type TrustlineStatus,
} from "@/lib/asset-meta";
import { isNativeXlm, NETWORK_LABEL } from "@/lib/stellar";

// ---------------------------------------------------------------------------
// Copy-to-clipboard helper
// ---------------------------------------------------------------------------

function useCopyToClipboard(): {
  copy: (text: string, label: string) => void;
  copiedLabel: string | null;
} {
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function copy(text: string, label: string) {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopiedLabel(label);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedLabel(null), 2000);
    }).catch(() => {/* clipboard denied — silent */});
  }

  return { copy, copiedLabel };
}

// ---------------------------------------------------------------------------
// Trustline badge
// ---------------------------------------------------------------------------

const TRUSTLINE_LABEL: Record<TrustlineStatus, string> = {
  authorized: "Trustline: authorized",
  exists: "Trustline: exists (not yet authorized)",
  none: "No trustline — account cannot receive this asset",
  unknown: "Trustline: unknown",
};

const TRUSTLINE_COLOR: Record<TrustlineStatus, string> = {
  authorized: "var(--status-success)",
  exists: "var(--status-warning)",
  none: "var(--status-danger)",
  unknown: "var(--muted)",
};

const TRUSTLINE_ICON: Record<TrustlineStatus, string> = {
  authorized: "✓",
  exists: "⚠",
  none: "✗",
  unknown: "?",
};

function TrustlineBadge({ status }: { status: TrustlineStatus }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "0.3em",
        fontSize: "0.8rem",
        color: TRUSTLINE_COLOR[status],
        fontWeight: 600,
      }}
      title={TRUSTLINE_LABEL[status]}
      aria-label={TRUSTLINE_LABEL[status]}
    >
      <span aria-hidden="true">{TRUSTLINE_ICON[status]}</span>
      <span>
        {status === "authorized" && "Authorized"}
        {status === "exists" && "Not authorized"}
        {status === "none" && "No trustline"}
        {status === "unknown" && "Unknown"}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Field row
// ---------------------------------------------------------------------------

function MetaRow({
  label,
  value,
  mono = false,
  truncate = false,
  copyValue,
  copiedLabel,
  onCopy,
  copyId,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  truncate?: boolean;
  copyValue?: string;
  copiedLabel?: string | null;
  onCopy?: (text: string, id: string) => void;
  copyId?: string;
}) {
  const copied = copyId && copiedLabel === copyId;
  return (
    <tr>
      <th
        scope="row"
        style={{
          fontWeight: 400,
          fontSize: "0.75rem",
          textTransform: "uppercase",
          letterSpacing: "0.07em",
          color: "var(--muted)",
          paddingRight: "1rem",
          whiteSpace: "nowrap",
          verticalAlign: "top",
          paddingTop: "0.4rem",
          paddingBottom: "0.4rem",
        }}
      >
        {label}
      </th>
      <td
        style={{
          fontFamily: mono ? "var(--font-mono, monospace)" : undefined,
          fontSize: "0.82rem",
          wordBreak: truncate ? "break-all" : undefined,
          verticalAlign: "top",
          paddingTop: "0.4rem",
          paddingBottom: "0.4rem",
        }}
      >
        {value}
        {copyValue && onCopy && copyId && (
          <button
            type="button"
            aria-label={copied ? "Copied!" : `Copy ${label}`}
            onClick={() => onCopy(copyValue, copyId)}
            style={{
              marginLeft: "0.4em",
              background: "none",
              border: "none",
              cursor: "pointer",
              padding: "0 0.2em",
              fontSize: "0.75rem",
              color: copied ? "var(--status-success)" : "var(--muted)",
              verticalAlign: "middle",
            }}
          >
            {copied ? "✓" : "⎘"}
          </button>
        )}
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Skeleton placeholder
// ---------------------------------------------------------------------------

function SkeletonRow() {
  return (
    <tr aria-hidden="true">
      <td colSpan={2}>
        <div
          style={{
            height: "0.8rem",
            background: "var(--line)",
            borderRadius: "4px",
            marginBottom: "0.5rem",
            opacity: 0.5,
            width: "60%",
          }}
        />
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export interface AssetMetaCardProps {
  /**
   * Token contract id (C…) or the "native" sentinel / native XLM SAC address.
   * When empty or undefined the card renders nothing.
   */
  token: string | undefined;
  /**
   * The connected wallet address. Used to look up trustline status.
   * When absent the trustline row shows "unknown".
   */
  connectedAccount?: string;
  /** Whether to render a compact inline variant (default: false = full card). */
  compact?: boolean;
}

export default function AssetMetaCard({
  token,
  connectedAccount,
  compact = false,
}: AssetMetaCardProps) {
  const [meta, setMeta] = useState<ExtendedAssetMeta | null>(() => {
    if (!token) return null;
    return getCachedExtendedAssetMeta(token, connectedAccount);
  });
  const [loading, setLoading] = useState(!meta && Boolean(token));
  const { copy, copiedLabel } = useCopyToClipboard();
  const headingId = useId();

  useEffect(() => {
    if (!token) {
      setMeta(null);
      setLoading(false);
      return;
    }

    // Check cache first (synchronous)
    const cached = getCachedExtendedAssetMeta(token, connectedAccount);
    if (cached) {
      setMeta(cached);
      setLoading(false);
      return;
    }

    setLoading(true);
    let active = true;
    fetchExtendedAssetMeta(token, connectedAccount)
      .then((m) => { if (active) { setMeta(m); setLoading(false); } })
      .catch(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token, connectedAccount, NETWORK_LABEL]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!token) return null;

  const cardStyle: React.CSSProperties = compact
    ? {
        background: "var(--surface-subtle)",
        border: "1px solid var(--line)",
        borderRadius: "8px",
        padding: "10px 14px",
        marginTop: "8px",
        marginBottom: "8px",
        fontSize: "0.85rem",
      }
    : {
        background: "var(--panel)",
        border: "1px solid var(--line)",
        borderRadius: "12px",
        padding: "14px 18px",
        marginTop: "12px",
        marginBottom: "12px",
      };

  // --- Loading skeleton ---
  if (loading) {
    return (
      <div
        style={cardStyle}
        role="status"
        aria-label="Loading asset metadata"
        aria-live="polite"
        aria-busy="true"
      >
        <div
          style={{
            fontSize: "0.7rem",
            fontWeight: 700,
            color: "var(--muted)",
            textTransform: "uppercase",
            letterSpacing: "0.07em",
            marginBottom: "10px",
          }}
        >
          Asset Identity
        </div>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <tbody>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </tbody>
        </table>
      </div>
    );
  }

  // --- Failed resolution ---
  if (!meta) {
    return (
      <div
        style={{
          ...cardStyle,
          borderColor: "var(--status-warning-border)",
          background: "var(--status-warning-subtle)",
        }}
        role="note"
        aria-label="Asset identity unverified"
      >
        <span
          style={{
            fontSize: "0.75rem",
            fontWeight: 700,
            color: "var(--status-warning)",
            textTransform: "uppercase",
            letterSpacing: "0.07em",
          }}
        >
          ⚠ Asset identity unverified
        </span>
        <p style={{ margin: "4px 0 0", fontSize: "0.8rem", color: "var(--status-warning)" }}>
          Metadata could not be resolved. Verify the contract address before signing.
        </p>
      </div>
    );
  }

  const isNative = meta.kind === "native";
  const isSorobanNative = meta.kind === "soroban-native";
  const unverified = !meta.verified;

  // Header badge colour
  const headerColor = unverified
    ? "var(--status-warning)"
    : isNative
    ? "var(--accent-secondary)"
    : "var(--accent-primary)";

  // Truncate issuer for display: first 8 + ellipsis + last 8
  function truncateAddress(addr: string): string {
    if (addr.length <= 20) return addr;
    return `${addr.slice(0, 8)}…${addr.slice(-8)}`;
  }

  return (
    <div
      style={{
        ...cardStyle,
        borderColor: unverified ? "var(--status-warning-border)" : "var(--line)",
        background: unverified ? "var(--status-warning-subtle)" : cardStyle.background,
      }}
      role="region"
      aria-labelledby={headingId}
    >
      {/* Header */}
      <div
        id={headingId}
        style={{
          fontSize: "0.7rem",
          fontWeight: 700,
          color: headerColor,
          textTransform: "uppercase",
          letterSpacing: "0.07em",
          marginBottom: "10px",
          display: "flex",
          alignItems: "center",
          gap: "0.4em",
        }}
      >
        <span aria-hidden="true">{unverified ? "⚠" : isNative ? "⬡" : "◈"}</span>
        <span>
          {unverified
            ? "Asset identity unverified"
            : isNative
            ? "Native XLM"
            : isSorobanNative
            ? `Soroban token — ${meta.code}`
            : `Classic asset — ${meta.code}`}
        </span>
      </div>

      <table
        style={{ borderCollapse: "collapse", width: "100%" }}
        aria-label={`Asset metadata for ${meta.code}`}
      >
        <tbody>
          {/* Code */}
          <MetaRow label="Code" value={meta.code} />

          {/* Decimals */}
          <MetaRow label="Decimals" value={meta.decimals} />

          {/* Contract ID */}
          <MetaRow
            label="Contract"
            value={
              <span className="mono" style={{ fontSize: "0.78rem", wordBreak: "break-all" }}>
                {meta.contractId}
              </span>
            }
            copyValue={meta.contractId}
            copyId="contractId"
            copiedLabel={copiedLabel}
            onCopy={copy}
          />

          {/* Issuer (classic assets only) */}
          {meta.issuer && (
            <MetaRow
              label="Issuer"
              value={
                <span
                  className="mono"
                  style={{ fontSize: "0.78rem" }}
                  title={meta.issuer}
                  aria-label={`Issuer address: ${meta.issuer}`}
                >
                  {truncateAddress(meta.issuer)}
                </span>
              }
              copyValue={meta.issuer}
              copyId="issuer"
              copiedLabel={copiedLabel}
              onCopy={copy}
            />
          )}

          {/* Home domain (classic assets, informational only) */}
          {meta.issuer && (
            <MetaRow
              label="Home domain"
              value={
                meta.homeDomain ? (
                  <span style={{ fontSize: "0.82rem" }}>
                    {meta.homeDomain}
                    <span
                      style={{
                        marginLeft: "0.4em",
                        fontSize: "0.72rem",
                        color: "var(--muted)",
                      }}
                      aria-label="(informational only — not an endorsement)"
                      title="Informational only — verify this domain independently before trusting"
                    >
                      (informational)
                    </span>
                  </span>
                ) : (
                  <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                    Unknown
                  </span>
                )
              }
            />
          )}

          {/* Soroban-native explanation */}
          {isSorobanNative && !meta.issuer && (
            <MetaRow
              label="Issuer"
              value={
                <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                  None — pure Soroban token (no classic Stellar asset)
                </span>
              }
            />
          )}

          {/* Native XLM explanation */}
          {isNative && (
            <MetaRow
              label="Issuer"
              value={
                <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                  Native XLM — no issuer
                </span>
              }
            />
          )}

          {/* Trustline status (not shown for native XLM) */}
          {!isNative && (
            <MetaRow
              label="Trustline"
              value={
                connectedAccount ? (
                  <TrustlineBadge status={meta.trustlineStatus} />
                ) : (
                  <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                    Connect wallet to check trustline
                  </span>
                )
              }
            />
          )}

          {/* Soroban-native trustline note */}
          {isSorobanNative && connectedAccount && (
            <tr>
              <td
                colSpan={2}
                style={{
                  fontSize: "0.75rem",
                  color: "var(--muted)",
                  paddingTop: "0.2rem",
                  paddingBottom: "0.4rem",
                }}
              >
                Pure Soroban tokens have no classic Stellar trustline concept.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {/* Unverified warning */}
      {unverified && (
        <p
          style={{
            margin: "8px 0 0",
            fontSize: "0.78rem",
            color: "var(--status-warning)",
          }}
          role="alert"
        >
          Metadata could not be fully resolved. Verify the contract address
          and issuer before signing.
        </p>
      )}
    </div>
  );
}
