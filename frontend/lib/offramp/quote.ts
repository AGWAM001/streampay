import type { AnchorRegistryEntry, AnchorCapability } from "./types.ts";

export type QuoteSource = "sep38" | "fee-schedule";

export interface QuoteAsset {
  code: string;
  issuer?: string;
}

export interface QuoteRequest {
  sellAsset: QuoteAsset;
  buyAsset: string;
  sellAmount: string;
  /** Decimals for sell asset (for minor-unit math). Default 7. */
  sellDecimals?: number;
  /** Decimals for buy asset. Default 2. */
  buyDecimals?: number;
}

export interface FeeComponent {
  label: string;
  amount: string;
}

export interface QuoteResult {
  anchorHomeDomain: string;
  source: QuoteSource;
  indicative: boolean;
  sellAsset: QuoteAsset;
  buyAsset: string;
  sellAmount: string;
  price: string;
  fees: FeeComponent[];
  totalReceived: string;
  quotedAt: number;
  expiresAt?: number;
  /** Reference returned by the anchor/quote (when available). */
  reference?: string;
  stale: boolean;
  error?: string;
  /** Per-anchor timeout/failure state. */
  status: "ok" | "timeout" | "error" | "excluded";
  excludeReason?: string;
}

export interface Sep38PriceResponse {
  price?: string | number;
  total_price?: string | number;
  rate?: string | number;
  fee?: { total?: string | number; fixed?: string | number; percent?: string | number };
  total?: string | number;
  expires_at?: string | number;
  [k: string]: unknown;
}

// Scale a decimal string to bigint minor units (no float).
export function toScaledBigInt(value: string, decimals: number): bigint {
  const trimmed = value.trim();
  if (!trimmed) return 0n;
  const neg = trimmed.startsWith("-");
  const abs = neg ? trimmed.slice(1) : trimmed;
  if (!/^\d*\.?\d*$/.test(abs)) throw new Error(`invalid decimal: ${value}`);
  const [whole, frac = ""] = abs.split(".");
  const fracPadded = (frac + "0".repeat(decimals)).slice(0, decimals);
  const intStr = (whole || "0") + fracPadded;
  const bi = BigInt(intStr || "0");
  return neg ? -bi : bi;
}

export function fromScaledBigInt(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = abs % divisor;
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${fracStr ? `.${fracStr}` : ""}`;
}

function decimalMul(a: string, b: string, scale: number): string {
  const pa = toScaledBigInt(a, scale);
  const pb = toScaledBigInt(b, scale);
  // result scale = scale (assume b is dimensionless price)
  const prod = pa * pb;
  const div = 10n ** BigInt(scale);
  // round down
  const q = prod / div;
  return fromScaledBigInt(q, scale);
}

function decimalSub(a: string, b: string, scale: number): string {
  const pa = toScaledBigInt(a, scale);
  const pb = toScaledBigInt(b, scale);
  return fromScaledBigInt(pa - pb, scale);
}

function decimalMulPercent(amount: string, percent: string, scale: number): string {
  // percent as decimal e.g. "0.01"
  const pa = toScaledBigInt(amount, scale);
  const pp = toScaledBigInt(percent, scale);
  const prod = pa * pp;
  const div = 10n ** BigInt(scale);
  const q = prod / div;
  return fromScaledBigInt(q, scale);
}

export async function fetchSep38Price(
  baseUrl: string,
  params: { sellAsset: string; buyAsset: string; sellAmount?: string; buyAmount?: string },
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {}
): Promise<{ raw: Sep38PriceResponse; price: string; feeTotal: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxBytes = opts.maxBytes ?? 64 * 1024;
  const u = new URL(baseUrl);
  const path = `${u.origin}${u.pathname.replace(/\/$/, "")}/price`;
  const q = new URLSearchParams();
  q.set("sell_asset", params.sellAsset);
  q.set("buy_asset", params.buyAsset);
  if (params.sellAmount !== undefined) q.set("sell_amount", params.sellAmount);
  if (params.buyAmount !== undefined) q.set("buy_amount", params.buyAmount);
  const url = `${path}?${q.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const res = await fetchImpl(url, { signal: controller.signal });
  clearTimeout(timer);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > maxBytes) throw new Error("oversized");
  const raw = JSON.parse(text) as Sep38PriceResponse;
  const price = String(raw.price ?? raw.total_price ?? raw.rate ?? "0");
  const feeTotal = String(raw.fee?.total ?? "0");
  return { raw, price, feeTotal };
}

