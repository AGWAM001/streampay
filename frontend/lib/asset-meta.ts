/**
 * Extended asset metadata resolution for issue #864.
 *
 * Extends the base AssetMeta (code + decimals in stellar.ts) with:
 * - issuer (classic asset Stellar address, or absent for native/Soroban-only)
 * - contractId (the token's C… contract address)
 * - homeDomain (from issuer account, HTTPS-only lookup, bounded wait)
 * - trustlineStatus: the connected account's trustline state on the asset
 *
 * Network-aware: clearing is keyed by NETWORK_LABEL so a network switch
 * invalidates cached facts. clearAssetMetaCache (stellar.ts) is called
 * externally; we expose clearExtendedAssetMetaCache for the extended cache.
 */

import { NETWORK_LABEL, isNativeXlm } from "./stellar";
import { deriveKind, mapTrustlineStatus } from "./asset-meta-helpers.ts";
export { deriveKind, mapTrustlineStatus } from "./asset-meta-helpers.ts";

/** Trustline state from the perspective of a known connected account. */
export type TrustlineStatus =
  | "none"       // account has no trustline for this asset
  | "exists"     // trustline exists but not yet fully authorized
  | "authorized" // trustline exists and is authorized
  | "unknown";   // wallet not connected or read failed

/** The token category for rendering decisions. */
export type TokenKind =
  | "native"         // native XLM
  | "classic"        // classic Stellar asset wrapped in a SAC
  | "soroban-native" // pure Soroban token (no classic issuer/trustline concept)
  | "unknown";       // metadata could not be resolved

export interface ExtendedAssetMeta {
  /** Asset code (e.g. "USDC", "XLM"). */
  code: string;
  /** Decimal precision (e.g. 7 for XLM/USDC). */
  decimals: number;
  /** Token contract id (C… address). */
  contractId: string;
  /** Classic asset issuer (G… address), absent for native or pure Soroban tokens. */
  issuer?: string;
  /** Issuer's home_domain from the Stellar network, absent when unavailable. */
  homeDomain?: string;
  /** Connected account's trustline state, or 'unknown' when wallet not connected. */
  trustlineStatus: TrustlineStatus;
  /**
   * Whether metadata resolution succeeded. False means at least one piece of
   * identity is unverified — the card must render as unverified.
   */
  verified: boolean;
  /** Categorises the token for rendering decisions. */
  kind: TokenKind;
}

/** Horizon base URL — read from env, falls back to testnet public. */
const HORIZON_URL =
  process.env.NEXT_PUBLIC_HORIZON_URL ||
  (process.env.NEXT_PUBLIC_NETWORK === "PUBLIC"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org");

/** Timeout for home_domain lookups — informational only, so kept short. */
const HOME_DOMAIN_TIMEOUT_MS = 4_000;

type CacheEntry = { meta: ExtendedAssetMeta; network: string };

/** Per-session in-memory cache, keyed by `contractId:accountAddress`. */
const extendedCache = new Map<string, CacheEntry>();
const pendingExtended = new Map<string, Promise<ExtendedAssetMeta>>();

function cacheKey(contractId: string, account: string | undefined): string {
  return `${contractId}:${account ?? ""}`;
}

/** Clears the extended asset metadata cache (call on network switch). */
export function clearExtendedAssetMetaCache(): void {
  extendedCache.clear();
  pendingExtended.clear();
}

/**
 * Looks up an issuer account via Horizon to get home_domain.
 * Returns undefined on any failure or timeout — informational only, never blocks.
 */
async function fetchHomeDomain(issuer: string): Promise<string | undefined> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOME_DOMAIN_TIMEOUT_MS);
    const url = `${HORIZON_URL}/accounts/${encodeURIComponent(issuer)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      // No credentials, no cookies — read-only public endpoint.
      credentials: "omit",
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return undefined;
    const data = (await res.json()) as { home_domain?: string };
    if (typeof data.home_domain === "string" && data.home_domain.trim()) {
      return data.home_domain.trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Result of an issuer check simulation.
 *
 * - `{ checked: true; issuer: string }` — simulation ran, contract is a SAC.
 * - `{ checked: true; issuer: null }` — simulation ran, contract has no issuer
 *   method; it is a pure Soroban token.
 * - `{ checked: false }` — simulation could not run (RPC unavailable, network
 *   misconfiguration, etc.); the caller must NOT label the token as verified.
 */
type IssuerCheckResult =
  | { checked: true; issuer: string | null }
  | { checked: false };

/**
 * Determines whether a token contract is a classic Stellar Asset Contract (SAC)
 * and returns the classic issuer address if so.
 *
 * SAC contracts expose an `issuer()` method; pure Soroban tokens do not.
 * We detect this via Soroban simulation. When the simulation cannot run
 * (e.g. no RPC URL configured for the current network), we return
 * `checked: false` so the caller can mark the result as unverified.
 */
async function fetchClassicIssuer(contractId: string): Promise<IssuerCheckResult> {
  try {
    // Dynamic import keeps the heavy Stellar SDK out of the extended bundle
    // path when only native-XLM metadata is needed.
    const { simulateTokenRead } = await import("./stellar-token-sim");
    const issuer = await simulateTokenRead(contractId, "issuer");
    return { checked: true, issuer: issuer ?? null };
  } catch {
    // simulateTokenRead throws when no RPC URL is configured for the network.
    // Surface that as an unchecked result so we never label an unverified
    // token as "Soroban-native verified".
    return { checked: false };
  }
}

/**
 * Reads the connected account's trustline status for a classic asset.
 * Uses the Horizon accounts endpoint — read-only, never creates a trustline.
 */
async function fetchTrustlineStatus(
  issuer: string,
  code: string,
  account: string
): Promise<TrustlineStatus> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOME_DOMAIN_TIMEOUT_MS);
    const url = `${HORIZON_URL}/accounts/${encodeURIComponent(account)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: "omit",
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return "unknown";
    const data = (await res.json()) as {
      balances?: Array<{
        asset_type: string;
        asset_code?: string;
        asset_issuer?: string;
        is_authorized?: boolean;
      }>;
    };
    if (!Array.isArray(data.balances)) return "unknown";
    return mapTrustlineStatus(data.balances, code, issuer);
  } catch {
    return "unknown";
  }
}

