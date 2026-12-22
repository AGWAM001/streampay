"use client";

/**
 * SEP-7 claim/invoice share panel + invoice confirmation panel (#1014).
 *
 * i18n: this component intentionally does not add message-catalog entries
 * (catalogs are shared files). Every user-facing string arrives via the
 * `labels` prop so the integrating page can pass `t("sep7.…")` values once
 * catalog keys exist; English defaults below keep the panel usable (and
 * the hardcoded-JSX-string gate green) in the meantime.
 */

import { useId, useMemo, useState } from "react";
import { copyText, shareQrSvg } from "../lib/share";
import {
  assessClaimStaleness,
  formatRawAmount,
  qrPayloadTooDense,
  resolveInvoiceForSigning,
  shareSep7Link,
  type ClaimStreamState,
  type ConfirmedInvoice,
  type LiveInvoiceCheck,
  type ParsedSep7Link,
  type Sep7Links,
} from "../lib/sep7/sep7";

export interface Sep7ShareLabels {
  heading: string;
  testnetBadge: string;
  qrLabel: string;
  qrTooDense: string;
  webLinkLabel: string;
  stellarUriLabel: string;
  copy: string;
  copied: string;
  copyFailed: string;
  share: string;
  shareTitle: string;
  staleWarning: string;
  invalidWarning: string;
  regenerate: string;
}

const DEFAULT_SHARE_LABELS: Sep7ShareLabels = {
  heading: "Share claim link",
  testnetBadge: "Testnet link — no real funds",
  qrLabel: "QR code for this claim link",
  qrTooDense:
    "This link is too long for a reliable QR code. Copy or share the link instead.",
  webLinkLabel: "Web link",
  stellarUriLabel: "Stellar (SEP-7) link",
  copy: "Copy",
  copied: "Copied!",
  copyFailed: "Could not copy. Select the link and copy it manually.",
  share: "Share",
  shareTitle: "StreamPay claim link",
  staleWarning:
    "The claimable amount has changed since this link was generated. Regenerate it before sharing.",
  invalidWarning:
    "This stream can no longer be claimed (fully claimed, cancelled, or completed).",
  regenerate: "Regenerate link",
};

export interface Sep7SharePanelProps {
  links: Sep7Links;
  /** Freshly read stream state; when present, staleness is assessed live. */
  liveState?: ClaimStreamState;
  /** Called when the user asks to regenerate from current live state. */
  onRegenerate?: () => void;
  labels?: Partial<Sep7ShareLabels>;
}

