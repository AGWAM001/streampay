/**
 * Sanctions-screening integration hooks (#804) — bring-your-own provider.
 *
 * StreamPay performs no KYC, stores no identity documents, maintains no
 * sanctions list, and makes no sanctions determination. This module is an
 * optional, operator-configured integration point: when the operator points
 * it at their own screening proxy, the frontend asks that proxy about a
 * counterparty's public address at stream-creation / claim time and surfaces
 * an allow / review / block outcome. The outcome is operator policy in this
 * UI only — it never alters onchain contract behaviour, and a user can
 * always interact with the contract through another client.
 *
 * Trust / failure semantics (explicit, shown in the UI):
 * - Disabled by default: with no proxy URL configured, no call is ever made.
 * - `fail-closed` (default when enabled): a timeout, provider error, or
 *   malformed response blocks proceeding in this UI. Rationale: an operator
 *   who turned screening on presumably needs it to mean something; silently
 *   proceeding on error would make the control decorative.
 * - `warn-only`: the same failures warn and let the user proceed. The
 *   operator chooses this explicitly; it is never the silent default.
 * - A `block` outcome blocks proceeding in this UI in both modes; `review`
 *   warns and lets the user proceed (operator review happens out of band,
 *   e.g. the screening review queue).
 *
 * Data minimization: the request payload is the public address, its type
 * (account vs contract), and the context (`create` | `claim`) — nothing
 * else. Amounts are sent only when the operator explicitly enables
 * `includeAmount` (docs warn against it); names/PII are never sent because
 * StreamPay does not have them. Results live in component state for the
 * session only and are never persisted by this module.
 *
 * No API keys in the client bundle: the browser only ever calls the
 * operator's proxy URL. The proxy (a Next.js server route or an operator
 * service) holds the provider credential server-side and translates to the
 * provider's API. See docs/SCREENING.md.
 */

import { StrKey } from "@stellar/stellar-sdk";

export type ScreeningOutcome = "allow" | "review" | "block";
export type ScreeningFailMode = "fail-closed" | "warn-only";
export type ScreeningContext = "create" | "claim";
export type ScreeningAddressType = "account" | "contract";

export interface ScreeningHookConfig {
  /** Operator proxy URL. Empty/undefined = screening disabled, no calls. */
  proxyUrl?: string;
  /** Explicit failure mode. Defaults to fail-closed when enabled. */
  failMode?: ScreeningFailMode;
  /** Per-request timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /**
   * Send the stream/claim amount (smallest units, decimal string) to the
   * provider. Default false; operators should leave this off unless their
   * provider contract requires it — amounts are financial data.
   */
  includeAmount?: boolean;
  /** Operator appeal/contact shown on a block. Placeholder if unset. */
  appealContact?: string;
}

export interface ResolvedScreeningConfig {
  enabled: boolean;
  proxyUrl: string;
  failMode: ScreeningFailMode;
  timeoutMs: number;
  includeAmount: boolean;
  appealContact?: string;
}

export const DEFAULT_SCREENING_TIMEOUT_MS = 5000;
export const DEFAULT_SCREENING_FAIL_MODE: ScreeningFailMode = "fail-closed";

/** The exact wire payload sent to the operator proxy. Nothing else. */
export interface ScreeningRequestPayload {
  address: string;
  addressType: ScreeningAddressType;
  context: ScreeningContext;
  /** Only present when the operator explicitly enabled includeAmount. */
  amount?: string;
}

export interface ScreeningHookResult {
  outcome: ScreeningOutcome;
  reasonCodes: string[];
  providerReferenceId?: string;
  screenedAt: number;
}

