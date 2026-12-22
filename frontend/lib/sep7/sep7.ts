/**
 * SEP-7 claim / invoice links (issue #1014).
 *
 * Two link forms are generated from the same validated intent:
 *
 *   1. a web link (`<origin>/claim?...` or `<origin>/invoice?...`) that the
 *      app itself resolves, and
 *   2. a `web+stellar:tx?...` URI (SEP-7) for wallets / QR scanners.
 *
 * Deliberate deviation from the classic SEP-7 `tx` form: **no `xdr`
 * parameter is ever emitted.** A claim amount is live state — it accrues
 * every second — so a transaction envelope baked into a link would be stale
 * (or, worse, a long-validity signed envelope anyone holding the link could
 * submit). Instead the URI encodes only the *intent* (contract, stream id,
 * claimable snapshot at generation time, asset, network passphrase, `msg`,
 * and a `callback` pointing at the web link). Whatever opens the link must
 * re-read live stream state, re-validate, show a confirmation, and only
 * then build and sign a fresh transaction. Nothing in this module signs,
 * and {@link resolveInvoiceForSigning} / the confirmation panel enforce the
 * re-read + explicit-confirm step before any signer is invoked by callers.
 *
 * Secrets: generated URIs never contain secret keys, session tokens, or
 * signed XDR. The parser actively rejects links carrying such parameters
 * (`xdr`, `secret`, `token`, …) so a tampered link cannot smuggle them in.
 */

import { Networks, StrKey } from "@stellar/stellar-sdk";
import { copyText, type CopyDependencies } from "../share";

export type Sep7Network = "testnet" | "public";
export type Sep7LinkKind = "claim" | "invoice";
export type StreamStatus = "active" | "cancelled" | "completed" | "depleted";

export const SEP7_NETWORK_PASSPHRASE: Record<Sep7Network, string> = {
  testnet: Networks.TESTNET,
  public: Networks.PUBLIC,
};

/**
 * A claim snapshot is "materially stale" when the live claimable amount has
 * moved by more than this fraction of the snapshot (either direction).
 * Streaming accrues continuously, so a zero-change threshold would flag
 * every link seconds after generation; 5% is large enough to ignore normal
 * accrual on a freshly shared link and small enough that the amount a
 * recipient saw is still the amount they would claim. Terminal states
 * (cancelled / completed / fully claimed) are always invalid, not stale.
 */
export const STALE_CLAIMABLE_FRACTION = 0.05;

/**
 * Above this length a QR code (ecc M, as rendered by `shareQrSvg`) becomes
 * too dense for reliable phone-camera scanning, so the UI must fall back to
 * copy/share instead of rendering an unscannable code.
 */
export const MAX_QR_PAYLOAD_CHARS = 1024;

/** SEP-7 caps `msg` at 300 characters. */
export const MAX_MSG_CHARS = 300;

/** Invoice durations are capped at ~10 years to catch unit mix-ups. */
export const MAX_DURATION_SECONDS = 10 * 365 * 24 * 60 * 60;

/** Asset decimals accepted in links (Stellar classic = 7; Soroban varies). */
export const MAX_ASSET_DECIMALS = 18;

const FORBIDDEN_PARAMS = [
  "xdr",
  "signature",
  "secret",
  "secret_key",
  "seed",
  "private_key",
  "token",
  "session",
  "session_token",
  "auth",
  "password",
] as const;

export type Sep7ErrorCode =
  | "bad-scheme"
  | "bad-kind"
  | "missing-param"
  | "forbidden-param"
  | "bad-contract"
  | "bad-address"
  | "bad-asset"
  | "bad-amount"
  | "bad-duration"
  | "bad-decimals"
  | "bad-callback"
  | "bad-msg"
  | "network-mismatch"
  | "stream-terminal"
  | "confirmation-declined"
  | "revalidation-failed";

export class Sep7Error extends Error {
  readonly code: Sep7ErrorCode;
  constructor(code: Sep7ErrorCode, message: string) {
    super(message);
    this.name = "Sep7Error";
    this.code = code;
  }
}

export interface Sep7Asset {
  /** Asset code, e.g. "XLM" or "USDC" (1–12 alphanumerics). */
  code: string;
  /** Issuer account for classic assets; omit for native XLM. */
  issuer?: string;
  /** Soroban token contract id, when the stream pays a contract token. */
  contractId?: string;
  /** Decimal places the raw integer amount is scaled by (not assumed 7). */
  decimals: number;
}

