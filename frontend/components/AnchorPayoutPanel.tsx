"use client";

/**
 * SEP-31/SEP-38 anchor payout panel (issue #1013).
 *
 * Flow: SEP-1 discovery → SEP-31 /info (anchor-required KYC fields) →
 * SEP-38 firm quote with expiry countdown → explicit confirmation
 * showing recipient/amount/rate/fees/anchor → SEP-31 creation →
 * payment instructions for the user's own wallet (never auto-signed,
 * never custodial) → backoff status polling with a timeline.
 *
 * Honesty rules: unsupported/testnet anchors are labelled as such, an
 * expired quote blocks creation until re-quoted, and `completed` is
 * shown only when the anchor reports it. Error/refunded states show
 * the anchor's message and a support link.
 *
 * i18n: every user-facing string comes from the `labels` prop (English
 * defaults below) because the typed message catalogs have no keys for
 * this panel yet and shared catalogs are out of scope for this change.
 * The integrator can pass catalog-backed labels, or add keys and wire
 * `useT()` here, without touching the flow logic.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AnchorPayoutClient,
  assertAnchorSupports,
  isQuoteExpired,
  quoteSecondsRemaining,
  requireReceiveAsset,
  sep31Timeline,
  type AnchorDiscovery,
  type CreatedPayout,
  type PayoutConfirmation,
  type Sep31Phase,
  type Sep31ReceiveAsset,
  type Sep31Transaction,
  type Sep38FirmQuote,
} from "@/lib/anchors";

export interface AnchorPayoutLabels {
  title: string;
  intro: string;
  testnet: string;
  unavailable: string;
  getQuote: string;
  requote: string;
  loading: string;
  quoteExpiresIn: string;
  quoteExpired: string;
  recipient: string;
  amount: string;
  receive: string;
  rate: string;
  fees: string;
  anchor: string;
  kycHeading: string;
  kycNote: string;
  confirmCheckbox: string;
  confirmCreate: string;
  creating: string;
  signingNote: string;
  destination: string;
  memo: string;
  statusHeading: string;
  rawStatus: string;
  support: string;
  errorHeading: string;
  refundHeading: string;
  completedHeading: string;
  unknownStatus: string;
  phases: Record<Exclude<Sep31Phase, "unknown">, string>;
}

export const DEFAULT_ANCHOR_PAYOUT_LABELS: AnchorPayoutLabels = {
  title: "Anchor payout (SEP-31)",
  intro:
    "Pay out through a Stellar anchor at a firm SEP-38 quote. The anchor " +
    "handles KYC and the fiat leg; StreamPay never holds your funds or keys.",
  testnet:
    "Testnet: this anchor flow is on the Stellar test network. No real " +
    "funds move and no real payout is made.",
  unavailable:
    "Anchor payout unavailable: no supported SEP-31/SEP-38 anchor is " +
    "configured. Nothing has been quoted or submitted.",
  getQuote: "Check anchor and get quote",
  requote: "Get a fresh quote",
  loading: "Contacting anchor…",
  quoteExpiresIn: "Quote expires in",
  quoteExpired:
    "This quote has expired. Get a fresh quote and confirm again — the " +
    "expired rate cannot be submitted.",
  recipient: "Recipient",
  amount: "You pay",
  receive: "Recipient receives",
  rate: "Rate",
  fees: "Anchor fees",
  anchor: "Anchor",
  kycHeading: "Details the anchor requires",
  kycNote:
    "Only the fields this anchor asks for are collected, and they are " +
    "sent only to the anchor — never logged or stored by StreamPay.",
  confirmCheckbox:
    "I confirm the recipient, amount, rate, fees, and anchor above.",
  confirmCreate: "Confirm and create payout",
  creating: "Creating payout with anchor…",
  signingNote:
    "Pay the anchor from your own wallet using these instructions. " +
    "Nothing is signed automatically and StreamPay never custodies funds.",
  destination: "Anchor Stellar account",
  memo: "Memo",
  statusHeading: "Payout status",
  rawStatus: "Anchor status",
  support: "Contact anchor support",
  errorHeading:
    "The anchor reported an error. This payout is not complete; do not " +
    "pay again until the anchor confirms what happened.",
  refundHeading:
    "The anchor refunded this payout (for example, the recipient was " +
    "rejected after payment). It is not complete.",
  completedHeading: "The anchor confirmed this payout is complete.",
  unknownStatus: "Waiting for the anchor to report a recognised status…",
  phases: {
    pending_sender: "Waiting for your Stellar payment",
    pending_stellar: "Stellar payment received by anchor",
    pending_receiver: "Anchor paying the recipient",
    completed: "Completed",
    error: "Error",
    refunded: "Refunded",
  },
};

/** Injectable service seam (tests / integrator wiring). */
export interface AnchorPayoutService {
  discover: () => Promise<AnchorDiscovery>;
  getReceiveAsset: (assetCode: string) => Promise<Sep31ReceiveAsset>;
  getQuote: () => Promise<Sep38FirmQuote>;
  create: (args: {
    quote: Sep38FirmQuote;
    confirmation: PayoutConfirmation;
    receiveAsset: Sep31ReceiveAsset;
    customerFields: Record<string, string>;
    transactionFields: Record<string, string>;
  }) => Promise<CreatedPayout>;
  poll: (
    id: string,
    onUpdate: (status: Sep31Transaction) => void,
    shouldStop: () => boolean
  ) => Promise<Sep31Transaction>;
}