export class ScreeningTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Screening provider did not respond within ${timeoutMs}ms`);
    this.name = "ScreeningTimeoutError";
  }
}

export class ScreeningProviderError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ScreeningProviderError";
    this.status = status;
  }
}

export class ScreeningMalformedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScreeningMalformedResponseError";
  }
}

export class ScreeningInvalidAddressError extends Error {
  constructor(address: string) {
    super(`Not a valid Stellar account or contract address: ${address}`);
    this.name = "ScreeningInvalidAddressError";
  }
}

/** Provider-agnostic adapter: implement this to plug in any provider. */
export interface ScreeningProvider {
  screen(
    payload: ScreeningRequestPayload,
    signal: AbortSignal
  ): Promise<ScreeningHookResult>;
}

export function resolveScreeningConfig(
  config: ScreeningHookConfig = {}
): ResolvedScreeningConfig {
  const proxyUrl = config.proxyUrl?.trim() ?? "";
  return {
    enabled: proxyUrl.length > 0,
    proxyUrl,
    failMode: config.failMode ?? DEFAULT_SCREENING_FAIL_MODE,
    timeoutMs:
      config.timeoutMs && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_SCREENING_TIMEOUT_MS,
    includeAmount: config.includeAmount ?? false,
    appealContact: config.appealContact?.trim() || undefined,
  };
}

/**
 * Operator config from public env. Only non-secret settings are public:
 * the proxy URL (no key), fail mode, and the amount opt-in. The provider
 * credential lives behind the proxy, server-side.
 */
export function screeningConfigFromEnv(
  env: Record<string, string | undefined> = {
    NEXT_PUBLIC_SCREENING_PROXY_URL: process.env.NEXT_PUBLIC_SCREENING_PROXY_URL,
    NEXT_PUBLIC_SCREENING_FAIL_MODE: process.env.NEXT_PUBLIC_SCREENING_FAIL_MODE,
    NEXT_PUBLIC_SCREENING_INCLUDE_AMOUNT:
      process.env.NEXT_PUBLIC_SCREENING_INCLUDE_AMOUNT,
    NEXT_PUBLIC_SCREENING_APPEAL_CONTACT:
      process.env.NEXT_PUBLIC_SCREENING_APPEAL_CONTACT,
  }
): ResolvedScreeningConfig {
  return resolveScreeningConfig({
    proxyUrl: env.NEXT_PUBLIC_SCREENING_PROXY_URL,
    failMode:
      env.NEXT_PUBLIC_SCREENING_FAIL_MODE === "warn-only"
        ? "warn-only"
        : env.NEXT_PUBLIC_SCREENING_FAIL_MODE === "fail-closed"
          ? "fail-closed"
          : undefined,
    includeAmount: env.NEXT_PUBLIC_SCREENING_INCLUDE_AMOUNT === "true",
    appealContact: env.NEXT_PUBLIC_SCREENING_APPEAL_CONTACT,
  });
}

/** Classify an address; throws ScreeningInvalidAddressError otherwise. */
export function screeningAddressType(address: string): ScreeningAddressType {
  const trimmed = address.trim();
  if (StrKey.isValidEd25519PublicKey(trimmed)) return "account";
  if (StrKey.isValidContract(trimmed)) return "contract";
  throw new ScreeningInvalidAddressError(trimmed);
}

/**
 * Build the minimized payload. Amount is included only when the operator
 * explicitly enabled it AND a value was supplied.
 */
export function buildScreeningPayload(
  config: ResolvedScreeningConfig,
  input: { address: string; context: ScreeningContext; amount?: string }
): ScreeningRequestPayload {
  const address = input.address.trim();
  const payload: ScreeningRequestPayload = {
    address,
    addressType: screeningAddressType(address),
    context: input.context,
  };
  if (config.includeAmount && input.amount !== undefined) {
    payload.amount = input.amount;
  }
  return payload;
}

const OUTCOME_ALIASES: Record<string, ScreeningOutcome> = {
  allow: "allow",
  clear: "allow",
  review: "review",
  inconclusive: "review",
  flagged: "review",
  block: "block",
  blocked: "block",
  deny: "block",
};

/**
 * Validate/normalize a provider response. Malformed or partial responses
 * throw ScreeningMalformedResponseError — never guess an outcome.
 * Accepts `{ outcome, reasonCodes?, providerReferenceId? }` (also the
 * review-queue spellings clear/inconclusive/flagged via `status`).
 */
export function parseScreeningResponse(
  body: unknown,
  now: number = Date.now()
): ScreeningHookResult {
  if (typeof body !== "object" || body === null) {
    throw new ScreeningMalformedResponseError("Screening response was not an object");
  }
  const record = body as Record<string, unknown>;
  const rawOutcome = record.outcome ?? record.status;
  if (typeof rawOutcome !== "string") {
    throw new ScreeningMalformedResponseError("Screening response had no outcome");
  }
  const outcome = OUTCOME_ALIASES[rawOutcome.toLowerCase()];
  if (!outcome) {
    throw new ScreeningMalformedResponseError(
      `Unknown screening outcome: ${rawOutcome}`
    );
  }
  let reasonCodes: string[] = [];
  if (record.reasonCodes !== undefined) {
    if (
      !Array.isArray(record.reasonCodes) ||
      record.reasonCodes.some((code) => typeof code !== "string")
    ) {
      throw new ScreeningMalformedResponseError(
        "Screening reasonCodes was not a string array"
      );
    }
    reasonCodes = record.reasonCodes as string[];
  }
  const providerReferenceId =
    typeof record.providerReferenceId === "string"
      ? record.providerReferenceId
      : undefined;
  return { outcome, reasonCodes, providerReferenceId, screenedAt: now };
}

/**
 * Default adapter: POST the minimized payload to the operator proxy.
 * The proxy holds the provider API key server-side; nothing secret is
 * sent from or stored in the browser.
 */
export function createProxyScreeningProvider(
  proxyUrl: string,
  fetchImpl: typeof fetch = fetch
): ScreeningProvider {
  return {
    async screen(payload, signal) {
      let response: Response;
      try {
        response = await fetchImpl(proxyUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new ScreeningProviderError(
          error instanceof Error ? error.message : "Screening request failed"
        );
      }
      if (!response.ok) {
        throw new ScreeningProviderError(
          `Screening proxy responded ${response.status}`,
          response.status
        );
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ScreeningMalformedResponseError(
          "Screening proxy did not return JSON"
        );
      }
      return parseScreeningResponse(body);
    },
  };
}

export type ScreeningGateState =
  | { kind: "disabled" }
  | { kind: "idle" }
  | { kind: "pending"; address: string }
  | { kind: "result"; address: string; result: ScreeningHookResult }
  | { kind: "error"; address: string; error: Error };

export interface ScreeningGateDecision {
  /** Whether the UI may proceed (create/claim) right now. */
  canProceed: boolean;
  /** True when proceeding is allowed but the user must see a warning. */
  warn: boolean;
}

/**
 * The gate decision, exactly per fail mode:
 * - disabled / idle (no address yet): proceed, no warning, no call made.
 * - pending: do not proceed yet (outcome unknown).
 * - allow: proceed. review: proceed with warning. block: never proceed.
 * - error/timeout/malformed: fail-closed blocks; warn-only warns + proceeds.
 */
export function screeningGateDecision(
  state: ScreeningGateState,
  failMode: ScreeningFailMode
): ScreeningGateDecision {
  switch (state.kind) {
    case "disabled":
    case "idle":
      return { canProceed: true, warn: false };
    case "pending":
      return { canProceed: false, warn: false };
    case "result":
      if (state.result.outcome === "block") return { canProceed: false, warn: true };
      if (state.result.outcome === "review") return { canProceed: true, warn: true };
      return { canProceed: true, warn: false };
    case "error":
      return failMode === "fail-closed"
        ? { canProceed: false, warn: true }
        : { canProceed: true, warn: true };
  }
}

/**
 * Run one screening with timeout. Caller owns race handling (discard stale
 * results when the address changes — see useScreeningGate).
 */
export async function runScreening(
  config: ResolvedScreeningConfig,
  provider: ScreeningProvider,
  input: { address: string; context: ScreeningContext; amount?: string }
): Promise<ScreeningHookResult> {
  const payload = buildScreeningPayload(config, input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    return await provider.screen(payload, controller.signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new ScreeningTimeoutError(config.timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