export interface ClaimStreamState {
  contractId: string;
  streamId: string | bigint;
  /** Claimable right now, in raw integer units of the asset. */
  claimableRaw: string | bigint;
  asset: Sep7Asset;
  recipient?: string;
  sender?: string;
  status: StreamStatus;
  network: Sep7Network;
}

export interface InvoiceIntentInput {
  recipient: string;
  sender?: string;
  asset: Sep7Asset;
  /** Requested stream total, raw integer units. Must be > 0. */
  amountRaw: string | bigint;
  durationSeconds: number;
  network: Sep7Network;
}

export interface Sep7LinkOptions {
  /** App origin for the web link, e.g. "https://app.example". */
  origin: string;
  msg?: string;
  /** SEP-7 callback; defaults to the generated web link. Must be https. */
  callback?: string;
  /** SEP-7 origin_domain identifying the requesting service. */
  originDomain?: string;
  /** Generation timestamp (ms epoch); injectable for tests. */
  now?: number;
}

export interface ClaimSnapshot {
  contractId: string;
  streamId: string;
  claimableRaw: bigint;
  status: StreamStatus;
  network: Sep7Network;
  generatedAt: number;
}

export interface Sep7Links {
  kind: Sep7LinkKind;
  webUrl: string;
  stellarUri: string;
  network: Sep7Network;
  /** True when the link targets testnet and must be labelled as such. */
  isTestnet: boolean;
  generatedAt: number;
  /** Claim links only: the live state the link was generated from. */
  snapshot?: ClaimSnapshot;
}

export interface ParsedSep7Link {
  kind: Sep7LinkKind;
  network: Sep7Network;
  asset: Sep7Asset;
  recipient?: string;
  sender?: string;
  msg?: string;
  callback?: string;
  originDomain?: string;
  generatedAt?: number;
  /** Claim links. */
  contractId?: string;
  streamId?: string;
  claimableRaw?: bigint;
  /** Invoice links (prefill only — never sign from these directly). */
  amountRaw?: bigint;
  durationSeconds?: number;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function fail(code: Sep7ErrorCode, message: string): never {
  throw new Sep7Error(code, message);
}

function parseRawAmount(
  value: string | bigint,
  field: string,
  { allowZero }: { allowZero: boolean }
): bigint {
  const text = typeof value === "bigint" ? value.toString() : value.trim();
  if (!/^(0|[1-9]\d*)$/.test(text)) {
    fail("bad-amount", `${field} must be a non-negative integer in raw units, got "${text}".`);
  }
  const amount = BigInt(text);
  if (!allowZero && amount === 0n) {
    fail("bad-amount", `${field} must be greater than zero.`);
  }
  return amount;
}

function validateAsset(asset: Sep7Asset): Sep7Asset {
  if (!/^[A-Za-z0-9]{1,12}$/.test(asset.code)) {
    fail("bad-asset", `Invalid asset code "${asset.code}".`);
  }
  if (
    !Number.isInteger(asset.decimals) ||
    asset.decimals < 0 ||
    asset.decimals > MAX_ASSET_DECIMALS
  ) {
    fail(
      "bad-decimals",
      `Asset decimals must be an integer between 0 and ${MAX_ASSET_DECIMALS}, got ${asset.decimals}.`
    );
  }
  if (asset.issuer !== undefined && !StrKey.isValidEd25519PublicKey(asset.issuer)) {
    fail("bad-asset", `Invalid asset issuer address "${asset.issuer}" (checksum check failed).`);
  }
  if (asset.contractId !== undefined && !StrKey.isValidContract(asset.contractId)) {
    fail("bad-asset", `Invalid asset contract id "${asset.contractId}" (checksum check failed).`);
  }
  const isNative = asset.code === "XLM" && !asset.issuer && !asset.contractId;
  if (!isNative && !asset.issuer && !asset.contractId) {
    fail("bad-asset", `Asset ${asset.code} needs an issuer or a token contract id.`);
  }
  return asset;
}

function validateAddress(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!StrKey.isValidEd25519PublicKey(value)) {
    fail("bad-address", `Invalid ${field} address "${value}" (checksum check failed).`);
  }
  return value;
}

function validateContract(value: string, field: string): string {
  if (!StrKey.isValidContract(value)) {
    fail("bad-contract", `Invalid ${field} contract id "${value}" (checksum check failed).`);
  }
  return value;
}

