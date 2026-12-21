"use client";

import React, { useEffect, useState } from "react";
import { useLocale } from "@/lib/i18n/provider";
import {
  compareQuotes,
  type QuoteResult,
} from "@/lib/offramp/quote";
import type { AnchorRegistryEntry, AnchorCapability } from "@/lib/offramp/types";
import { loadRegistry } from "@/lib/offramp/registry";
import { discoverSep1 } from "@/lib/offramp/sep1";
import { getCapabilities } from "@/lib/offramp/sep24";

export interface CashOutPanelProps {
  streamId: string;
  availableAmount: string;
  assetCode?: string;
  /** Override registry anchors (otherwise loaded from config). */
  anchors?: AnchorRegistryEntry[];
  capabilities?: Record<string, AnchorCapability>;
  sep38BaseUrls?: Record<string, string>;
  /** Fee percent (decimal) above which a warning is shown. Default 0.05 (5%). */
  feeWarningThreshold?: number;
  fetchImpl?: typeof fetch;
  onCashOut?: (anchorHomeDomain: string, amount: string) => Promise<string | void> | string | void;
}

const FEE_WARNING_DEFAULT = 0.05;

function toNumber(value: string | undefined): number {
  if (!value) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(value);
      }
    } catch {
      // ignore
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button type="button" onClick={() => void handleCopy()} aria-label={`${label}: ${value}`}>
      {copied ? t("cashout.ref.copied") : t("cashout.ref.copy")}
    </button>
  );
}

