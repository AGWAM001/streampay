/**
 * Pure suggestion logic for dust balances across stream assets.
 *
 * The thresholds come from the economics documented in
 * `docs/DUST_ECONOMICS.md` and mirrored in `lib/withdrawal.ts`:
 *
 * - `MIN_CLAIM_AMOUNT` (1_000_000 base units, 0.1 token at 7 decimals) is
 *   the smallest single `withdraw` / `withdraw_max` while a stream accrues.
 * - `MIN_STREAM_DEPOSIT` (10_000_000 base units, 1 token at 7 decimals) is
 *   the smallest deposit any creation path accepts.
 *
 * A dust threshold is configurable between those two documented bounds. Each
 * suggestion is tied to one real stream and its exact available balance, so a
 * claim action can use the real stream id and amount. Suggestions are grouped
 * by asset for display, ranked by value, and capped at
 * `MAX_DUST_SUGGESTIONS`.
 *
 * This module performs no I/O and imports only pure constants, so it runs in
 * tests and in the browser alike. All amounts stay in the token's smallest
 * unit (BigInt-exact); no FX conversion is attempted.
 */
import { MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT } from "./withdrawal";

export { MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT };

/** Default dust threshold (aligns with the contract claim floor). */
export const DEFAULT_DUST_THRESHOLD = MIN_CLAIM_AMOUNT;
export const DEFAULT_THRESHOLD = DEFAULT_DUST_THRESHOLD;
export const DUST_THRESHOLD_DEFAULT = DEFAULT_DUST_THRESHOLD;

/** Hard bounds for a user-configurable threshold (documented range). */
export const MIN_DUST_THRESHOLD = MIN_CLAIM_AMOUNT;
export const MAX_DUST_THRESHOLD = MIN_STREAM_DEPOSIT;
export const DUST_THRESHOLD_MIN = MIN_DUST_THRESHOLD;
export const DUST_THRESHOLD_MAX = MAX_DUST_THRESHOLD;

/** Cap used by the logic and UI for long asset lists. */
export const MAX_DUST_SUGGESTIONS = 50;
export const DUST_PAGE_SIZE = 20;

export type DustAction = "claim-now" | "wait" | "ignore";
export type DustClassification = DustAction;
export type DustSuggestionAction = DustAction;

export interface DustAssetMeta {
  code?: string;
  decimals?: number;
  unverified?: boolean;
}

export interface DustBalanceInput {
  /** Real stream id that holds this balance. */
  streamId?: string | null;
  stream_id?: string | null;
  /** Fallback for callers that used `id` for the stream id. */
  id?: string | null;
  asset?: string | null;
  token?: string | null;
  mint?: string | null;
  balance?: bigint | string | number | null;
  claimable?: bigint | string | number | null;
  amount?: bigint | string | number | null;
  value?: bigint | string | number | null;
  total?: bigint | string | number | null;
  meta?: DustAssetMeta | null;
  assetMeta?: DustAssetMeta | null;
  metadata?: DustAssetMeta | null;
  decimals?: number;
  code?: string;
  unverified?: boolean;
}

export type DustEntry = DustBalanceInput;
export type DustAsset = DustBalanceInput;
export type DustBalance = DustBalanceInput;

export interface DustSuggestion {
  /** Asset contract id (or the native sentinel). */
  asset: string;
  assetCode?: string;
  code?: string;
  decimals?: number;
  unverified: boolean;
  /** Real stream id for this balance. */
  streamId: string;
  /** Exact available/claimable amount for that stream, in base units. */
  amount: bigint;
  balance: bigint;
  claimable: bigint;
  action: DustAction;
  kind: DustAction;
  classification: DustAction;
  reason: string;
  message: string;
  explanation: string;
  feeStroops: number | null;
  estimatedFee: number | null;
  fee: number | null;
}

export type DustSweepSuggestion = DustSuggestion;
export type DustItem = DustSuggestion;

export interface DustAssetGroup {
  asset: string;
  assetCode?: string;
  code?: string;
  decimals?: number;
  unverified: boolean;
  total: bigint;
  suggestions: DustSuggestion[];
}

export interface DustSweepOptions {
  /** Estimated claim fee in stroops, when a fee helper has a value. */
  feeStroops?: number | null;
  fee?: number | null;
  limit?: number;
  offset?: number;
  pageSize?: number;
}

export interface NormalizedDustSweepOptions {
  feeStroops: number | null;
  limit: number;
  offset: number;
}

function toBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return 0n;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") return 0n;
    try {
      return BigInt(t);
    } catch {
      const n = Number(t);
      if (Number.isFinite(n)) return BigInt(Math.trunc(n));
      return 0n;
    }
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.amount !== undefined) return toBigInt(o.amount);
    if (o.value !== undefined) return toBigInt(o.value);
    if (o.balance !== undefined) return toBigInt(o.balance);
    if (o.claimable !== undefined) return toBigInt(o.claimable);
  }
  return 0n;
}