function validateDuration(value: number): number {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_DURATION_SECONDS) {
    fail(
      "bad-duration",
      `Duration must be a whole number of seconds between 1 and ${MAX_DURATION_SECONDS}, got ${value}.`
    );
  }
  return value;
}

function validateMsg(msg: string | undefined): string | undefined {
  if (msg === undefined) return undefined;
  if (msg.length > MAX_MSG_CHARS) {
    fail("bad-msg", `msg exceeds the SEP-7 limit of ${MAX_MSG_CHARS} characters.`);
  }
  return msg;
}

function validateCallback(callback: string): string {
  let url: URL;
  try {
    url = new URL(callback);
  } catch {
    fail("bad-callback", `Callback is not a valid URL: "${callback}".`);
  }
  const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) {
    fail("bad-callback", "Callback must be an https URL (http is only allowed on localhost).");
  }
  return callback;
}

function validateOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    fail("bad-callback", `Origin is not a valid URL: "${origin}".`);
  }
  const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) {
    fail("bad-callback", "Origin must be an https URL (http is only allowed on localhost).");
  }
  return origin.replace(/\/+$/, "");
}

/**
 * Exact decimal rendering of a raw integer amount for any asset decimals
 * (including non-7-decimal assets). Never routes through a float.
 */
export function formatRawAmount(raw: string | bigint, decimals: number): string {
  const amount = parseRawAmount(raw, "amount", { allowZero: true });
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    fail("bad-decimals", `Decimals must be an integer between 0 and ${MAX_ASSET_DECIMALS}.`);
  }
  if (decimals === 0) return amount.toString();
  const digits = amount.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

// ---------------------------------------------------------------------------
// Link generation
// ---------------------------------------------------------------------------

function intentParams(
  kind: Sep7LinkKind,
  network: Sep7Network,
  asset: Sep7Asset,
  generatedAt: number
): URLSearchParams {
  const params = new URLSearchParams();
  params.set("v", "1");
  params.set("kind", kind);
  params.set("network", network);
  params.set("network_passphrase", SEP7_NETWORK_PASSPHRASE[network]);
  params.set("asset_code", asset.code);
  if (asset.issuer) params.set("asset_issuer", asset.issuer);
  if (asset.contractId) params.set("asset_contract", asset.contractId);
  params.set("asset_decimals", String(asset.decimals));
  params.set("generated_at", String(generatedAt));
  return params;
}

function toLinks(
  kind: Sep7LinkKind,
  network: Sep7Network,
  params: URLSearchParams,
  options: Sep7LinkOptions,
  generatedAt: number,
  snapshot?: ClaimSnapshot
): Sep7Links {
  const origin = validateOrigin(options.origin);
  const path = kind === "claim" ? "/claim" : "/invoice";
  const webUrl = `${origin}${path}?${params.toString()}`;

  const stellar = new URLSearchParams(params);
  const msg = validateMsg(options.msg);
  if (msg) stellar.set("msg", msg);
  stellar.set("callback", validateCallback(options.callback ?? webUrl));
  if (options.originDomain) stellar.set("origin_domain", options.originDomain);

  return {
    kind,
    webUrl,
    stellarUri: `web+stellar:tx?${stellar.toString()}`,
    network,
    isTestnet: network === "testnet",
    generatedAt,
    snapshot,
  };
}

/**
 * Builds claim links from live stream state. The claimable amount embedded
 * is a snapshot for display/staleness checks only — the opener must re-read
 * the stream before signing (see module doc).
 */
export function buildClaimLinks(state: ClaimStreamState, options: Sep7LinkOptions): Sep7Links {
  const contractId = validateContract(state.contractId, "stream");
  const asset = validateAsset(state.asset);
  const recipient = validateAddress(state.recipient, "recipient");
  const sender = validateAddress(state.sender, "sender");
  const claimableRaw = parseRawAmount(state.claimableRaw, "claimable", { allowZero: true });
  const streamId = String(state.streamId);
  if (!/^(0|[1-9]\d*)$/.test(streamId)) {
    fail("missing-param", `Invalid stream id "${streamId}".`);
  }
  const generatedAt = options.now ?? Date.now();

  const params = intentParams("claim", state.network, asset, generatedAt);
  params.set("contract", contractId);
  params.set("stream", streamId);
  params.set("claimable", claimableRaw.toString());
  if (recipient) params.set("recipient", recipient);
  if (sender) params.set("sender", sender);

  return toLinks("claim", state.network, params, options, generatedAt, {
    contractId,
    streamId,
    claimableRaw,
    status: state.status,
    network: state.network,
    generatedAt,
  });
}