export default function CashOutPanel({
  streamId,
  availableAmount,
  assetCode,
  anchors: anchorsProp,
  capabilities: capabilitiesProp,
  sep38BaseUrls,
  feeWarningThreshold = FEE_WARNING_DEFAULT,
  fetchImpl,
  onCashOut,
}: CashOutPanelProps) {
  const { t } = useLocale();
  const [amount, setAmount] = useState(availableAmount);
  const [anchors, setAnchors] = useState<AnchorRegistryEntry[]>(anchorsProp ?? []);
  const [capabilities, setCapabilities] = useState<Record<string, AnchorCapability>>(capabilitiesProp ?? {});
  const [discovering, setDiscovering] = useState(false);
  const [quotes, setQuotes] = useState<QuoteResult[]>([]);
  const [selectedAnchor, setSelectedAnchor] = useState<string>("");
  const [status, setStatus] = useState<"idle" | "processing" | "done">("idle");
  const [step, setStep] = useState(0);
  const [quoteRef, setQuoteRef] = useState<string>("");
  const [txRef, setTxRef] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [loadingQuotes, setLoadingQuotes] = useState(false);

  // Discover anchors and probe capabilities if not injected.
  useEffect(() => {
    if (anchorsProp) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAnchors(anchorsProp);
      if (capabilitiesProp) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setCapabilities(capabilitiesProp);
      }
      return;
    }
    let active = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDiscovering(true);
    (async () => {
      let entries: AnchorRegistryEntry[] = [];
      try {
        entries = loadRegistry();
      } catch {
        entries = [];
      }
      const caps: Record<string, AnchorCapability> = {};
      for (const entry of entries) {
        if (!entry.enabled) continue;
        try {
          const res = await discoverSep1(entry, { fetchImpl });
          if (res.state.status === "ok" && res.info?.transferServerSep24) {
            const cap = await getCapabilities(entry, res.info.transferServerSep24, { fetchImpl });
            if (cap.status === "ok") {
              caps[entry.homeDomain] = cap.capability;
            }
          }
        } catch {
          // ignore per-anchor failures
        }
      }
      if (!active) return;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAnchors(entries);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCapabilities((prev) => ({ ...caps, ...prev }));
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDiscovering(false);
    })();
    return () => {
      active = false;
    };
  }, [anchorsProp, capabilitiesProp, fetchImpl]);


  // Fetch quotes whenever inputs change.
  useEffect(() => {
    let active = true;
    const sellCode = assetCode || "XLM";
    const sellAmount = amount || availableAmount || "0";
    if (anchors.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQuotes([]);
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoadingQuotes(true);
    compareQuotes(
      {
        sellAsset: { code: sellCode },
        buyAsset: "USD",
        sellAmount,
        sellDecimals: 7,
        buyDecimals: 2,
      },
      anchors,
      { capabilities, sep38BaseUrls, fetchImpl, timeoutMs: 8000 }
    )
      .then((res) => {
        if (!active) return;
        setQuotes(res);
        if (!selectedAnchor && res.length > 0) {
          setSelectedAnchor(res[0].anchorHomeDomain);
        }
      })
      .catch(() => {
        if (active) setQuotes([]);
      })
      .finally(() => {
        if (active) setLoadingQuotes(false);
      });
    return () => {
      active = false;
    };
  }, [amount, availableAmount, assetCode, anchors, capabilities, sep38BaseUrls, fetchImpl]);

  const selectedQuote = quotes.find((q) => q.anchorHomeDomain === selectedAnchor);
  const selectedAnchorEntry = anchors.find((a) => a.homeDomain === selectedAnchor);
  const feePercent = toNumber(
    capabilities[selectedAnchor]?.assets?.find((a) => a.code === (assetCode || "XLM"))?.feePercent ??
      capabilities[selectedAnchor]?.assets?.[0]?.feePercent
  );
  const showFeeWarning = selectedAnchorEntry !== undefined && feePercent > feeWarningThreshold;

  const headingId = `cashout-heading-${streamId}`;

  async function handleStart() {
    if (!selectedAnchor) return;
    setError("");
    setStatus("processing");
    setStep(0);
    try {
      setStep(1); // initiated
      setStep(2); // kyc -> quoted
      const ref = selectedQuote?.reference;
      if (ref) setQuoteRef(ref);
      const result = onCashOut ? await onCashOut(selectedAnchor, amount || availableAmount) : undefined;
      if (typeof result === "string" && result) setTxRef(result);
      setStep(3); // completed
      setStatus("done");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(t("cashout.error", { reason: msg }));
      setStatus("idle");
      setStep(0);
    }
  }

  const timelineLabels = [
    t("cashout.timeline.initiated"),
    t("cashout.timeline.kyc"),
    t("cashout.timeline.quoted"),
    t("cashout.timeline.completed"),
  ];

  return (
    <section className="card" aria-labelledby={headingId}>
      <h2 id={headingId}>{t("cashout.title")}</h2>
      <p className="muted">{t("cashout.subtitle")}</p>
      {discovering && (
        <p role="status" aria-live="polite" className="muted">
          {t("cashout.discovering")}
        </p>
      )}

      <div className="row" style={{ marginTop: 12 }}>
        <div style={{ flex: 1 }}>
          <label htmlFor={`cashout-amount-${streamId}`}>{t("cashout.amountLabel")}</label>
          <input
            id={`cashout-amount-${streamId}`}
            type="text"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-describedby={`cashout-amount-hint-${streamId}`}
          />
          <span id={`cashout-amount-hint-${streamId}`} className="sr-only">
            {t("cashout.amountHint")}
          </span>
        </div>
        <div style={{ flex: 1 }}>
          <label htmlFor={`cashout-anchor-${streamId}`}>{t("cashout.anchorLabel")}</label>
          <select
            id={`cashout-anchor-${streamId}`}
            value={selectedAnchor}
            onChange={(e) => setSelectedAnchor(e.target.value)}
            disabled={anchors.length === 0 || loadingQuotes}
          >
            {anchors.length === 0 && (
              <option value="">{t("cashout.noAnchors")}</option>
            )}
            {quotes.length > 0
              ? quotes.map((q) => (
                  <option key={q.anchorHomeDomain} value={q.anchorHomeDomain}>
                    {anchors.find((a) => a.homeDomain === q.anchorHomeDomain)?.displayName ?? q.anchorHomeDomain}
                    {" — "}
                    {q.source === "sep38" ? "SEP-38" : "fee-schedule"}
                    {q.status !== "ok" ? ` (${q.status})` : ""}
                  </option>
                ))
              : anchors.map((a) => (
                  <option key={a.homeDomain} value={a.homeDomain}>
                    {a.displayName}
                  </option>
                ))}
          </select>
        </div>
      </div>

      {showFeeWarning && selectedAnchorEntry && (
        <p className="warn" role="note">
          {t("cashout.feeWarning", {
            percent: (feePercent * 100).toFixed(2),
            threshold: (feeWarningThreshold * 100).toFixed(0),
          })}
        </p>
      )}

      {selectedQuote && (
        <p className="muted" style={{ marginTop: 8 }}>
          {t("cashout.feeShareLabel")}: {selectedQuote.fees.map((f) => `${f.label} ${f.amount}`).join(", ") || "—"}
          {selectedQuote.totalReceived ? ` · received ${selectedQuote.totalReceived}` : ""}
        </p>
      )}

      <p className="muted" style={{ marginTop: 8 }}>
        {t("cashout.kycHandoff")}
      </p>

      {status === "idle" && (
        <p role="status" aria-live="polite">
          {t("cashout.status.idle")}
        </p>
      )}
      {status === "done" && (
        <p className="ok" role="status" aria-live="polite">
          {t("cashout.status.done")}
        </p>
      )}
      {error && (
        <p className="err" role="alert" aria-live="assertive">
          {error}
        </p>
      )}

      <div style={{ marginTop: 12 }}>
        <button
          type="button"
          onClick={() => void handleStart()}
          disabled={status === "processing" || discovering || anchors.length === 0 || !selectedAnchor}
          aria-describedby={`cashout-start-hint-${streamId}`}
        >
          {status === "processing" ? t("cashout.starting") : t("cashout.start")}
        </button>
        <span id={`cashout-start-hint-${streamId}`} className="sr-only">
          {assetCode ? `${availableAmount} ${assetCode}` : availableAmount}
        </span>
      </div>

      <section style={{ marginTop: 16 }} aria-labelledby={`cashout-timeline-${streamId}`}>
        <h3 id={`cashout-timeline-${streamId}`}>{t("cashout.timeline.title")}</h3>
        <ol>
          {timelineLabels.map((label, idx) => {
            const done = idx < step;
            const current = idx === step && status === "processing";
            return (
              <li key={label} aria-current={current ? "step" : undefined}>
                <span aria-hidden="true">{done ? "✓" : current ? "●" : "○"}</span>
                {label}
              </li>
            );
          })}
        </ol>
        {quoteRef && (
          <p>
            <span>{t("cashout.ref.label")}: </span>
            <code>{quoteRef}</code>
            <CopyButton label={t("cashout.ref.label")} value={quoteRef} />
          </p>
        )}
        {txRef && (
          <p>
            <span>{t("cashout.ref.label")}: </span>
            <code>{txRef}</code>
            <CopyButton label={t("cashout.ref.label")} value={txRef} />
          </p>
        )}
      </section>
    </section>
  );
}
