/**
 * Anchor-agnostic off-ramp foundation types.
 *
 * All money amounts are decimal strings or bigint — never floats.
 */

export type Network = "testnet" | "mainnet" | "futurenet" | string;

export interface AnchorRegistryEntry {
  /** Home domain used for SEP-1 discovery (e.g. "anchor.example.com"). */
  homeDomain: string;
  /** Human-readable display name (not a partner/availability commitment). */
  displayName: string;
  /** Stellar network this anchor entry targets. */
  network: Network;
  /** Whether the anchor is enabled for use. */
  enabled: boolean;
  /** Optional allow-list of registrable domains for SEP-1 URL validation. */
  allowedDomains?: string[];
}

export type DiscoveryState =
  | { status: "ok" }
  | { status: "unreachable"; reason: string }
  | { status: "malformed_toml"; reason: string }
  | { status: "missing_sep24"; reason: string }
  | { status: "invalid_url"; reason: string }
  | { status: "ssrf_blocked"; reason: string }
  | { status: "oversized"; reason: string }
  | { status: "timeout"; reason: string };

export interface Sep1Info {
  homeDomain: string;
  transferServerSep24?: string;
  webAuthEndpoint?: string;
  signingKey?: string;
  currencies: string[];
  raw: Record<string, unknown>;
}

export interface DiscoveryResult {
  state: DiscoveryState;
  info?: Sep1Info;
  fetchedAt: number;
}

export interface CapabilityAsset {
  /** Asset code (e.g. "USDC"). */
  code: string;
  /** Asset issuer (Stellar public key / contract id). */
  issuer: string;
  /** Fixed fee in buy asset units, as decimal string. */
  feeFixed: string;
  /** Percent fee as decimal string (e.g. "0.01" = 1%). */
  feePercent: string;
  /** Minimum amount (sell asset) as decimal string, if any. */
  minAmount?: string;
  /** Maximum amount (sell asset) as decimal string, if any. */
  maxAmount?: string;
  /** Whether withdrawals are enabled for this asset. */
  enabled: boolean;
}

export interface AnchorCapability {
  homeDomain: string;
  transferServer: string;
  assets: CapabilityAsset[];
  /** Epoch ms when fetched. */
  fetchedAt: number;
  /** TTL in ms. */
  ttlMs: number;
  /** Whether the cached entry is considered stale. */
  stale?: boolean;
}

export type CapabilityState =
  | { status: "ok"; capability: AnchorCapability }
  | { status: "unreachable"; reason: string }
  | { status: "malformed"; reason: string }
  | { status: "asset_not_supported"; reason: string; assetCode?: string; assetIssuer?: string }
  | { status: "disabled"; reason: string };

export interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
  ttlMs: number;
}