/**
 * Builds invoice links that *prefill* a new-stream form (recipient, asset,
 * amount, duration). Opening one must never sign directly: callers re-read
 * and re-validate, then require explicit confirmation — enforced by
 * {@link resolveInvoiceForSigning} and the confirmation panel.
 */
export function buildInvoiceLinks(input: InvoiceIntentInput, options: Sep7LinkOptions): Sep7Links {
  const asset = validateAsset(input.asset);
  const recipient = validateAddress(input.recipient, "recipient") as string;
  const sender = validateAddress(input.sender, "sender");
  const amountRaw = parseRawAmount(input.amountRaw, "amount", { allowZero: false });
  const durationSeconds = validateDuration(input.durationSeconds);
  const generatedAt = options.now ?? Date.now();

  const params = intentParams("invoice", input.network, asset, generatedAt);
  params.set("recipient", recipient);
  if (sender) params.set("sender", sender);
  params.set("amount", amountRaw.toString());
  params.set("duration", String(durationSeconds));

  return toLinks("invoice", input.network, params, options, generatedAt);
}

// ---------------------------------------------------------------------------
// Parsing (tamper-evident: every field is re-validated, secrets rejected)
// ---------------------------------------------------------------------------

export interface ParseSep7Options {
  /** When set, links for the other network are rejected. */
  expectedNetwork?: Sep7Network;
}

export function parseSep7Link(uri: string, options: ParseSep7Options = {}): ParsedSep7Link {
  let params: URLSearchParams;
  if (uri.startsWith("web+stellar:tx?")) {
    params = new URLSearchParams(uri.slice("web+stellar:tx?".length));
  } else if (/^https?:\/\//.test(uri)) {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      fail("bad-scheme", "Link is not a valid URL.");
    }
    if (url.pathname !== "/claim" && url.pathname !== "/invoice") {
      fail("bad-scheme", `Unrecognised StreamPay link path "${url.pathname}".`);
    }
    params = url.searchParams;
  } else {
    fail("bad-scheme", "Link must be a web+stellar:tx URI or an https StreamPay link.");
  }

  for (const forbidden of FORBIDDEN_PARAMS) {
    if (params.has(forbidden)) {
      fail(
        "forbidden-param",
        `Link carries a forbidden "${forbidden}" parameter; StreamPay links never embed secrets, session tokens, or signed transactions.`
      );
    }
  }

  const kind = params.get("kind");
  if (kind !== "claim" && kind !== "invoice") {
    fail("bad-kind", `Unknown link kind "${kind ?? ""}".`);
  }

  const passphrase = params.get("network_passphrase");
  const networkParam = params.get("network");
  let network: Sep7Network;
  if (passphrase === SEP7_NETWORK_PASSPHRASE.testnet) network = "testnet";
  else if (passphrase === SEP7_NETWORK_PASSPHRASE.public) network = "public";
  else {
    fail(
      "network-mismatch",
      `Unknown or missing network_passphrase "${passphrase ?? ""}"; refusing to guess the network.`
    );
  }
  if (networkParam !== null && networkParam !== network) {
    fail(
      "network-mismatch",
      `Link network "${networkParam}" disagrees with its network_passphrase (${network}); possible tampering.`
    );
  }
  if (options.expectedNetwork && options.expectedNetwork !== network) {
    fail(
      "network-mismatch",
      `Link is for ${network} but this app is connected to ${options.expectedNetwork}; refusing to continue.`
    );
  }

  const required = (name: string): string => {
    const value = params.get(name);
    if (value === null || value === "") fail("missing-param", `Link is missing "${name}".`);
    return value as string;
  };

  const decimalsText = required("asset_decimals");
  if (!/^\d+$/.test(decimalsText)) {
    fail("bad-decimals", `Invalid asset_decimals "${decimalsText}".`);
  }
  const asset = validateAsset({
    code: required("asset_code"),
    issuer: params.get("asset_issuer") ?? undefined,
    contractId: params.get("asset_contract") ?? undefined,
    decimals: Number(decimalsText),
  });

  const recipient = validateAddress(params.get("recipient") ?? undefined, "recipient");
  const sender = validateAddress(params.get("sender") ?? undefined, "sender");
  const msg = validateMsg(params.get("msg") ?? undefined);
  const callbackParam = params.get("callback") ?? undefined;
  const callback = callbackParam ? validateCallback(callbackParam) : undefined;
  const generatedAtText = params.get("generated_at");
  const generatedAt =
    generatedAtText !== null && /^\d+$/.test(generatedAtText)
      ? Number(generatedAtText)
      : undefined;

  const base: ParsedSep7Link = {
    kind,
    network,
    asset,
    recipient,
    sender,
    msg,
    callback,
    originDomain: params.get("origin_domain") ?? undefined,
    generatedAt,
  };

  if (kind === "claim") {
    const streamId = required("stream");
    if (!/^(0|[1-9]\d*)$/.test(streamId)) {
      fail("missing-param", `Invalid stream id "${streamId}".`);
    }
    return {
      ...base,
      contractId: validateContract(required("contract"), "stream"),
      streamId,
      claimableRaw: parseRawAmount(required("claimable"), "claimable", { allowZero: true }),
    };
  }

  if (!recipient) fail("missing-param", 'Invoice link is missing "recipient".');
  const durationText = required("duration");
  if (!/^\d+$/.test(durationText)) {
    fail("bad-duration", `Invalid duration "${durationText}".`);
  }
  return {
    ...base,
    amountRaw: parseRawAmount(required("amount"), "amount", { allowZero: false }),
    durationSeconds: validateDuration(Number(durationText)),
  };
}

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

