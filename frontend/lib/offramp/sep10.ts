/**
 * SEP-10 Stellar Web Authentication client.
 *
 * Security model
 * --------------
 * The challenge transaction is verified *before* the wallet is asked to
 * sign anything, and verification is fail-closed. A challenge is only
 * handed to the wallet adapter when all of the following hold:
 *
 * - the anchor's declared `network_passphrase` equals the connected
 *   network's passphrase;
 * - the transaction source is the anchor `SIGNING_KEY` from SEP-1
 *   discovery, the sequence number is 0 (so the signed challenge can
 *   never be submitted to the ledger), there is no memo, and the fee is
 *   nominal;
 * - finite time bounds are present, sane, not expired (allowing a small
 *   clock-skew margin), and span at most one hour;
 * - the first operation is `manageData` sourced from the user's account,
 *   named `<home-domain> auth`, carrying a 64-character base64 nonce
 *   (48 random bytes) per SEP-10;
 * - every subsequent operation is the SEP-10 `web_auth_domain`
 *   manageData operation sourced from the signing key — anything else
 *   (payments, trustlines, unknown manageData) is rejected;
 * - the challenge carries a valid signature from the anchor signing key.
 *
 * Signing goes through the existing wallet adapter interface
 * (`frontend/lib/wallet-adapter.ts`); this module never sees a secret
 * key. Contract (C…) accounts are rejected with a typed error: the
 * current wallet adapters sign classic transactions for ed25519
 * accounts, and SEP-10 challenge signing for contract accounts is not
 * something they genuinely support.
 *
 * The JWT lives in memory only — never in `localStorage`,
 * `sessionStorage`, a URL, or a log line. It is bound to the account
 * (and anchor endpoint) it was issued for, dropped on account switch,
 * refreshed single-flight when expired or when an authenticated request
 * returns 401, and given a conservative local TTL when the anchor omits
 * the `exp` claim.
 *
 * Anchor-agnostic: no named anchor, no KYC/fiat/custody — those happen
 * entirely inside the anchor's hosted SEP-24 flow.
 */