export default function Sep7SharePanel({
  links,
  liveState,
  onRegenerate,
  labels: labelOverrides,
}: Sep7SharePanelProps) {
  const labels = { ...DEFAULT_SHARE_LABELS, ...labelOverrides };
  const [status, setStatus] = useState<string>("");
  const headingId = useId();

  const staleness =
    links.snapshot && liveState
      ? assessClaimStaleness(links.snapshot, liveState)
      : null;
  const qrTooDense = qrPayloadTooDense(links.stellarUri);
  const qr = useMemo(() => {
    if (qrTooDense) return "";
    try {
      return shareQrSvg(links.stellarUri);
    } catch {
      return "";
    }
  }, [links.stellarUri, qrTooDense]);

  async function handleCopy(value: string) {
    const method = await copyText(value);
    setStatus(method ? labels.copied : labels.copyFailed);
  }

  async function handleShare() {
    const method = await shareSep7Link({
      title: labels.shareTitle,
      url: links.webUrl,
    });
    setStatus(method ? labels.copied : labels.copyFailed);
  }

  const warning =
    staleness?.state === "invalid"
      ? labels.invalidWarning
      : staleness?.state === "stale"
        ? labels.staleWarning
        : null;

  return (
    <section className="sep7-share-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>{labels.heading}</h2>
      {links.isTestnet ? (
        <p className="sep7-testnet-badge" role="note">
          {labels.testnetBadge}
        </p>
      ) : null}
      {warning ? (
        <div role="alert">
          <p>{warning}</p>
          {onRegenerate ? (
            <button type="button" onClick={onRegenerate}>
              {labels.regenerate}
            </button>
          ) : null}
        </div>
      ) : null}
      {qr ? (
        <div
          className="share-qr"
          role="img"
          aria-label={labels.qrLabel}
          style={{ width: 176, minHeight: 176, padding: 8, marginBottom: 12 }}
          // SVG generated locally with uqr; no third-party QR service.
          dangerouslySetInnerHTML={{ __html: qr }}
        />
      ) : (
        <p role="note">{labels.qrTooDense}</p>
      )}
      <div className="row" style={{ alignItems: "center" }}>
        <span>{labels.webLinkLabel}</span>
        <code className="mono" style={{ wordBreak: "break-all", flex: 1, fontSize: 12 }}>
          {links.webUrl}
        </code>
        <button type="button" onClick={() => handleCopy(links.webUrl)}>
          {labels.copy}
        </button>
      </div>
      <div className="row" style={{ alignItems: "center" }}>
        <span>{labels.stellarUriLabel}</span>
        <code className="mono" style={{ wordBreak: "break-all", flex: 1, fontSize: 12 }}>
          {links.stellarUri}
        </code>
        <button type="button" onClick={() => handleCopy(links.stellarUri)}>
          {labels.copy}
        </button>
      </div>
      <button type="button" onClick={handleShare}>
        {labels.share}
      </button>
      <p aria-live="polite">{status}</p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Invoice confirmation: prefill -> re-read -> explicit confirm -> callback.
// Opening an invoice link never signs; `onConfirmed` only fires after the
// user reviews the re-validated summary and ticks the confirmation box.
// ---------------------------------------------------------------------------

export interface Sep7InvoiceLabels {
  heading: string;
  testnetBadge: string;
  recipientLabel: string;
  amountLabel: string;
  durationLabel: string;
  durationUnit: string;
  review: string;
  reviewing: string;
  confirmCheckbox: string;
  confirm: string;
  errorPrefix: string;
}

const DEFAULT_INVOICE_LABELS: Sep7InvoiceLabels = {
  heading: "Review invoice",
  testnetBadge: "Testnet link — no real funds",
  recipientLabel: "Recipient",
  amountLabel: "Amount",
  durationLabel: "Duration",
  durationUnit: "seconds",
  review: "Re-check and review",
  reviewing: "Re-checking…",
  confirmCheckbox: "I have reviewed these details and want to continue to signing.",
  confirm: "Confirm and continue",
  errorPrefix: "Could not continue: ",
};

export interface Sep7InvoiceConfirmPanelProps {
  /** Parsed invoice link (prefill only). */
  intent: ParsedSep7Link;
  /** Re-reads live state for re-validation before confirmation. */
  onReread: (prefill: ParsedSep7Link) => Promise<LiveInvoiceCheck>;
  /** Fires only after re-validation + explicit user confirmation. */
  onConfirmed: (invoice: ConfirmedInvoice) => void;
  labels?: Partial<Sep7InvoiceLabels>;
}

export function Sep7InvoiceConfirmPanel({
  intent,
  onReread,
  onConfirmed,
  labels: labelOverrides,
}: Sep7InvoiceConfirmPanelProps) {
  const labels = { ...DEFAULT_INVOICE_LABELS, ...labelOverrides };
  const [phase, setPhase] = useState<"prefill" | "reviewing" | "reviewed">("prefill");
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string>("");
  const headingId = useId();
  const checkboxId = useId();

  const amountText =
    intent.amountRaw !== undefined
      ? `${formatRawAmount(intent.amountRaw, intent.asset.decimals)} ${intent.asset.code}`
      : "";
  const durationText =
    intent.durationSeconds !== undefined
      ? `${intent.durationSeconds} ${labels.durationUnit}`
      : "";

  async function handleReviewAndConfirm() {
    // resolveInvoiceForSigning enforces re-read + re-validate + confirm;
    // the confirm callback here reflects the ticked checkbox, so there is
    // no path from opening the link to onConfirmed without both steps.
    setPhase("reviewing");
    setError("");
    try {
      const confirmed = await resolveInvoiceForSigning(intent, {
        reread: onReread,
        confirm: async () => checked,
      });
      setPhase("reviewed");
      onConfirmed(confirmed);
    } catch (err) {
      setPhase("prefill");
      setError(
        `${labels.errorPrefix}${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return (
    <section className="sep7-invoice-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>{labels.heading}</h2>
      {intent.network === "testnet" ? (
        <p className="sep7-testnet-badge" role="note">
          {labels.testnetBadge}
        </p>
      ) : null}
      <dl>
        <dt>{labels.recipientLabel}</dt>
        <dd className="mono">{intent.recipient ?? ""}</dd>
        <dt>{labels.amountLabel}</dt>
        <dd>{amountText}</dd>
        <dt>{labels.durationLabel}</dt>
        <dd>{durationText}</dd>
      </dl>
      <div>
        <input
          id={checkboxId}
          type="checkbox"
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
        />
        <label htmlFor={checkboxId}>{labels.confirmCheckbox}</label>
      </div>
      <button
        type="button"
        disabled={!checked || phase === "reviewing"}
        onClick={handleReviewAndConfirm}
      >
        {phase === "reviewing" ? labels.reviewing : labels.confirm}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
