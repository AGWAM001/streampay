"use client";

/**
 * Strictly read-only public stream view (issue #906).
 *
 * Deliberately imports NO wallet context, NO signing helpers, NO address-book
 * or draft storage, and renders NO connect-wallet / claim / cancel / top-up
 * controls. Anyone with a link can inspect live stream accrual and final
 * settlement states safely without connecting a wallet.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/provider";
import { formatAmount } from "@/lib/format";
import { networkDisplayName } from "@/lib/network";
import { copyText } from "@/lib/share";
import {
  computePublicStreamMetrics,
  isTerminalStreamStatus,
  truncateAddress,
  type PublicStreamNetwork,
} from "@/lib/stream-share";
import type { StreamView } from "@/lib/stream-types";
import { usePrefersReducedMotion } from "@/lib/use-prefers-reduced-motion";

export interface PublicAssetDisplay {
  code: string;
  decimals: number;
}

export type PublicStreamViewState =
  | {
      kind: "ok";
      network: PublicStreamNetwork;
      stream: StreamView;
      initialAvailable?: string;
      assetMeta?: PublicAssetDisplay | null;
      /** Optional deterministic clock override for testing. */
      initialNowSeconds?: number;
    }
  | { kind: "malformed"; rawRef: string }
  | { kind: "not-found"; streamId: string; network: PublicStreamNetwork }
  | {
      kind: "archived";
      streamId: string;
      network: PublicStreamNetwork;
      reason?: string;
    }
  | {
      kind: "wrong-network";
      streamId: string;
      linkNetwork: PublicStreamNetwork;
      appNetwork: PublicStreamNetwork;
      contractMismatch?: boolean;
    }
  | {
      kind: "unavailable";
      streamId: string;
      network: PublicStreamNetwork;
      reason?: string;
    };

function formatUnits(value: bigint, assetMeta?: PublicAssetDisplay | null): string {
  if (assetMeta) {
    return `${formatAmount(value, assetMeta.decimals)} ${assetMeta.code}`;
  }
  return value.toString();
}

function formatUtcTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function CopyableAddress({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  async function onCopy() {
    const ok = await copyText(value);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <code className="mono" title={value}>
        {truncateAddress(value)}
      </code>
      <button
        type="button"
        className="copy-btn"
        onClick={() => void onCopy()}
        aria-label={t("publicShare.copyAddressAria", { label })}
        style={{ padding: "2px 8px", fontSize: 12 }}
      >
        {copied ? t("publicShare.copiedAddress") : t("publicShare.copyAddress")}
      </button>
    </span>
  );
}

export default function PublicStreamView({
  state,
}: {
  state: PublicStreamViewState;
}) {
  const t = useT();
  const reducedMotion = usePrefersReducedMotion();

  const [nowSeconds, setNowSeconds] = useState<number>(() =>
    state.kind === "ok" && typeof state.initialNowSeconds === "number"
      ? state.initialNowSeconds
      : Math.floor(Date.now() / 1000)
  );

  const shouldTick =
    state.kind === "ok" &&
    !isTerminalStreamStatus(state.stream.status) &&
    !reducedMotion;

  useEffect(() => {
    if (!shouldTick) return;
    const timer = window.setInterval(() => {
      setNowSeconds(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [shouldTick]);

  if (state.kind === "malformed") {
    return (
      <main className="wrap">
        <section className="card" role="status" data-public-state="malformed">
          <h1>{t("publicShare.malformedTitle")}</h1>
          <p className="muted">
            {t("publicShare.malformedBody", { ref: state.rawRef })}
          </p>
          <p style={{ marginTop: 16 }}>
            <Link href="/">{t("publicShare.backHome")}</Link>
          </p>
        </section>
      </main>
    );
  }

  if (state.kind === "not-found") {
    return (
      <main className="wrap">
        <section className="card" role="status" data-public-state="not-found">
          <div style={{ marginBottom: 8 }}>
            <span className={`network-chip network-chip-${state.network}`}>
              {state.network.toUpperCase()}
            </span>
          </div>
          <h1>{t("publicShare.notFoundTitle", { id: state.streamId })}</h1>
          <p className="muted">
            {t("publicShare.notFoundBody", {
              id: state.streamId,
              network: networkDisplayName(state.network),
            })}
          </p>
          <p style={{ marginTop: 16 }}>
            <Link href="/">{t("publicShare.backHome")}</Link>
          </p>
        </section>
      </main>
    );
  }

  if (state.kind === "archived") {
    return (
      <main className="wrap">
        <section className="card" role="status" data-public-state="archived">
          <div style={{ marginBottom: 8 }}>
            <span className={`network-chip network-chip-${state.network}`}>
              {state.network.toUpperCase()}
            </span>
          </div>
          <h1>{t("publicShare.archivedTitle", { id: state.streamId })}</h1>
          <p className="muted">
            {t("publicShare.archivedBody", {
              id: state.streamId,
              network: networkDisplayName(state.network),
            })}
          </p>
          <p style={{ marginTop: 16 }}>
            <Link href="/">{t("publicShare.backHome")}</Link>
          </p>
        </section>
      </main>
    );
  }

  if (state.kind === "wrong-network") {
    return (
      <main className="wrap">
        <section className="card" role="alert" data-public-state="wrong-network">
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <span className={`network-chip network-chip-${state.linkNetwork}`}>
              {state.linkNetwork.toUpperCase()}
            </span>
          </div>
          <h1>{t("publicShare.wrongNetworkTitle", { id: state.streamId })}</h1>
          <p className="warn" role="note">
            {state.contractMismatch
              ? t("publicShare.contractMismatchBody", {
                  linkNetwork: networkDisplayName(state.linkNetwork),
                })
              : t("publicShare.wrongNetworkBody", {
                  id: state.streamId,
                  linkNetwork: networkDisplayName(state.linkNetwork),
                  appNetwork: networkDisplayName(state.appNetwork),
                })}
          </p>
          <p style={{ marginTop: 16 }}>
            <Link href="/">{t("publicShare.backHome")}</Link>
          </p>
        </section>
      </main>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <main className="wrap">
        <section className="card" role="status" data-public-state="unavailable">
          <div style={{ marginBottom: 8 }}>
            <span className={`network-chip network-chip-${state.network}`}>
              {state.network.toUpperCase()}
            </span>
          </div>
          <h1>{t("publicShare.unavailableTitle", { id: state.streamId })}</h1>
          <p className="muted">
            {t("publicShare.unavailableBody", {
              id: state.streamId,
              network: networkDisplayName(state.network),
            })}
          </p>
          <p style={{ marginTop: 16 }}>
            <Link href="/">{t("publicShare.backHome")}</Link>
          </p>
        </section>
      </main>
    );
  }

  const { stream, network, assetMeta } = state;
  const availableOverride =
    state.initialAvailable !== undefined &&
    isTerminalStreamStatus(stream.status)
      ? BigInt(state.initialAvailable)
      : null;

  const metrics = computePublicStreamMetrics(
    stream,
    nowSeconds,
    availableOverride
  );

  return (
    <main className="wrap" data-public-state="ok">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span className={`network-chip network-chip-${network}`}>
            {network.toUpperCase()}
          </span>
          <span className="badge" data-readonly-badge="true">
            {t("publicShare.badgeReadOnly")}
          </span>
          <span className="badge" data-stream-status={stream.status}>
            {stream.status}
          </span>
        </div>
        <Link href={`/stream/${stream.id}`} className="muted" style={{ fontSize: 13 }}>
          {t("publicShare.openInApp")} →
        </Link>
      </div>

      <h1>{t("publicShare.streamTitle", { id: stream.id })}</h1>

      <section className="card">
        <div
          role="progressbar"
          aria-valuenow={metrics.progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t("publicShare.progress", {
            percent: String(metrics.progressPercent),
          })}
          style={{
            height: 10,
            borderRadius: 999,
            background: "var(--line)",
            overflow: "hidden",
            marginBottom: 8,
          }}
        >
          <div
            style={{
              width: `${metrics.progressPercent}%`,
              height: "100%",
              background: "var(--accent-primary)",
            }}
          />
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          {t("publicShare.progress", {
            percent: String(metrics.progressPercent),
          })}
          {" · "}
          {metrics.isTerminal
            ? t("publicShare.terminalNote", { status: stream.status })
            : t("publicShare.liveNote")}
        </p>
      </section>

      <section className="card">
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(130px, 180px) 1fr",
            gap: "10px 16px",
            margin: 0,
          }}
        >
          <dt className="muted">{t("publicShare.status")}</dt>
          <dd style={{ margin: 0 }}>
            <strong>{stream.status}</strong>
          </dd>

          <dt className="muted">{t("publicShare.sender")}</dt>
          <dd style={{ margin: 0 }}>
            <CopyableAddress
              label={t("publicShare.sender")}
              value={stream.sender}
            />
          </dd>

          <dt className="muted">{t("publicShare.recipient")}</dt>
          <dd style={{ margin: 0 }}>
            <CopyableAddress
              label={t("publicShare.recipient")}
              value={stream.recipient}
            />
          </dd>

          <dt className="muted">{t("publicShare.token")}</dt>
          <dd style={{ margin: 0 }}>
            {assetMeta ? (
              <span>
                <strong>{assetMeta.code}</strong>{" "}
                <span className="muted">({truncateAddress(stream.token)})</span>
              </span>
            ) : (
              <CopyableAddress
                label={t("publicShare.token")}
                value={stream.token}
              />
            )}
          </dd>

          <dt className="muted">{t("publicShare.deposit")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUnits(metrics.deposit, assetMeta)}
          </dd>

          <dt className="muted">{t("publicShare.streamed")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUnits(metrics.streamed, assetMeta)}
          </dd>

          <dt className="muted">{t("publicShare.claimed")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUnits(metrics.claimed, assetMeta)}
          </dd>

          <dt className="muted">{t("publicShare.unclaimed")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUnits(metrics.unclaimed, assetMeta)}
          </dd>

          <dt className="muted">{t("publicShare.remaining")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUnits(metrics.remaining, assetMeta)}
          </dd>

          <dt className="muted">{t("publicShare.rate")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {t("publicShare.ratePerDay", {
              rate: formatUnits(metrics.ratePerDayUnits, assetMeta),
            })}
          </dd>

          <dt className="muted">{t("publicShare.start")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUtcTimestamp(stream.startTime)}
          </dd>

          <dt className="muted">{t("publicShare.end")}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {formatUtcTimestamp(stream.endTime)}
          </dd>
        </dl>
      </section>
    </main>
  );
}