export type ClaimFreshness = "fresh" | "stale" | "invalid";

export interface ClaimStaleness {
  state: ClaimFreshness;
  /** Machine-readable reason; UI maps this to localized copy. */
  reason:
    | "within-threshold"
    | "claimable-changed-materially"
    | "fully-claimed"
    | "stream-cancelled"
    | "stream-completed"
    | "stream-depleted"
    | "different-stream";
  snapshotClaimableRaw: bigint;
  liveClaimableRaw: bigint;
  deltaRaw: bigint;
}

/**
 * Compares the snapshot a claim link was generated from against freshly
 * read live state. See {@link STALE_CLAIMABLE_FRACTION} for the threshold.
 */
export function assessClaimStaleness(
  snapshot: ClaimSnapshot,
  live: ClaimStreamState
): ClaimStaleness {
  const liveClaimableRaw = parseRawAmount(live.claimableRaw, "claimable", { allowZero: true });
  const deltaRaw = liveClaimableRaw - snapshot.claimableRaw;
  const base = {
    snapshotClaimableRaw: snapshot.claimableRaw,
    liveClaimableRaw,
    deltaRaw,
  };

  if (live.contractId !== snapshot.contractId || String(live.streamId) !== snapshot.streamId) {
    return { ...base, state: "invalid", reason: "different-stream" };
  }
  if (live.status === "cancelled") return { ...base, state: "invalid", reason: "stream-cancelled" };
  if (live.status === "completed") return { ...base, state: "invalid", reason: "stream-completed" };
  if (live.status === "depleted") return { ...base, state: "invalid", reason: "stream-depleted" };
  if (liveClaimableRaw === 0n && snapshot.claimableRaw > 0n) {
    return { ...base, state: "invalid", reason: "fully-claimed" };
  }

  const absDelta = deltaRaw < 0n ? -deltaRaw : deltaRaw;
  // Material when |delta| > 5% of snapshot; from a zero snapshot any
  // positive claimable is material (the link promised nothing to claim).
  const material =
    snapshot.claimableRaw === 0n
      ? liveClaimableRaw > 0n
      : absDelta * 10000n >
        snapshot.claimableRaw * BigInt(Math.round(STALE_CLAIMABLE_FRACTION * 10000));
  return material
    ? { ...base, state: "stale", reason: "claimable-changed-materially" }
    : { ...base, state: "fresh", reason: "within-threshold" };
}

// ---------------------------------------------------------------------------
// Invoice confirmation gate (prefill -> re-read -> confirm -> only then sign)
// ---------------------------------------------------------------------------

export interface LiveInvoiceCheck {
  /** Recipient as re-read/re-validated by the caller (e.g. account exists). */
  recipient: string;
  asset: Sep7Asset;
  amountRaw: string | bigint;
  durationSeconds: number;
  network: Sep7Network;
}