/** Clamps a raw threshold into the documented bounds. */
export function clampDustThreshold(
  value: bigint | number | string | null | undefined
): bigint {
  const n = toBigInt(value ?? DEFAULT_DUST_THRESHOLD);
  if (n < MIN_DUST_THRESHOLD) return MIN_DUST_THRESHOLD;
  if (n > MAX_DUST_THRESHOLD) return MAX_DUST_THRESHOLD;
  return n;
}

function normalizeFee(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.ceil(n);
}

function entryStreamId(e: DustBalanceInput): string {
  const raw = e.streamId ?? e.stream_id ?? e.id;
  return raw === null || raw === undefined ? "" : String(raw);
}

function assetKey(e: DustBalanceInput): string {
  const raw = e.asset ?? e.token ?? e.mint;
  return raw === null || raw === undefined ? "" : String(raw);
}

function entryMeta(e: DustBalanceInput): DustAssetMeta | null {
  const m = e.meta ?? e.assetMeta ?? e.metadata ?? null;
  if (m) return m;
  if (
    e.code !== undefined ||
    e.decimals !== undefined ||
    e.unverified !== undefined
  ) {
    return { code: e.code, decimals: e.decimals, unverified: e.unverified };
  }
  return null;
}

function entryAmount(e: DustBalanceInput): bigint {
  return toBigInt(e.claimable ?? e.amount ?? e.balance ?? e.value ?? e.total ?? 0);
}

function extractThreshold(input: unknown, threshold?: unknown): bigint {
  let raw: unknown = threshold;
  if (
    raw === undefined &&
    input &&
    typeof input === "object" &&
    !Array.isArray(input)
  ) {
    const o = input as Record<string, unknown>;
    raw = o.threshold ?? o.dustThreshold ?? o.dust_threshold;
  }
  if (raw === undefined) raw = DEFAULT_DUST_THRESHOLD;
  return clampDustThreshold(raw as bigint | number | string);
}

function extractFee(input: unknown, options?: DustSweepOptions): number | null {
  const fromOptions = options?.feeStroops ?? options?.fee;
  if (fromOptions !== undefined) return normalizeFee(fromOptions);
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    for (const key of [
      "feeStroops",
      "fee",
      "estimatedFee",
      "feeEstimate",
      "fee_estimate",
    ]) {
      if (o[key] !== undefined) return normalizeFee(o[key]);
    }
  }
  return null;
}

function extractEntries(input: unknown): DustBalanceInput[] {
  if (Array.isArray(input)) return input as DustBalanceInput[];
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const key of [
      "balances",
      "inputs",
      "items",
      "assets",
      "entries",
      "data",
      "suggestions",
    ]) {
      const v = o[key];
      if (Array.isArray(v)) return v as DustBalanceInput[];
    }
    const entries: DustBalanceInput[] = [];
    for (const [k, v] of Object.entries(o)) {
      if (
        k === "threshold" ||
        k === "dustThreshold" ||
        k === "dust_threshold" ||
        k === "feeStroops" ||
        k === "fee" ||
        k === "estimatedFee" ||
        k === "feeEstimate" ||
        k === "fee_estimate" ||
        k === "limit" ||
        k === "offset" ||
        k === "page" ||
        k === "pageSize"
      ) {
        continue;
      }
      if (typeof v === "bigint" || typeof v === "number" || typeof v === "string") {
        entries.push({ asset: k, amount: v as bigint | string | number });
      } else if (v && typeof v === "object") {
        const entry = v as Record<string, unknown>;
        entries.push({
          ...(entry as DustBalanceInput),
          asset: (entry.asset as string | undefined) ?? k,
        });
      }
    }
    return entries;
  }
  return [];
}

