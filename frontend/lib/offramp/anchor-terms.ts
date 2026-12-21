/**
 * Read-only lookup of an anchor's current withdrawal terms via SEP-24
 * `GET {transferServer}/info`. Never sends credentials or user data, and
 * never custodies anything: failures map to "unavailable" so an unreachable
 * anchor is never reported as a terms change.
 */
import type { AnchorTerms, TermsLookup } from "./preference-terms";

export type TermsFetcher = (transferServer: string, asset: string) => Promise<TermsLookup>;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

export function parseInfoResponse(body: unknown, asset: string): TermsLookup {
  const withdraw = (body as { withdraw?: Record<string, unknown> } | null)?.withdraw;
  if (!withdraw || typeof withdraw !== "object") return { status: "unavailable" };
  const entry = withdraw[asset] as Record<string, unknown> | undefined;
  if (!entry || entry.enabled === false) return { status: "delisted" };
  const terms: AnchorTerms = {
    feeFixed: num(entry.fee_fixed) ?? 0,
    feePercent: num(entry.fee_percent) ?? 0,
    minAmount: num(entry.min_amount),
    maxAmount: num(entry.max_amount),
  };
  return { status: "ok", terms };
}

export const fetchAnchorTerms: TermsFetcher = async (transferServer, asset) => {
  try {
    const url = `${transferServer.replace(/\/+$/, "")}/info`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return { status: "unavailable" };
    return parseInfoResponse(await res.json(), asset);
  } catch {
    return { status: "unavailable" };
  }
};