export interface ConfirmedInvoice {
  recipient: string;
  sender?: string;
  asset: Sep7Asset;
  amountRaw: bigint;
  durationSeconds: number;
  network: Sep7Network;
  /** Always true: this object only exists after explicit confirmation. */
  confirmed: true;
}

/**
 * The only supported path from a parsed invoice link to a signable intent.
 * It re-reads live state via `deps.reread`, re-validates every field and
 * checks it still matches the link, then requires `deps.confirm(summary)`
 * to resolve true. It never signs anything itself; callers may only hand
 * the returned {@link ConfirmedInvoice} to their signer. There is no
 * auto-sign path: skipping or declining confirmation throws.
 */
export async function resolveInvoiceForSigning(
  parsed: ParsedSep7Link,
  deps: {
    reread: (prefill: ParsedSep7Link) => Promise<LiveInvoiceCheck>;
    confirm: (summary: Omit<ConfirmedInvoice, "confirmed">) => Promise<boolean>;
    expectedNetwork?: Sep7Network;
  }
): Promise<ConfirmedInvoice> {
  if (parsed.kind !== "invoice" || !parsed.recipient || parsed.amountRaw === undefined || parsed.durationSeconds === undefined) {
    fail("bad-kind", "Only a parsed invoice link can be resolved for signing.");
  }
  if (deps.expectedNetwork && deps.expectedNetwork !== parsed.network) {
    fail(
      "network-mismatch",
      `Invoice is for ${parsed.network} but this app is connected to ${deps.expectedNetwork}.`
    );
  }

  const live = await deps.reread(parsed);
  const summary: Omit<ConfirmedInvoice, "confirmed"> = {
    recipient: validateAddress(live.recipient, "recipient") as string,
    sender: parsed.sender,
    asset: validateAsset(live.asset),
    amountRaw: parseRawAmount(live.amountRaw, "amount", { allowZero: false }),
    durationSeconds: validateDuration(live.durationSeconds),
    network: live.network,
  };

  const mismatches: string[] = [];
  if (summary.recipient !== parsed.recipient) mismatches.push("recipient");
  if (summary.amountRaw !== parsed.amountRaw) mismatches.push("amount");
  if (summary.durationSeconds !== parsed.durationSeconds) mismatches.push("duration");
  if (summary.network !== parsed.network) mismatches.push("network");
  if (
    summary.asset.code !== parsed.asset.code ||
    summary.asset.issuer !== parsed.asset.issuer ||
    summary.asset.contractId !== parsed.asset.contractId ||
    summary.asset.decimals !== parsed.asset.decimals
  ) {
    mismatches.push("asset");
  }
  if (mismatches.length > 0) {
    fail(
      "revalidation-failed",
      `Re-read invoice state no longer matches the link (${mismatches.join(", ")} changed); refusing to sign.`
    );
  }

  const confirmed = await deps.confirm(summary);
  if (!confirmed) {
    fail("confirmation-declined", "User did not confirm the invoice; nothing was signed.");
  }
  return { ...summary, confirmed: true };
}

// ---------------------------------------------------------------------------
// QR density + share/copy
// ---------------------------------------------------------------------------

export function qrPayloadTooDense(payload: string): boolean {
  return payload.length > MAX_QR_PAYLOAD_CHARS;
}

export interface ShareNavigator {
  share?: (data: { title?: string; text?: string; url?: string }) => Promise<void>;
  canShare?: (data: { title?: string; text?: string; url?: string }) => boolean;
}

export type ShareMethod = "share" | "clipboard" | "fallback";

/**
 * Native share sheet where available (mobile + supporting desktops),
 * otherwise copy-to-clipboard. Returns null when neither worked so the UI
 * can tell the user to copy manually. A user-cancelled share sheet also
 * falls back to copy rather than silently doing nothing.
 */
export async function shareSep7Link(
  data: { title?: string; text?: string; url: string },
  deps: { navigator?: ShareNavigator | null; copy?: CopyDependencies } = {}
): Promise<ShareMethod | null> {
  const nav =
    deps.navigator ??
    (typeof navigator !== "undefined" ? (navigator as ShareNavigator) : null);
  if (nav?.share && (nav.canShare ? nav.canShare(data) : true)) {
    try {
      await nav.share(data);
      return "share";
    } catch {
      // Cancelled or unsupported payload — fall through to copy.
    }
  }
  return copyText(data.url, deps.copy);
}
