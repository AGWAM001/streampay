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

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  fetchExtendedAssetMeta,
  getCachedExtendedAssetMeta,
  type ExtendedAssetMeta,
  type TrustlineStatus,
} from "@/lib/asset-meta";
import { NETWORK_LABEL } from "@/lib/stellar";
import { useT } from "@/lib/i18n/provider";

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
  const t = useT();
  // Fetched metadata is keyed by the token/account it was fetched for, so a
  // prop change derives loading/cached state during render instead of
  // synchronously resetting state in an effect.
  const fetchKey = token ? `${NETWORK_LABEL}:${token}:${connectedAccount ?? ""}` : null;
  const [fetched, setFetched] = useState<{
    key: string;
    meta: ExtendedAssetMeta | null;
  } | null>(null);
  const { copy, copiedLabel } = useCopyToClipboard();
  const headingId = useId();

  const cached = useMemo(
    () => (token ? getCachedExtendedAssetMeta(token, connectedAccount) : null),
    [token, connectedAccount],
  );
  const meta = cached ?? (fetched?.key === fetchKey ? fetched.meta : null);
  const loading = Boolean(token) && !cached && fetched?.key !== fetchKey;

  useEffect(() => {
    if (!token || !fetchKey || cached) return;
    let active = true;
    fetchExtendedAssetMeta(token, connectedAccount)
      .then((m) => { if (active) setFetched({ key: fetchKey, meta: m }); })
      .catch(() => { if (active) setFetched({ key: fetchKey, meta: null }); });
    return () => { active = false; };
  }, [token, connectedAccount, fetchKey, cached]);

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
        aria-label={t("assetMeta.loadingAria")}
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
          {t("assetMeta.identity")}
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
        aria-label={t("assetMeta.unverifiedAria")}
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
          {t("assetMeta.unverified")}
        </span>
        <p style={{ margin: "4px 0 0", fontSize: "0.8rem", color: "var(--status-warning)" }}>
          {t("assetMeta.unresolved")}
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
          <MetaRow label={t("assetMeta.code")} value={meta.code} />

          {/* Decimals */}
          <MetaRow label={t("assetMeta.decimals")} value={meta.decimals} />

          {/* Contract ID */}
          <MetaRow
            label={t("assetMeta.contract")}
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
              label={t("assetMeta.issuer")}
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
              label={t("assetMeta.homeDomain")}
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
                      aria-label={t("assetMeta.informationalAria")}
                      title={t("assetMeta.informationalTitle")}
                    >
                      {t("assetMeta.informational")}
                    </span>
                  </span>
                ) : (
                  <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                    {t("assetMeta.unknown")}
                  </span>
                )
              }
            />
          )}

          {/* Soroban-native explanation */}
          {isSorobanNative && !meta.issuer && (
            <MetaRow
              label={t("assetMeta.issuer")}
              value={
                <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                  {t("assetMeta.pureSorobanIssuer")}
                </span>
              }
            />
          )}

          {/* Native XLM explanation */}
          {isNative && (
            <MetaRow
              label={t("assetMeta.issuer")}
              value={
                <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                  {t("assetMeta.nativeIssuer")}
                </span>
              }
            />
          )}

          {/* Trustline status (not shown for native XLM) */}
          {!isNative && (
            <MetaRow
              label={t("assetMeta.trustline")}
              value={
                connectedAccount ? (
                  <TrustlineBadge status={meta.trustlineStatus} />
                ) : (
                  <span style={{ color: "var(--muted)", fontSize: "0.78rem" }}>
                    {t("assetMeta.connectTrustline")}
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
                {t("assetMeta.pureSorobanTrustline")}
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
          {t("assetMeta.partiallyUnresolved")}
        </p>
      )}
    </div>
  );
}