function finiteNonNegative(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

/**
 * Resolves options and enforces the cap. Exported so UI code can use the exact
 * same bounds as the builder.
 */
export function normalizeDustSweepOptions(
  input: unknown,
  options: DustSweepOptions = {}
): NormalizedDustSweepOptions {
  const o =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const rawLimit =
    options.limit ?? options.pageSize ?? o.limit ?? o.pageSize ?? o.page_size ?? o.cap;
  const parsedLimit = finiteNonNegative(rawLimit);
  const rawOffset = options.offset ?? o.offset ?? o.skip;
  const parsedOffset = finiteNonNegative(rawOffset);
  return {
    feeStroops: extractFee(input, options),
    limit:
      parsedLimit === null
        ? MAX_DUST_SUGGESTIONS
        : Math.min(parsedLimit, MAX_DUST_SUGGESTIONS),
    offset: parsedOffset ?? 0,
  };
}

function classify(
  amount: bigint,
  threshold: bigint,
  feeStroops: number | null
): { action: DustAction; reason: string } {
  const meetsThreshold = amount >= threshold;
  const feeTooHigh =
    feeStroops !== null && amount <= BigInt(feeStroops);

  if (meetsThreshold && !feeTooHigh) {
    return {
      action: "claim-now",
      reason:
        feeStroops === null
          ? "Balance meets the dust threshold, so claiming is worth it."
          : "Balance meets the dust threshold and is larger than the estimated fee, so claiming is worth it.",
    };
  }
  if (feeTooHigh) {
    return {
      action: "ignore",
      reason:
        "The estimated fee is at least as large as this balance, so claiming would cost more than it delivers.",
    };
  }
  return {
    action: "wait",
    reason:
      feeStroops === null
        ? "Below the dust threshold: wait until the balance reaches the threshold before claiming."
        : "Below the dust threshold but larger than the estimated fee: wait until the balance reaches the threshold.",
  };
}

export function buildDustSuggestions(
  input: unknown,
  threshold?: bigint | number | string,
  options: DustSweepOptions = {}
): DustSuggestion[] {
  const entries = extractEntries(input);
  const thr = extractThreshold(input, threshold);
  const { feeStroops, limit, offset } = normalizeDustSweepOptions(input, options);

  const suggestions: DustSuggestion[] = [];
  for (const entry of entries) {
    const asset = assetKey(entry);
    const streamId = entryStreamId(entry);
    const amount = entryAmount(entry);
    if (asset === "" || amount <= 0n) continue;

    const meta = entryMeta(entry);
    const hasCode =
      !!meta && typeof meta.code === "string" && meta.code.trim() !== "";
    const unverified = !hasCode || meta?.unverified === true;
    const code = hasCode ? meta!.code : undefined;
    const decimals = meta?.decimals;
    const { action, reason } = classify(amount, thr, feeStroops);

    suggestions.push({
      asset,
      assetCode: code,
      code,
      decimals,
      unverified,
      streamId,
      amount,
      balance: amount,
      claimable: amount,
      action,
      kind: action,
      classification: action,
      reason,
      message: reason,
      explanation: reason,
      feeStroops,
      estimatedFee: feeStroops,
      fee: feeStroops,
    });
  }

  suggestions.sort((a, b) => {
    if (b.amount !== a.amount) return b.amount > a.amount ? 1 : -1;
    const assetOrder = a.asset.localeCompare(b.asset);
    if (assetOrder !== 0) return assetOrder;
    return a.streamId.localeCompare(b.streamId);
  });

  const start = offset > 0 ? offset : 0;
  const end = start + limit;
  return suggestions.slice(start, end);
}

/** Groups stream-level suggestions by asset, sorted by total value. */
export function groupDustSuggestionsByAsset(
  suggestions: DustSuggestion[]
): DustAssetGroup[] {
  const groups = new Map<string, DustAssetGroup>();
  for (const s of suggestions) {
    const existing = groups.get(s.asset);
    if (existing) {
      existing.total += s.amount;
      existing.suggestions.push(s);
      if (!existing.code && s.code) existing.code = s.code;
      if (!existing.assetCode && s.assetCode) existing.assetCode = s.assetCode;
      if (existing.decimals === undefined && s.decimals !== undefined) {
        existing.decimals = s.decimals;
      }
      existing.unverified = existing.unverified && s.unverified;
    } else {
      groups.set(s.asset, {
        asset: s.asset,
        assetCode: s.assetCode,
        code: s.code,
        decimals: s.decimals,
        unverified: s.unverified,
        total: s.amount,
        suggestions: [s],
      });
    }
  }
  const result = [...groups.values()];
  for (const group of result) {
    group.suggestions.sort((a, b) => {
      if (b.amount !== a.amount) return b.amount > a.amount ? 1 : -1;
      return a.streamId.localeCompare(b.streamId);
    });
  }
  result.sort((a, b) => {
    if (b.total !== a.total) return b.total > a.total ? 1 : -1;
    return a.asset.localeCompare(b.asset);
  });
  return result;
}

export function classifyDust(
  amount: bigint | string | number,
  threshold?: bigint | number | string,
  feeStroops?: number | null
): DustAction {
  const result = buildDustSuggestions(
    [{ streamId: "x", asset: "x", amount }],
    threshold,
    feeStroops !== undefined ? { feeStroops } : {}
  );
  return result.length ? result[0].action : "ignore";
}

export function isDust(
  amount: bigint | string | number,
  threshold: bigint | number | string = DEFAULT_DUST_THRESHOLD
): boolean {
  const value = toBigInt(amount);
  return value > 0n && value < clampDustThreshold(threshold);
}

export function totalDustValue(suggestions: DustSuggestion[]): bigint {
  return suggestions.reduce((sum, item) => sum + item.amount, 0n);
}

export const buildSuggestions = buildDustSuggestions;
export const computeDustSuggestions = buildDustSuggestions;
export const suggestDustSweep = buildDustSuggestions;
export const dustSuggestions = buildDustSuggestions;
export const getDustSuggestions = buildDustSuggestions;
export const rankDustSuggestions = buildDustSuggestions;
export const analyzeDust = buildDustSuggestions;
export const createDustSuggestions = buildDustSuggestions;
export const groupDustByAsset = groupDustSuggestionsByAsset;
export const classifyDustBalances = buildDustSuggestions;

export default buildDustSuggestions;
