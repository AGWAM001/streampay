/**
 * Pure helper functions for asset metadata classification.
 *
 * Extracted into a standalone module so they can be unit-tested under the
 * Node test runner (node:test) without pulling in the Stellar SDK or Next.js
 * dependencies that asset-meta.ts carries.
 */

/** @see TokenKind in asset-meta.ts */
type TokenKind = "native" | "classic" | "soroban-native" | "unknown";

/** @see TrustlineStatus in asset-meta.ts */
type TrustlineStatus = "none" | "exists" | "authorized" | "unknown";

/**
 * Determines the token kind from the issuer check result and whether the
 * token is native XLM.
 */
export function deriveKind(
  issuer: string | null,
  isNativeToken: boolean
): TokenKind {
  if (isNativeToken) return "native";
  if (issuer) return "classic";
  return "soroban-native";
}

/**
 * Maps a Horizon balances array to a TrustlineStatus for a given asset.
 */
export function mapTrustlineStatus(
  balances:
    | Array<{
        asset_code?: string;
        asset_issuer?: string;
        is_authorized?: boolean;
      }>
    | undefined,
  code: string,
  issuer: string
): TrustlineStatus {
  if (!balances) return "unknown";
  for (const bal of balances) {
    if (bal.asset_code === code && bal.asset_issuer === issuer) {
      return bal.is_authorized ? "authorized" : "exists";
    }
  }
  return "none";
}