export interface AnchorPayoutPanelProps {
  /** Anchor home domain for SEP-1 discovery. Omit = unavailable. */
  anchorDomain?: string;
  recipientLabel: string;
  assetCode: string;
  /** SEP-38 sell asset id, e.g. `stellar:USDC:G...`. */
  sellAsset: string;
  /** SEP-38 buy asset id, e.g. `iso4217:NGN`. */
  buyAsset: string;
  /** Sell amount, decimal string. */
  amount: string;
  countryCode?: string;
  /** "public" hides the testnet banner; anything else is labelled testnet. */
  network?: string;
  /** SEP-10 token from the user's anchor session; memory-only. */
  authToken?: string;
  supportUrl?: string;
  labels?: Partial<AnchorPayoutLabels>;
  service?: AnchorPayoutService;
  fetchFn?: typeof fetch;
  pollInitialDelayMs?: number;
  /** Notified after creation so the integrator can offer wallet signing. */
  onCreated?: (created: CreatedPayout) => void;
}

export default function AnchorPayoutPanel(props: AnchorPayoutPanelProps) {
  const labels = useMemo<AnchorPayoutLabels>(
    () => ({
      ...DEFAULT_ANCHOR_PAYOUT_LABELS,
      ...props.labels,
      phases: {
        ...DEFAULT_ANCHOR_PAYOUT_LABELS.phases,
        ...props.labels?.phases,
      },
    }),
    [props.labels]
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<AnchorDiscovery | null>(null);
  const [receiveAsset, setReceiveAsset] = useState<Sep31ReceiveAsset | null>(
    null
  );
  const [quote, setQuote] = useState<Sep38FirmQuote | null>(null);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [created, setCreated] = useState<CreatedPayout | null>(null);
  const [status, setStatus] = useState<Sep31Transaction | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const stopPolling = useRef(false);
  const clientRef = useRef<AnchorPayoutClient | null>(null);

  const configured = Boolean(props.service || props.anchorDomain);
  const expired = quote ? isQuoteExpired(quote, nowMs) : false;
  const secondsLeft = quote ? quoteSecondsRemaining(quote, nowMs) : 0;

  useEffect(() => {
    stopPolling.current = false;
    return () => {
      stopPolling.current = true;
    };
  }, []);

  useEffect(() => {
    if (!quote || created) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [quote, created]);

  function getService(): AnchorPayoutService {
    if (props.service) return props.service;
    if (!clientRef.current) {
      clientRef.current = new AnchorPayoutClient({
        homeDomain: props.anchorDomain!,
        fetchFn: props.fetchFn,
        authToken: props.authToken,
      });
    }
    const client = clientRef.current;
    return {
      discover: () => client.discover(),
      getReceiveAsset: async (assetCode) =>
        requireReceiveAsset(await client.getInfo(), assetCode),
      getQuote: () =>
        client.getQuote({
          assetCode: props.assetCode,
          sellAsset: props.sellAsset,
          buyAsset: props.buyAsset,
          sellAmount: props.amount,
          countryCode: props.countryCode,
        }),
      create: (args) =>
        client.createTransaction({ assetCode: props.assetCode, ...args }),
      poll: (id, onUpdate, shouldStop) =>
        client.pollTransaction(id, {
          assetCode: props.assetCode,
          initialDelayMs: props.pollInitialDelayMs,
          onUpdate,
          shouldStop,
        }),
    };
  }

  async function loadQuote() {
    setBusy(true);
    setError(null);
    setConfirmed(false);
    try {
      const service = getService();
      const found = await service.discover();
      assertAnchorSupports(found, {
        assetCode: props.assetCode,
        countryCode: props.countryCode,
        requireQuote: true,
      });
      if (found.isTestnet && props.network === "public") {
        throw new Error(labels.unavailable);
      }
      setDiscovery(found);
      setReceiveAsset(await service.getReceiveAsset(props.assetCode));
      setQuote(await service.getQuote());
      setNowMs(Date.now());
    } catch (err) {
      setQuote(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const fieldGroups = receiveAsset
    ? [
        { kind: "customer" as const, fields: receiveAsset.customerFields },
        {
          kind: "transaction" as const,
          fields: receiveAsset.transactionFields,
        },
      ]
    : [];
  const missingRequired = fieldGroups.some(({ kind, fields }) =>
    Object.entries(fields).some(
      ([name, def]) => !def.optional && !fieldValues[`${kind}:${name}`]?.trim()
    )
  );

  async function createPayout() {
    if (!quote || !receiveAsset || expired || !confirmed) return;
    setBusy(true);
    setError(null);
    const pick = (kind: "customer" | "transaction") => {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(fieldValues)) {
        if (key.startsWith(`${kind}:`)) out[key.slice(kind.length + 1)] = value;
      }
      return out;
    };
    try {
      const service = getService();
      const result = await service.create({
        quote,
        receiveAsset,
        customerFields: pick("customer"),
        transactionFields: pick("transaction"),
        confirmation: {
          confirmed: true,
          recipientLabel: props.recipientLabel,
          amount: quote.sellAmount,
          rate: quote.price,
          feeTotal: quote.feeTotal,
          anchorDomain: discovery?.homeDomain ?? props.anchorDomain ?? "",
          confirmedAtMs: Date.now(),
        },
      });
      setCreated(result);
      props.onCreated?.(result);
      // Status polling with backoff; terminal phases stop the loop in
      // the client. Errors surface honestly instead of faking progress.
      void service
        .poll(result.id, setStatus, () => stopPolling.current)
        .then(setStatus)
        .catch((err: unknown) => {
          if (!stopPolling.current) {
            setError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const supportLink =
    status?.moreInfoUrl ?? discovery?.supportLink ?? props.supportUrl;
  const feeText = quote
    ? `${quote.feeTotal ?? "0"}${quote.feeAsset ? ` ${quote.feeAsset}` : ""}`
    : "";
  const summaryRows: Array<[string, string]> = quote
    ? [
        [labels.recipient, props.recipientLabel],
        [labels.amount, `${quote.sellAmount} ${props.assetCode}`],
        [labels.receive, `${quote.buyAmount} ${quote.buyAsset}`],
        [labels.rate, quote.price],
        [labels.fees, feeText],
        [labels.anchor, discovery?.homeDomain ?? props.anchorDomain ?? ""],
      ]
    : [];

  return (
    <section className="card" aria-label={labels.title} data-testid="anchor-payout-panel">
      <h2>{labels.title}</h2>
      <p className="muted">{labels.intro}</p>
      {props.network !== "public" ? (
        <p role="note" data-testid="anchor-testnet-label">{labels.testnet}</p>
      ) : null}
      {!configured ? (
        <p role="status" data-testid="anchor-unavailable">{labels.unavailable}</p>
      ) : null}

      {configured && !created ? (
        <button type="button" disabled={busy} onClick={() => void loadQuote()}>
          {busy ? labels.loading : quote ? labels.requote : labels.getQuote}
        </button>
      ) : null}

      {quote && !created ? (
        <div data-testid="anchor-quote">
          <dl>
            {summaryRows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {expired ? (
            <p role="alert" data-testid="anchor-quote-expired">{labels.quoteExpired}</p>
          ) : (
            <p role="status" data-testid="anchor-quote-countdown">
              {`${labels.quoteExpiresIn} ${secondsLeft}s (${quote.expiresAt})`}
            </p>
          )}

          {fieldGroups.some(({ fields }) => Object.keys(fields).length) ? (
            <fieldset>
              <legend>{labels.kycHeading}</legend>
              <p className="muted">{labels.kycNote}</p>
              {fieldGroups.map(({ kind, fields }) =>
                Object.entries(fields).map(([name, def]) => {
                  const key = `${kind}:${name}`;
                  const label = def.description ?? name;
                  return (
                    <label key={key}>
                      {label}
                      {def.choices?.length ? (
                        <select
                          value={fieldValues[key] ?? ""}
                          onChange={(e) =>
                            setFieldValues((v) => ({ ...v, [key]: e.target.value }))
                          }
                        >
                          <option value="" />
                          {def.choices.map((choice) => (
                            <option key={choice} value={choice}>
                              {choice}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          value={fieldValues[key] ?? ""}
                          autoComplete="off"
                          onChange={(e) =>
                            setFieldValues((v) => ({ ...v, [key]: e.target.value }))
                          }
                        />
                      )}
                    </label>
                  );
                })
              )}
            </fieldset>
          ) : null}

          <label>
            <input
              type="checkbox"
              checked={confirmed}
              disabled={expired}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            {labels.confirmCheckbox}
          </label>
          <button
            type="button"
            disabled={busy || expired || !confirmed || missingRequired}
            onClick={() => void createPayout()}
            data-testid="anchor-confirm-create"
          >
            {busy ? labels.creating : labels.confirmCreate}
          </button>
        </div>
      ) : null}

      {created ? (
        <div data-testid="anchor-created">
          <p>{labels.signingNote}</p>
          <dl>
            <div>
              <dt>{labels.destination}</dt>
              <dd>{created.stellarAccountId}</dd>
            </div>
            {created.stellarMemo ? (
              <div>
                <dt>{labels.memo}</dt>
                <dd>{created.stellarMemo}</dd>
              </div>
            ) : null}
            <div>
              <dt>{labels.amount}</dt>
              <dd>{`${created.amount} ${created.assetCode}`}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      {created ? (
        <div data-testid="anchor-status">
          <h3>{labels.statusHeading}</h3>
          {status ? (
            <>
              <p role="status">
                {status.phase === "unknown"
                  ? labels.unknownStatus
                  : labels.phases[status.phase]}
                {` · ${labels.rawStatus}: ${status.rawStatus}`}
              </p>
              <ol>
                {sep31Timeline(status.phase).map((step) => (
                  <li key={step.phase} data-state={step.state}>
                    {labels.phases[step.phase]}
                  </li>
                ))}
              </ol>
              {status.phase === "completed" ? (
                <p role="status">{labels.completedHeading}</p>
              ) : null}
              {status.phase === "error" ? (
                <p role="alert">{labels.errorHeading}</p>
              ) : null}
              {status.phase === "refunded" ? (
                <p role="alert">{labels.refundHeading}</p>
              ) : null}
              {status.message ? <p>{status.message}</p> : null}
              {status.refunds.map((refund) => (
                <p key={refund.id}>{`${refund.id}: ${refund.amount}`}</p>
              ))}
              {(status.phase === "error" || status.phase === "refunded") &&
              supportLink ? (
                <a href={supportLink} target="_blank" rel="noreferrer">
                  {labels.support}
                </a>
              ) : null}
            </>
          ) : (
            <p role="status">{labels.unknownStatus}</p>
          )}
        </div>
      ) : null}

      {error ? (
        <p role="alert" data-testid="anchor-error">{error}</p>
      ) : null}
    </section>
  );
}