import {
  Keypair,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";

import type { Sep1TomlResult } from "./sep1.ts";

/** Minimal signer surface; satisfied by `WalletAdapter`. */
export interface Sep10Signer {
  signTransaction(txXdr: string, networkPassphrase: string): Promise<string>;
}

/** SEP-1 discovery values a SEP-10 exchange depends on. */
export interface Sep10Discovery {
  /** Anchor home domain, e.g. `anchor.example.com`. */
  homeDomain: string;
  /** `WEB_AUTH_ENDPOINT` from stellar.toml. */
  webAuthEndpoint: string;
  /** `SIGNING_KEY` from stellar.toml. */
  signingKey: string;
}

export type Sep10ErrorCode =
  | "challenge_invalid"
  | "challenge_expired"
  | "signing_rejected"
  | "anchor_rejected"
  | "network_mismatch"
  | "token_expired"
  | "unsupported_account"
  | "discovery_invalid"
  | "transport";

/** User-safe messages: no anchor internals, no token material. */
const USER_MESSAGES: Record<Sep10ErrorCode, string> = {
  challenge_invalid:
    "The anchor sent an authentication challenge that failed verification, so nothing was signed. Try again, or contact the anchor if this persists.",
  challenge_expired:
    "The anchor's authentication challenge had already expired, so nothing was signed. Check your device clock and try again.",
  signing_rejected:
    "Signing was declined or failed in your wallet, so authentication did not complete.",
  anchor_rejected:
    "The anchor rejected the authentication request. Try again, or contact the anchor if this persists.",
  network_mismatch:
    "The anchor is authenticating on a different Stellar network than your wallet is connected to. Switch networks and try again.",
  token_expired:
    "Your anchor session expired. Authenticate again to continue.",
  unsupported_account:
    "Anchor authentication needs a classic Stellar account (G…). Contract accounts (C…) are not supported by this wallet path yet.",
  discovery_invalid:
    "The anchor's published authentication settings are missing or invalid, so authentication cannot start.",
  transport:
    "Could not reach the anchor to authenticate. Check your connection and try again.",
};

export class Sep10Error extends Error {
  readonly code: Sep10ErrorCode;
  /** Machine-readable sub-reason for diagnostics; never contains secrets. */
  readonly reason: string;
  readonly userMessage: string;

  constructor(code: Sep10ErrorCode, reason: string) {
    super(`${code}: ${reason}`);
    this.name = "Sep10Error";
    this.code = code;
    this.reason = reason;
    this.userMessage = USER_MESSAGES[code];
  }
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/** Longest challenge validity window accepted, in seconds. */
export const SEP10_MAX_CHALLENGE_WINDOW_SECONDS = 3600;
/** Highest nominal challenge fee accepted, in stroops. */
export const SEP10_MAX_CHALLENGE_FEE_STROOPS = 10_000;
/** Local TTL applied when the JWT carries no `exp` claim. */
export const SEP10_DEFAULT_TOKEN_TTL_SECONDS = 15 * 60;

function assertDiscovery(discovery: Sep10Discovery): URL {
  const homeDomain = discovery.homeDomain?.trim().toLowerCase();
  if (!homeDomain || (homeDomain !== "localhost" && !HOSTNAME_RE.test(homeDomain))) {
    throw new Sep10Error("discovery_invalid", "invalid_home_domain");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(discovery.webAuthEndpoint);
  } catch {
    throw new Sep10Error("discovery_invalid", "invalid_web_auth_endpoint");
  }
  const localHttp =
    endpoint.protocol === "http:" &&
    (endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1");
  if (endpoint.protocol !== "https:" && !localHttp) {
    throw new Sep10Error("discovery_invalid", "web_auth_endpoint_not_https");
  }
  if (!StrKey.isValidEd25519PublicKey(discovery.signingKey ?? "")) {
    throw new Sep10Error("discovery_invalid", "invalid_signing_key");
  }
  return endpoint;
}

/** Builds SEP-10 discovery from a parsed SEP-1 stellar.toml. */
export function sep10DiscoveryFromSep1(
  toml: Sep1TomlResult,
  homeDomain: string
): Sep10Discovery {
  if (!toml.webAuthEndpoint || !toml.signingKey) {
    throw new Sep10Error(
      "discovery_invalid",
      "stellar_toml_missing_web_auth_or_signing_key"
    );
  }
  const discovery: Sep10Discovery = {
    homeDomain,
    webAuthEndpoint: toml.webAuthEndpoint,
    signingKey: toml.signingKey,
  };
  assertDiscovery(discovery);
  return discovery;
}

function assertSupportedAccount(account: string): string {
  const trimmed = account?.trim() ?? "";
  if (StrKey.isValidContract(trimmed)) {
    throw new Sep10Error("unsupported_account", "contract_account");
  }
  if (!StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new Sep10Error("unsupported_account", "invalid_account");
  }
  return trimmed;
}

export interface VerifiedSep10Challenge {
  transaction: Transaction;
  /** Base64 nonce from the first manageData operation. */
  nonce: string;
  minTime: number;
  maxTime: number;
}

export interface VerifySep10ChallengeOptions {
  challengeXdr: string;
  /** `network_passphrase` declared by the anchor in the challenge response. */
  declaredNetworkPassphrase: string;
  /** Passphrase of the network the wallet is connected to. */
  expectedNetworkPassphrase: string;
  discovery: Sep10Discovery;
  account: string;
  /** Seconds since epoch; injectable for tests. */
  nowSeconds?: number;
  /** Clock-skew allowance for time-bound checks, in seconds. */
  clockSkewSeconds?: number;
}

function invalid(reason: string): Sep10Error {
  return new Sep10Error("challenge_invalid", reason);
}

/**
 * Verifies a SEP-10 challenge transaction. Throws `Sep10Error` on any
 * deviation; returns the parsed transaction only when every check in
 * the module header passes. Pure and offline — safe to run before any
 * signing prompt.
 */
export function verifySep10Challenge(
  options: VerifySep10ChallengeOptions
): VerifiedSep10Challenge {
  const endpoint = assertDiscovery(options.discovery);
  const account = assertSupportedAccount(options.account);
  const homeDomain = options.discovery.homeDomain.trim().toLowerCase();
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 30;

  if (!options.declaredNetworkPassphrase) {
    throw invalid("missing_network_passphrase");
  }
  if (options.declaredNetworkPassphrase !== options.expectedNetworkPassphrase) {
    throw new Sep10Error("network_mismatch", "declared_passphrase_differs");
  }

  let parsed: Transaction;
  try {
    const tx = TransactionBuilder.fromXDR(
      options.challengeXdr,
      options.expectedNetworkPassphrase
    );
    // Fee-bump envelopes wrap an inner transaction; a SEP-10 challenge
    // is a plain transaction, so reject anything without operations of
    // its own.
    if (!("operations" in tx) || !("sequence" in tx)) {
      throw invalid("fee_bump_challenge");
    }
    parsed = tx as Transaction;
  } catch (err) {
    if (err instanceof Sep10Error) throw err;
    throw invalid("unparseable_challenge_xdr");
  }

  if (parsed.source !== options.discovery.signingKey) {
    throw invalid("source_is_not_signing_key");
  }
  if (parsed.sequence !== "0") {
    throw invalid("non_zero_sequence");
  }
  if (parsed.memo.type !== "none") {
    throw invalid("unexpected_memo");
  }
  const fee = Number(parsed.fee);
  if (!Number.isInteger(fee) || fee < 0 || fee > SEP10_MAX_CHALLENGE_FEE_STROOPS) {
    throw invalid("implausible_fee");
  }

  const timeBounds = parsed.timeBounds;
  if (!timeBounds) {
    throw invalid("missing_time_bounds");
  }
  const minTime = Number(timeBounds.minTime);
  const maxTime = Number(timeBounds.maxTime);
  if (
    !Number.isInteger(minTime) ||
    !Number.isInteger(maxTime) ||
    minTime < 0 ||
    maxTime <= 0 ||
    maxTime <= minTime
  ) {
    throw invalid("insane_time_bounds");
  }
  if (maxTime - minTime > SEP10_MAX_CHALLENGE_WINDOW_SECONDS) {
    throw invalid("time_bound_window_too_long");
  }
  if (now > maxTime + skew) {
    throw new Sep10Error("challenge_expired", "max_time_in_past");
  }
  if (minTime > now + skew) {
    throw invalid("min_time_in_future");
  }

  const operations = parsed.operations;
  if (operations.length === 0 || operations.length > 2) {
    throw invalid("unexpected_operation_count");
  }
  const first = operations[0];
  if (first.type !== "manageData") {
    throw invalid("first_operation_not_manage_data");
  }
  if (first.source !== account) {
    throw invalid("first_operation_source_is_not_account");
  }
  if (first.name !== `${homeDomain} auth`) {
    throw invalid("wrong_manage_data_name");
  }
  if (!first.value) {
    throw invalid("missing_nonce");
  }
  const nonce = new TextDecoder().decode(first.value);
  // SEP-10 nonce: 48 random bytes, base64-encoded to 64 characters.
  if (!/^[A-Za-z0-9+/]{64}$/.test(nonce) || atob(nonce).length !== 48) {
    throw invalid("malformed_nonce");
  }

  for (const op of operations.slice(1)) {
    if (op.type !== "manageData") {
      throw invalid("subsequent_operation_not_manage_data");
    }
    if (
      op.name !== "web_auth_domain" ||
      op.source !== options.discovery.signingKey ||
      !op.value ||
      new TextDecoder().decode(op.value) !== endpoint.hostname
    ) {
      throw invalid("unexpected_subsequent_operation");
    }
  }

  // The anchor must have signed its own challenge.
  const signingKeypair = Keypair.fromPublicKey(options.discovery.signingKey);
  const hash = parsed.hash();
  const anchorSigned = parsed.signatures.some((sig) => {
    try {
      return signingKeypair.verify(hash, sig.signature.value);
    } catch {
      return false;
    }
  });
  if (!anchorSigned) {
    throw invalid("missing_anchor_signature");
  }

  return { transaction: parsed, nonce, minTime, maxTime };
}

interface CachedToken {
  token: string;
  account: string;
  endpoint: string;
  expiresAtMs: number;
}

export interface Sep10AuthClientOptions {
  /**
   * Discovery, or an async provider for it (e.g. SEP-1 fetch). Provider
   * results are cached for `discoveryTtlMs` so a rotated `SIGNING_KEY`
   * is picked up; a source-key mismatch also forces one refresh.
   */
  discovery: Sep10Discovery | (() => Promise<Sep10Discovery>);
  signer: Sep10Signer;
  /** Connected account, or a provider read on every token request. */
  account: string | (() => string | null | undefined | Promise<string | null | undefined>);
  expectedNetworkPassphrase: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  discoveryTtlMs?: number;
  /** Refresh this long before the JWT expiry. */
  refreshMarginSeconds?: number;
  /** TTL when the JWT has no `exp` claim. */
  fallbackTokenTtlSeconds?: number;
  clockSkewSeconds?: number;
  timeoutMs?: number;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload: unknown = JSON.parse(atob(padded));
    if (typeof payload !== "object" || payload === null) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class Sep10AuthClient {
  private readonly discoverySource: Sep10AuthClientOptions["discovery"];
  private readonly signer: Sep10Signer;
  private readonly accountSource: Sep10AuthClientOptions["account"];
  private readonly expectedNetworkPassphrase: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly discoveryTtlMs: number;
  private readonly refreshMarginMs: number;
  private readonly fallbackTokenTtlMs: number;
  private readonly clockSkewSeconds: number;
  private readonly timeoutMs: number;

  private discoveryCache: { value: Sep10Discovery; fetchedAtMs: number } | null =
    null;
  private cachedToken: CachedToken | null = null;
  private inFlight: Promise<string> | null = null;
  private inFlightAccount: string | null = null;

  constructor(options: Sep10AuthClientOptions) {
    this.discoverySource = options.discovery;
    this.signer = options.signer;
    this.accountSource = options.account;
    this.expectedNetworkPassphrase = options.expectedNetworkPassphrase;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.discoveryTtlMs = options.discoveryTtlMs ?? 5 * 60_000;
    this.refreshMarginMs = (options.refreshMarginSeconds ?? 30) * 1000;
    this.fallbackTokenTtlMs =
      (options.fallbackTokenTtlSeconds ?? SEP10_DEFAULT_TOKEN_TTL_SECONDS) * 1000;
    this.clockSkewSeconds = options.clockSkewSeconds ?? 30;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Drops the cached token (e.g. on wallet disconnect/account switch). */
  invalidate(): void {
    this.cachedToken = null;
  }

  private async resolveAccount(): Promise<string> {
    const raw =
      typeof this.accountSource === "function"
        ? await this.accountSource()
        : this.accountSource;
    if (!raw) {
      throw new Sep10Error("unsupported_account", "no_connected_account");
    }
    return assertSupportedAccount(raw);
  }

  private async resolveDiscovery(forceRefresh = false): Promise<Sep10Discovery> {
    if (typeof this.discoverySource !== "function") {
      assertDiscovery(this.discoverySource);
      return this.discoverySource;
    }
    const cached = this.discoveryCache;
    if (
      !forceRefresh &&
      cached &&
      this.now() - cached.fetchedAtMs < this.discoveryTtlMs
    ) {
      return cached.value;
    }
    let value: Sep10Discovery;
    try {
      value = await this.discoverySource();
    } catch (err) {
      if (err instanceof Sep10Error) throw err;
      throw new Sep10Error("discovery_invalid", "discovery_fetch_failed");
    }
    assertDiscovery(value);
    this.discoveryCache = { value, fetchedAtMs: this.now() };
    return value;
  }

  private async requestJson(
    url: string,
    init: { method: string; body?: string }
  ): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: init.method,
        headers: {
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new Sep10Error("transport", "anchor_unreachable");
    }
    if (!res.ok) {
      // Anchor error bodies are deliberately not surfaced or logged.
      throw new Sep10Error("anchor_rejected", `http_${res.status}`);
    }
    const data: unknown = await res.json().catch(() => null);
    if (typeof data !== "object" || data === null) {
      throw new Sep10Error("anchor_rejected", "non_json_response");
    }
    return data as Record<string, unknown>;
  }

  private async fetchAndVerifyChallenge(
    discovery: Sep10Discovery,
    account: string
  ): Promise<VerifiedSep10Challenge> {
    const url = new URL(discovery.webAuthEndpoint);
    url.searchParams.set("account", account);
    const data = await this.requestJson(url.toString(), { method: "GET" });
    if (typeof data.transaction !== "string" || data.transaction.length === 0) {
      throw invalid("missing_challenge_transaction");
    }
    return verifySep10Challenge({
      challengeXdr: data.transaction,
      declaredNetworkPassphrase:
        typeof data.network_passphrase === "string" ? data.network_passphrase : "",
      expectedNetworkPassphrase: this.expectedNetworkPassphrase,
      discovery,
      account,
      nowSeconds: Math.floor(this.now() / 1000),
      clockSkewSeconds: this.clockSkewSeconds,
    });
  }

  private async authenticate(account: string): Promise<string> {
    let discovery = await this.resolveDiscovery();
    let challenge: VerifiedSep10Challenge;
    try {
      challenge = await this.fetchAndVerifyChallenge(discovery, account);
    } catch (err) {
      // A rotated SIGNING_KEY shows up as a source mismatch against a
      // cached discovery document. Refresh discovery once and retry
      // with a fresh challenge; a second mismatch is a hard failure.
      const rotated =
        err instanceof Sep10Error &&
        err.reason === "source_is_not_signing_key" &&
        typeof this.discoverySource === "function";
      if (!rotated) throw err;
      discovery = await this.resolveDiscovery(true);
      challenge = await this.fetchAndVerifyChallenge(discovery, account);
    }

    let signedXdr: string;
    try {
      // @signing-scope purpose=sep10-anchor-auth domain=anchor-home-domain contract=none amount=none expiry=challenge-time-bounds replay=challenge-nonce
      signedXdr = await this.signer.signTransaction(
        challenge.transaction.toXDR(),
        this.expectedNetworkPassphrase
      );
    } catch {
      throw new Sep10Error("signing_rejected", "wallet_signing_failed");
    }

    // The wallet must return the same transaction it was handed.
    let signedHash: string;
    try {
      signedHash = bytesToHex(
        TransactionBuilder.fromXDR(signedXdr, this.expectedNetworkPassphrase).hash()
      );
    } catch {
      throw new Sep10Error("signing_rejected", "wallet_returned_unparseable_xdr");
    }
    if (signedHash !== bytesToHex(challenge.transaction.hash())) {
      throw new Sep10Error("signing_rejected", "wallet_altered_challenge");
    }

    const data = await this.requestJson(discovery.webAuthEndpoint, {
      method: "POST",
      body: JSON.stringify({ transaction: signedXdr }),
    });
    if (typeof data.token !== "string" || data.token.length === 0) {
      throw new Sep10Error("anchor_rejected", "missing_token");
    }
    const token = data.token;
    const payload = decodeJwtPayload(token);
    if (!payload) {
      throw new Sep10Error("anchor_rejected", "malformed_token");
    }
    if (typeof payload.sub === "string" && !payload.sub.startsWith(account)) {
      throw new Sep10Error("anchor_rejected", "token_subject_mismatch");
    }
    let expiresAtMs: number;
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      expiresAtMs = payload.exp * 1000;
      if (expiresAtMs <= this.now()) {
        throw new Sep10Error("token_expired", "anchor_issued_expired_token");
      }
    } else {
      expiresAtMs = this.now() + this.fallbackTokenTtlMs;
    }

    this.cachedToken = {
      token,
      account,
      endpoint: discovery.webAuthEndpoint,
      expiresAtMs,
    };
    return token;
  }

  /**
   * Returns a valid JWT for the connected account, authenticating (or
   * re-authenticating) when there is no cached token, the account has
   * switched, or the token is expired/near expiry. Concurrent callers
   * share exactly one authentication exchange.
   */
  async getToken(): Promise<string> {
    const account = await this.resolveAccount();
    const cached = this.cachedToken;
    if (
      cached &&
      cached.account === account &&
      cached.expiresAtMs - this.refreshMarginMs > this.now()
    ) {
      return cached.token;
    }
    if (cached && cached.account !== account) {
      this.cachedToken = null;
    }
    if (this.inFlight && this.inFlightAccount === account) {
      return this.inFlight;
    }
    const run = this.authenticate(account).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
        this.inFlightAccount = null;
      }
    });
    this.inFlight = run;
    this.inFlightAccount = account;
    return run;
  }

  /**
   * Authenticated fetch for SEP-24/SEP-38 calls. The token travels in
   * the `Authorization` header only. On a 401 the token is refreshed
   * single-flight and the request retried exactly once; concurrent
   * 401s share that one re-authentication.
   */
  async fetchWithAuth(input: string, init: RequestInit = {}): Promise<Response> {
    const send = (token: string) =>
      this.fetchFn(input, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${token}`,
        },
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });

    const token = await this.getToken();
    let res: Response;
    try {
      res = await send(token);
    } catch {
      throw new Sep10Error("transport", "anchor_unreachable");
    }
    if (res.status !== 401) return res;

    // Someone else may already have refreshed while we were in flight.
    const current = this.cachedToken;
    if (current && current.token !== token) {
      return send(current.token);
    }
    this.invalidate();
    const refreshed = await this.getToken();
    try {
      return await send(refreshed);
    } catch {
      throw new Sep10Error("transport", "anchor_unreachable");
    }
  }
}
