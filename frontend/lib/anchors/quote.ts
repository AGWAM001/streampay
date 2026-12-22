/**
 * SEP-38 firm quotes for SEP-31 payouts (issue #1013).
 *
 * A quote is executable only until `expires_at`. Expired quotes are
 * rejected at fetch time and re-checked at submission time, so a quote
 * that expires between the user's confirmation and the SEP-31 create
 * call blocks the payout until a fresh quote is fetched — the stale
 * rate is never submitted.
 */

import {
  AnchorDiscoveryError,
  AnchorHttpError,
  type AnchorFetch,
} from "./discovery";

export class QuoteExpiredError extends Error {
  readonly expiresAt: string;
  constructor(expiresAt: string) {
    super(
      `The anchor quote expired at ${expiresAt}. Fetch a fresh quote ` +
        `and confirm again; the expired rate was not submitted.`
    );
    this.name = "QuoteExpiredError";
    this.expiresAt = expiresAt;
  }
}

export interface Sep38FirmQuote {
  source: "live_anchor";
  id: string;
  expiresAt: string;
  expiresAtMs: number;
  /** sell_amount / buy_amount, decimal string as returned by the anchor. */
  price: string;
  totalPrice: string;
  sellAsset: string;
  sellAmount: string;
  buyAsset: string;
  buyAmount: string;
  feeTotal?: string;
  feeAsset?: string;
  feeDetails: Array<{ name?: string; amount: string; description?: string }>;
  fetchedAtMs: number;
}

export interface Sep38QuoteRequest {
  /** e.g. `stellar:USDC:G...` */
  sellAsset: string;
  /** e.g. `iso4217:NGN` */
  buyAsset: string;
  /** Exactly one of sellAmount / buyAmount, decimal string. */
  sellAmount?: string;
  buyAmount?: string;
  countryCode?: string;
  expireAfter?: string;
}

const DECIMAL_RE = /^\d+(\.\d+)?$/;

function requirePositiveDecimal(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !DECIMAL_RE.test(value.trim()) ||
    !/[1-9]/.test(value)
  ) {
    throw new AnchorDiscoveryError(
      `Anchor returned an invalid ${field}; refusing to use the quote.`
    );
  }
  return value.trim();
}

export function parseSep38FirmQuote(
  raw: unknown,
  req: Sep38QuoteRequest,
  nowMs: number
): Sep38FirmQuote {
  if (!raw || typeof raw !== "object") {
    throw new AnchorDiscoveryError(
      "Anchor quote response is malformed (not an object); refusing to use it."
    );
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.id !== "string" || !data.id) {
    throw new AnchorDiscoveryError(
      "Anchor quote response is malformed (missing id); refusing to use it."
    );
  }
  if (
    typeof data.sell_asset === "string" &&
    data.sell_asset !== req.sellAsset
  ) {
    throw new AnchorDiscoveryError(
      "Anchor quote sell_asset does not match the request; refusing to use it."
    );
  }
  if (typeof data.buy_asset === "string" && data.buy_asset !== req.buyAsset) {
    throw new AnchorDiscoveryError(
      "Anchor quote buy_asset does not match the request; refusing to use it."
    );
  }
  const expiresAt = typeof data.expires_at === "string" ? data.expires_at : "";
  const expiresAtMs = Date.parse(expiresAt);
  if (!expiresAt || Number.isNaN(expiresAtMs)) {
    throw new AnchorDiscoveryError(
      "Anchor quote has no valid expires_at; refusing to treat it as executable."
    );
  }
  if (expiresAtMs <= nowMs) throw new QuoteExpiredError(expiresAt);

  const fee = (data.fee ?? {}) as Record<string, unknown>;
  const feeDetailsRaw = Array.isArray(fee.details) ? fee.details : [];
  return {
    source: "live_anchor",
    id: data.id,
    expiresAt,
    expiresAtMs,
    price: requirePositiveDecimal(data.price, "price"),
    totalPrice: requirePositiveDecimal(data.total_price, "total_price"),
    sellAsset: req.sellAsset,
    sellAmount: requirePositiveDecimal(data.sell_amount, "sell_amount"),
    buyAsset: req.buyAsset,
    buyAmount: requirePositiveDecimal(data.buy_amount, "buy_amount"),
    feeTotal:
      typeof fee.total === "string" && DECIMAL_RE.test(fee.total)
        ? fee.total
        : undefined,
    feeAsset: typeof fee.asset === "string" ? fee.asset : undefined,
    feeDetails: feeDetailsRaw
      .filter(
        (d): d is Record<string, unknown> =>
          typeof d === "object" && d !== null
      )
      .map((d) => ({
        name: typeof d.name === "string" ? d.name : undefined,
        amount: typeof d.amount === "string" ? d.amount : "0",
        description:
          typeof d.description === "string" ? d.description : undefined,
      })),
    fetchedAtMs: nowMs,
  };
}