export function hasSep38Support(cap: AnchorCapability | undefined): boolean {
  // Capability model from SEP-24 doesn't carry SEP-38 support. We probe by attempting /info? 
  // SEP-38 support is detected by a successful GET /info on the SEP-38 server. Here we assume
  // if a sep38BaseUrl is provided. Capability-based detection: check assets list non-empty? 
  return Boolean(cap);
}

export interface CompareOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Optional SEP-38 base URL per anchor home domain. */
  sep38BaseUrls?: Record<string, string>;
  /** Capability lookup: homeDomain -> AnchorCapability (from SEP-24). */
  capabilities?: Record<string, AnchorCapability>;
}

export async function compareQuotes(
  request: QuoteRequest,
  anchors: AnchorRegistryEntry[],
  opts: CompareOptions = {}
): Promise<QuoteResult[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const now = opts.now ?? Date.now;
  const sellDecimals = request.sellDecimals ?? 7;
  const buyDecimals = request.buyDecimals ?? 2;
  const sellAssetStr = request.sellAsset.issuer
    ? `${request.sellAsset.code}:${request.sellAsset.issuer}`
    : request.sellAsset.code;

  const tasks = anchors
    .filter((a) => a.enabled)
    .map(async (anchor) => {
      const base: QuoteResult = {
        anchorHomeDomain: anchor.homeDomain,
        source: "sep38",
        indicative: true,
        sellAsset: request.sellAsset,
        buyAsset: request.buyAsset,
        sellAmount: request.sellAmount,
        price: "0",
        fees: [],
        totalReceived: "0",
        quotedAt: now(),
        stale: false,
        status: "ok",
      };

      // Determine SEP-38 base URL
      const sep38Url = opts.sep38BaseUrls?.[anchor.homeDomain];
      const cap = opts.capabilities?.[anchor.homeDomain];

      // Try SEP-38 if URL provided
      if (sep38Url) {
        try {
          const { raw, price, feeTotal } = await fetchSep38Price(
            sep38Url,
            { sellAsset: sellAssetStr, buyAsset: request.buyAsset, sellAmount: request.sellAmount },
            { fetchImpl, timeoutMs }
          );
          const total = decimalSub(decimalMul(request.sellAmount, price, buyDecimals), feeTotal, buyDecimals);
          // extreme fee percent check: if feeTotal >= totalReceived*? flag via status? We'll flag if effective fee > 100%
          return {
            ...base,
            source: "sep38",
            price,
            fees: feeTotal !== "0" ? [{ label: "anchor fee", amount: feeTotal }] : [],
            totalReceived: total,
            quotedAt: now(),
            reference: (() => {
              const r = raw as { id?: unknown; quote_id?: unknown; reference?: unknown };
              const v = r.id ?? r.quote_id ?? r.reference;
              return v === undefined || v === null || v === "" ? undefined : String(v);
            })(),
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
          // Fallback to fee-schedule if capability present
          if (cap) {
            return feeScheduleEstimate(anchor, request, cap, sellDecimals, buyDecimals, now, msg);
          }
          return { ...base, status: isTimeout ? "timeout" : "error", error: msg, totalReceived: "0" };
        }
      }

      // No SEP-38 URL: use fee-schedule fallback if capability present
      if (cap) {
        return feeScheduleEstimate(anchor, request, cap, sellDecimals, buyDecimals, now);
      }

      return { ...base, status: "excluded", excludeReason: "no capability/quote support", totalReceived: "0", source: "sep38" };
    });

  const results = await Promise.all(tasks) as QuoteResult[];

  // Ranking: by totalReceived desc (scaled). Errors/timeouts/excluded go last.
  const scored = results.map((r) => {
    let score = 0n;
    try {
      score = toScaledBigInt(r.totalReceived || "0", request.buyDecimals ?? 2);
    } catch {
      score = 0n;
    }
    return { r, score };
  });
  scored.sort((a, b) => {
    // errors last
    const aErr = a.r.status !== "ok" ? 1 : 0;
    const bErr = b.r.status !== "ok" ? 1 : 0;
    if (aErr !== bErr) return aErr - bErr;
    if (b.score > a.score) return 1;
    if (b.score < a.score) return -1;
    return 0;
  });

  // Flag extreme fee percent: if totalReceived negative or zero while sellAmount>0, mark error? 
  return scored.map((s) => s.r as QuoteResult);
}

function feeScheduleEstimate(
  anchor: AnchorRegistryEntry,
  request: QuoteRequest,
  cap: AnchorCapability,
  sellDecimals: number,
  buyDecimals: number,
  now: () => number,
  note?: string
): QuoteResult {
  const asset = cap.assets.find((a) => a.code === request.sellAsset.code && (request.sellAsset.issuer ? a.issuer === request.sellAsset.issuer : true));
  if (!asset) {
    return {
      anchorHomeDomain: anchor.homeDomain,
      source: "fee-schedule",
      indicative: true,
      sellAsset: request.sellAsset,
      buyAsset: request.buyAsset,
      sellAmount: request.sellAmount,
      price: "0",
      fees: [],
      totalReceived: "0",
      quotedAt: now(),
      stale: false,
      status: "excluded",
      excludeReason: "asset not supported",
      error: note,
    };
  }
  if (!asset.enabled) {
    return {
      anchorHomeDomain: anchor.homeDomain,
      source: "fee-schedule",
      indicative: true,
      sellAsset: request.sellAsset,
      buyAsset: request.buyAsset,
      sellAmount: request.sellAmount,
      price: "0",
      fees: [],
      totalReceived: "0",
      quotedAt: now(),
      stale: false,
      status: "excluded",
      excludeReason: "asset disabled",
      error: note,
    };
  }
  // min/max clamping
  let excludeReason: string | undefined;
  if (asset.minAmount) {
    try {
      if (toScaledBigInt(request.sellAmount, sellDecimals) < toScaledBigInt(asset.minAmount, sellDecimals)) {
        excludeReason = "below minimum";
      }
    } catch {}
  }
  if (!excludeReason && asset.maxAmount) {
    try {
      if (toScaledBigInt(request.sellAmount, sellDecimals) > toScaledBigInt(asset.maxAmount, sellDecimals)) {
        excludeReason = "above maximum";
      }
    } catch {}
  }
  if (excludeReason) {
    return {
      anchorHomeDomain: anchor.homeDomain,
      source: "fee-schedule",
      indicative: true,
      sellAsset: request.sellAsset,
      buyAsset: request.buyAsset,
      sellAmount: request.sellAmount,
      price: "0",
      fees: [],
      totalReceived: "0",
      quotedAt: now(),
      stale: false,
      status: "excluded",
      excludeReason,
      error: note,
    };
  }

  const fixed = asset.feeFixed || "0";
  const percent = asset.feePercent || "0";
  const percentFee = decimalMulPercent(request.sellAmount, percent, sellDecimals);
  const totalFee = fromScaledBigInt(
    toScaledBigInt(fixed, sellDecimals) + toScaledBigInt(percentFee, sellDecimals),
    sellDecimals
  );
  const net = decimalSub(request.sellAmount, totalFee, sellDecimals);

  // extreme fee flag: if net <= 0 while sellAmount > 0, mark error but still result
  let status: QuoteResult["status"] = "ok";
  let error = note;
  try {
    if (toScaledBigInt(request.sellAmount, sellDecimals) > 0n && toScaledBigInt(net, sellDecimals) <= 0n) {
      status = "error";
      error = "extreme fee (>100% effective)";
    }
  } catch {}

  return {
    anchorHomeDomain: anchor.homeDomain,
    source: "fee-schedule",
    indicative: true,
    sellAsset: request.sellAsset,
    buyAsset: request.buyAsset,
    sellAmount: request.sellAmount,
    price: "0",
    fees: [
      { label: "fixed fee (anchor)", amount: fixed },
      { label: "percent fee (anchor)", amount: percentFee },
    ],
    totalReceived: net,
    quotedAt: now(),
    stale: cap.stale ?? false,
    status,
    error,
  };
}