/**
 * Fetches extended asset metadata for a token contract.
 *
 * - `contractId`: the token's C… address (or the NATIVE_XLM sentinel "native").
 * - `connectedAccount`: the wallet's public key, for trustline status.
 *
 * Results are cached per (contractId, connectedAccount) pair, keyed by
 * NETWORK_LABEL so a network switch gets fresh facts.
 *
 * Never throws — a failed resolution returns `verified: false` so the card
 * renders as unverified without blocking form use.
 */
export async function fetchExtendedAssetMeta(
  contractId: string,
  connectedAccount?: string
): Promise<ExtendedAssetMeta> {
  // --- Native XLM ---
  if (
    !contractId ||
    contractId === "native" ||
    contractId.toLowerCase() === "native" ||
    isNativeXlm(contractId)
  ) {
    // Resolve the actual SAC contract id for display.
    let resolvedId = contractId;
    try {
      const { tokenContractId, NATIVE_XLM } = await import("./stellar");
      resolvedId = tokenContractId(NATIVE_XLM);
    } catch {
      // keep whatever was passed
    }
    return {
      code: "XLM",
      decimals: 7,
      contractId: resolvedId,
      trustlineStatus: "unknown", // XLM has no trustline concept
      verified: true,
      kind: "native",
    };
  }

  const key = cacheKey(contractId, connectedAccount);
  const cached = extendedCache.get(key);
  if (cached && cached.network === NETWORK_LABEL) {
    return cached.meta;
  }

  if (pendingExtended.has(key)) {
    return pendingExtended.get(key)!;
  }

  const req = resolveExtendedMeta(contractId, connectedAccount).then((meta) => {
    extendedCache.set(key, { meta, network: NETWORK_LABEL });
    pendingExtended.delete(key);
    return meta;
  }).catch((): ExtendedAssetMeta => {
    pendingExtended.delete(key);
    return {
      code: contractId.length > 8
        ? `${contractId.slice(0, 4)}…${contractId.slice(-4)}`
        : contractId || "TOKEN",
      decimals: 7,
      contractId,
      trustlineStatus: "unknown",
      verified: false,
      kind: "unknown",
    };
  });

  pendingExtended.set(key, req);
  return req;
}

async function resolveExtendedMeta(
  contractId: string,
  connectedAccount?: string
): Promise<ExtendedAssetMeta> {
  // Base metadata (code, decimals) from existing fetchAssetMeta
  const { fetchAssetMeta } = await import("./stellar");
  const base = await fetchAssetMeta(contractId);

  // Attempt to discover a classic issuer (SAC detection).
  // If the check could not run (e.g. no RPC URL on mainnet), mark as unverified
  // rather than silently labelling the token "soroban-native verified".
  const issuerResult = await fetchClassicIssuer(contractId);

  if (!issuerResult.checked) {
    // Simulation unavailable — we cannot distinguish a SAC from a pure Soroban
    // token. Return unverified so the card warns the user.
    return {
      code: base.code,
      decimals: base.decimals,
      contractId,
      trustlineStatus: "unknown",
      verified: false,
      kind: "unknown",
    };
  }

  const issuer = issuerResult.issuer;
  const kind: TokenKind = deriveKind(issuer, false);

  // Home domain — only for classic assets with a known issuer
  let homeDomain: string | undefined;
  if (issuer) {
    homeDomain = await fetchHomeDomain(issuer);
  }

  // Trustline status — only for classic assets with a known issuer and connected wallet
  let trustlineStatus: TrustlineStatus = "unknown";
  if (issuer && connectedAccount) {
    trustlineStatus = await fetchTrustlineStatus(issuer, base.code, connectedAccount);
  }

  return {
    code: base.code,
    decimals: base.decimals,
    contractId,
    issuer: issuer ?? undefined,
    homeDomain,
    trustlineStatus,
    verified: true,
    kind,
  };
}

/**
 * Returns cached extended metadata synchronously, or null if not yet resolved.
 * Used for immediate rendering without async suspension.
 */
export function getCachedExtendedAssetMeta(
  contractId: string,
  connectedAccount?: string
): ExtendedAssetMeta | null {
  if (
    !contractId ||
    contractId === "native" ||
    contractId.toLowerCase() === "native" ||
    isNativeXlm(contractId)
  ) {
    return {
      code: "XLM",
      decimals: 7,
      contractId,
      trustlineStatus: "unknown",
      verified: true,
      kind: "native",
    };
  }
  const key = cacheKey(contractId, connectedAccount);
  const entry = extendedCache.get(key);
  if (entry && entry.network === NETWORK_LABEL) return entry.meta;
  return null;
}