export function isQuoteExpired(
  quote: Pick<Sep38FirmQuote, "expiresAtMs">,
  nowMs: number
): boolean {
  return quote.expiresAtMs <= nowMs;
}

/** Whole seconds left on the quote; 0 once expired (never negative). */
export function quoteSecondsRemaining(
  quote: Pick<Sep38FirmQuote, "expiresAtMs">,
  nowMs: number
): number {
  return Math.max(0, Math.ceil((quote.expiresAtMs - nowMs) / 1000));
}

/** Throws `QuoteExpiredError` when the quote is no longer executable. */
export function assertQuoteUsable(
  quote: Sep38FirmQuote,
  nowMs: number
): void {
  if (isQuoteExpired(quote, nowMs)) throw new QuoteExpiredError(quote.expiresAt);
}

/** `POST {quoteServer}/quote` with SEP-38 context `sep31`. */
export async function fetchSep38FirmQuote(args: {
  quoteServer: string;
  request: Sep38QuoteRequest;
  authToken?: string;
  fetchFn?: AnchorFetch;
  nowMs?: number;
  timeoutMs?: number;
}): Promise<Sep38FirmQuote> {
  const { request: req } = args;
  if (!req.sellAsset?.trim() || !req.buyAsset?.trim()) {
    throw new AnchorDiscoveryError("sellAsset and buyAsset are required.");
  }
  const hasSell = Boolean(req.sellAmount);
  const hasBuy = Boolean(req.buyAmount);
  if (hasSell === hasBuy) {
    throw new AnchorDiscoveryError(
      "Exactly one of sellAmount / buyAmount is required for a SEP-38 quote."
    );
  }
  requirePositiveDecimal(req.sellAmount ?? req.buyAmount, "requested amount");

  const fetchFn = args.fetchFn ?? globalThis.fetch;
  const nowMs = args.nowMs ?? Date.now();
  let res: Response;
  try {
    res = await fetchFn(`${args.quoteServer.replace(/\/+$/, "")}/quote`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(args.authToken
          ? { Authorization: `Bearer ${args.authToken}` }
          : {}),
      },
      body: JSON.stringify({
        sell_asset: req.sellAsset.trim(),
        buy_asset: req.buyAsset.trim(),
        ...(hasSell
          ? { sell_amount: req.sellAmount }
          : { buy_amount: req.buyAmount }),
        context: "sep31",
        ...(req.countryCode ? { country_code: req.countryCode } : {}),
        ...(req.expireAfter ? { expire_after: req.expireAfter } : {}),
      }),
      signal: AbortSignal.timeout(args.timeoutMs ?? 10_000),
    });
  } catch (err) {
    throw new AnchorDiscoveryError(
      `Network error requesting anchor quote: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!res.ok) {
    throw new AnchorHttpError(
      res.status,
      res.status === 401 || res.status === 403
        ? `Anchor quote returned HTTP ${res.status}: a valid SEP-10 token ` +
            `from your anchor session is required. No quote was fetched.`
        : `Anchor quote returned HTTP ${res.status}. No quote was fetched.`
    );
  }
  return parseSep38FirmQuote(
    await res.json().catch(() => null),
    req,
    nowMs
  );
}
