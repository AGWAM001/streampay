/**
 * Pure stream-rate validation helpers, including salary-band guardrails.
 *
 * Salary bands are an operator-side typo guardrail stored off-chain (see
 * `lib/payroll/storage.ts`). Nothing here is enforced by the contracts, and no
 * price-oracle conversion is performed: a band in a different asset than the
 * stream is reported as a note, never compared or converted.
 */
import { formatAmount } from "./format.ts";

export type PayPeriod = "per_second" | "hourly" | "weekly" | "monthly";

/**
 * Documented period lengths. A calendar month is treated as 30 days
 * (2,592,000 seconds); the warning shows this length so the normalization is
 * visible to the operator.
 */
export const PERIOD_SECONDS: Record<PayPeriod, bigint> = {
  per_second: 1n,
  hourly: 3600n,
  weekly: 604800n,
  monthly: 2592000n,
};

export const PERIOD_LABELS: Record<PayPeriod, string> = {
  per_second: "per second",
  hourly: "hourly",
  weekly: "weekly",
  monthly: "monthly",
};

/** Human-readable period length, e.g. "monthly = 30 days (2,592,000 seconds)". */
export const PERIOD_DESCRIPTIONS: Record<PayPeriod, string> = {
  per_second: "per second = 1 second",
  hourly: "hourly = 1 hour (3,600 seconds)",
  weekly: "weekly = 7 days (604,800 seconds)",
  monthly: "monthly = 30 days (2,592,000 seconds)",
};

export const PAY_PERIODS: PayPeriod[] = [
  "per_second",
  "hourly",
  "weekly",
  "monthly",
];

export interface SalaryBand {
  id: string;
  /** Role or team label the band applies to (e.g. "Engineer"). */
  role: string;
  /** Asset code the min/max are denominated in (e.g. "XLM", "USDC"). */
  asset: string;
  /** Period the min/max values apply to. */
  period: PayPeriod;
  /** Minimum amount per period, in whole asset units, as a decimal string. */
  min: string;
  /** Maximum amount per period, in whole asset units, as a decimal string. */
  max: string;
  createdAt: number;
}

export interface Decimal {
  num: bigint;
  scale: number;
}

/** Parses a non-negative decimal string exactly (no floating point). */
export function parseDecimal(value: string): Decimal | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const scale = frac.length;
  const num = BigInt(whole + frac);
  return { num, scale };
}

/** Validates a salary band definition; returns an error message or null. */
export function validateSalaryBand(band: {
  role: string;
  asset: string;
  period: PayPeriod;
  min: string;
  max: string;
}): string | null {
  if (!band.role.trim()) return "Role/team label is required.";
  if (!band.asset.trim()) return "Asset is required.";
  if (!PAY_PERIODS.includes(band.period)) return "Choose a valid pay period.";
  const min = parseDecimal(band.min);
  if (!min) return "Minimum must be a positive number.";
  const max = parseDecimal(band.max);
  if (!max) return "Maximum must be a positive number.";
  if (min.num <= 0n) return "Minimum must be greater than zero.";
  // Decimal strings may have different scales (e.g. 2 and 1.5). Compare
  // their exact integer representations at a shared scale, never raw numerators.
  const minAtMaxScale = min.num * 10n ** BigInt(max.scale);
  const maxAtMinScale = max.num * 10n ** BigInt(min.scale);
  if (maxAtMinScale < minAtMaxScale) {
    return "Maximum must be at least the minimum.";
  }
  return null;
}

/** Multiplies a per-second rate by the band period, in smallest units. */
export function normalizeRateToPeriod(
  ratePerSecond: bigint,
  period: PayPeriod
): bigint {
  return ratePerSecond * PERIOD_SECONDS[period];
}

const assetMatches = (a: string, b: string) =>
  a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * Deterministic precedence when several bands match the same role and asset:
 * highest `min` first, then highest `max`, then lexicographically smallest id.
 * This is documented in the salary-band settings UI.
 */
function compareDecimalStrings(a: string, b: string): number {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  const numA = pa ? pa.num : 0n;
  const numB = pb ? pb.num : 0n;
  const scaleA = pa ? pa.scale : 0;
  const scaleB = pb ? pb.scale : 0;
  const maxScale = Math.max(scaleA, scaleB);
  const scaledA = numA * 10n ** BigInt(maxScale - scaleA);
  const scaledB = numB * 10n ** BigInt(maxScale - scaleB);
  if (scaledA === scaledB) return 0;
  return scaledA > scaledB ? 1 : -1;
}

export function selectMatchingBand(
  bands: SalaryBand[],
  asset: string,
  role?: string | null
): SalaryBand | null {
  const byRole = role?.trim()
    ? bands.filter(
        (band) => band.role.trim().toLowerCase() === role.trim().toLowerCase()
      )
    : bands;
  const matching = byRole
    .filter((band) => assetMatches(band.asset, asset))
    .slice()
    .sort((a, b) => {
      const minCmp = compareDecimalStrings(b.min, a.min);
      if (minCmp !== 0) return minCmp;
      const maxCmp = compareDecimalStrings(b.max, a.max);
      if (maxCmp !== 0) return maxCmp;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  return matching[0] ?? null;
}

export interface BandCheckInput {
  /** Stream asset code (e.g. "XLM", "USDC"). */
  asset: string;
  /** Asset decimals used to scale `ratePerSecond`. */
  decimals: number;
  /** Stream rate in smallest asset units per second. */
  ratePerSecond: bigint;
  /** Optional role/team selector; omit to consider all bands. */
  role?: string | null;
  bands: SalaryBand[];
}

export type BandDirection = "above" | "below";

export type BandCheckResult =
  | { status: "none" }
  | { status: "in_band"; band: SalaryBand; entered: string }
  | {
      status: "out_of_band";
      band: SalaryBand;
      direction: BandDirection;
      entered: string;
      range: string;
      magnitude: string;
      periodNote: string;
    }
  | { status: "asset_mismatch"; note: string };

/** Compares entered rate (period-scaled) to a band bound. */
function compareBound(
  enteredUnits: bigint,
  decimals: number,
  bound: Decimal
): number {
  const left = enteredUnits * 10n ** BigInt(bound.scale);
  const right = bound.num * 10n ** BigInt(decimals);
  return left < right ? -1 : left > right ? 1 : 0;
}

function formatFactor(a: bigint, b: bigint): string {
  const tenths = (a * 10n) / b;
  const whole = tenths / 10n;
  const frac = tenths % 10n;
  return frac === 0n ? `${whole}×` : `${whole}.${frac}×`;
}

/**
 * Describes how far outside the band the entered value is.
 * Large factors (≥ 2×) read "10× band max" to flag likely extra-zero typos.
 */
export function describeTypoMagnitude(
  direction: BandDirection,
  enteredUnits: bigint,
  bound: Decimal,
  decimals: number
): string {
  const boundLabel = direction === "above" ? "band max" : "band min";
  if (direction === "above") {
    const a = enteredUnits * 10n ** BigInt(bound.scale);
    const b = bound.num * 10n ** BigInt(decimals);
    if (b === 0n) return "above band max";
    if (a >= b * 2n) return `${formatFactor(a, b)} ${boundLabel}`;
    const percent = ((a - b) * 100n) / b;
    return `${percent}% above band max`;
  }
  if (enteredUnits <= 0n) return "below band min";
  const a = bound.num * 10n ** BigInt(decimals);
  const b = enteredUnits * 10n ** BigInt(bound.scale);
  if (a >= b * 2n) return `${formatFactor(a, b)} below band min`;
  const percent = ((a - b) * 100n) / a;
  return `${percent}% below band min`;
}

/**
 * Checks a stream rate against the configured salary bands.
 * Boundary values (exactly min or max) are in-band.
 */
export function checkSalaryBands(input: BandCheckInput): BandCheckResult {
  const { bands, asset, decimals, ratePerSecond, role } = input;
  if (bands.length === 0) return { status: "none" };

  const candidates = role?.trim()
    ? bands.filter(
        (band) => band.role.trim().toLowerCase() === role.trim().toLowerCase()
      )
    : bands;
  if (candidates.length === 0) return { status: "none" };

  const assetCandidates = candidates.filter((band) =>
    assetMatches(band.asset, asset)
  );
  if (assetCandidates.length === 0) {
    const bandAssets = Array.from(
      new Set(candidates.map((band) => band.asset))
    ).join(", ");
    return {
      status: "asset_mismatch",
      note: `Band is in ${bandAssets} but stream is in ${asset}; no comparison made and no conversion applied.`,
    };
  }

  const band = selectMatchingBand(candidates, asset, role);
  if (!band) return { status: "none" };

  const min = parseDecimal(band.min);
  const max = parseDecimal(band.max);
  if (!min || !max) return { status: "none" };

  const enteredUnits = normalizeRateToPeriod(ratePerSecond, band.period);
  const entered = `${formatAmount(enteredUnits, decimals)} ${band.asset} ${PERIOD_LABELS[band.period]}`;
  const range = `${band.min}–${band.max} ${band.asset} ${PERIOD_LABELS[band.period]}`;

  const belowMin = compareBound(enteredUnits, decimals, min) < 0;
  const aboveMax = compareBound(enteredUnits, decimals, max) > 0;
  if (!belowMin && !aboveMax) {
    return { status: "in_band", band, entered };
  }
  const direction: BandDirection = aboveMax ? "above" : "below";
  const magnitude = describeTypoMagnitude(
    direction,
    enteredUnits,
    aboveMax ? max : min,
    decimals
  );
  return {
    status: "out_of_band",
    band,
    direction,
    entered,
    range,
    magnitude,
    periodNote: PERIOD_DESCRIPTIONS[band.period],
  };
}

/** True when an out-of-band warning must be acknowledged before submitting. */
export function isSubmitBlockedByBands(
  checks: BandCheckResult[],
  acknowledged: boolean
): boolean {
  return checks.some((check) => check.status === "out_of_band") && !acknowledged;
}

/** One-line warning text shown in the UI and tests. */
export function formatBandWarningText(
  result: Extract<BandCheckResult, { status: "out_of_band" }>
): string {
  return (
    `Entered ${result.entered} is ${result.direction === "above" ? "above" : "below"} ` +
    `salary band "${result.band.role}" (${result.range}; ${result.periodNote}). ` +
    `How far: ${result.magnitude}.`
  );
}

/** Serializable summary of an acknowledged warning (for action metadata). */
export interface BandAcknowledgementRecord {
  bandId: string;
  role: string;
  direction: BandDirection;
  entered: string;
  magnitude: string;
}

export function toBandAcknowledgement(
  result: Extract<BandCheckResult, { status: "out_of_band" }>
): BandAcknowledgementRecord {
  return {
    bandId: result.band.id,
    role: result.band.role,
    direction: result.direction,
    entered: result.entered,
    magnitude: result.magnitude,
  };
}

/**
 * Field-level validation for the stream creation forms (`StreamForm` and
 * `BatchStreamForm`).
 *
 * The forms used to submit whatever was typed and surface the failure as one
 * form-level message — or not at all until the contract rejected the call.
 * Every rule here is checked before submit, against the field the user can
 * fix, and a contract/API rejection after submit is mapped back to that same
 * field (`mapCreationErrorToField`).
 *
 * Bounds come from shared sources, never literals in this file:
 *
 * - Governance policy floors/ceilings (`minDeposit`, `minDuration`,
 *   `maxDuration`, `minRate`, `maxRate`) arrive at runtime from
 *   `readStreamPolicyAction` as a `StreamPolicyView` — the same shape the
 *   contract enforces in `contracts/streaming-payments/src/policy.rs`
 *   (`validate_stream_args`) and the SDK exposes as `StreamPolicy`.
 * - The protocol ceilings are the contract's, via `lib/protocol-limits.ts`
 *   (single frontend source of truth, kept equal to
 *   `sdks/spec/streampay.spec.json` by the client-parity suite):
 *   `MAX_DURATION_SECONDS` is the 100-year cap `create_stream` enforces
 *   (`DurationTooLong`, #8), and `MAX_BATCH`/`MIN_BATCH` are the
 *   `create_streams_batch` limits (`BatchEmpty` #47 / `BatchTooLarge` #48).
 * - The deposit/duration capacity rule mirrors
 *   `stream::validate_capacity`: `deposit * duration` must fit in a `u128`,
 *   so `deposit` may not exceed `u128::MAX / duration`.
 * - The deposit-sufficiency rule is the rate the contract derives,
 *   `rate = deposit / duration`: a stream whose rate floors to zero
 *   smallest units per second never accrues, so the deposit must fund at
 *   least one smallest unit per second (`deposit >= duration` seconds).
 * - Address validity is the Stellar checksum (`StrKey`), not a prefix or
 *   length check: a mistyped `G…`/`C…` address must fail here, not at the
 *   signing step.
 *
 * This module is pure (no React, no I/O) so the rules are unit-testable;
 * components only render what it returns. Messages are already localized:
 * callers pass the locale-bound formatter `t`, following
 * `describeParseFailure` in `lib/i18n/parse-error.ts`.
 */

import { StrKey } from "@stellar/stellar-sdk";

import { parseBatchCsv, type BatchStreamEntry } from "./batch.ts";
import { durationSecondsFromDays } from "./duration.ts";
import { describeError, getErrorDetails } from "./errors.ts";
import { parseTokenAmount } from "./i18n/amounts.ts";
import type { Formatter } from "./i18n/format.ts";
import type { Locale } from "./i18n/locales.ts";
import { describeParseFailure } from "./i18n/parse-error.ts";
import {
  MAX_BATCH,
  MAX_DURATION_SECONDS,
  MIN_BATCH,
} from "./protocol-limits.ts";
import type { StreamPolicyView } from "./stream-types.ts";

/** Fields of the single-stream form. */
export type StreamFormField = "token" | "recipient" | "deposit" | "duration";
/** Fields of the batch form. */
export type BatchFormField = "token" | "csv";
export type FormField = StreamFormField | BatchFormField;

/** One localized message attached to the field that can fix it. */
export interface FieldIssue {
  field: FormField;
  message: string;
}

/** A contract/API rejection mapped back to a field, or to the form. */
export interface MappedRejection {
  /** `null` when no field can fix the rejection (form-level message). */
  field: FormField | null;
  message: string;
}

/** Largest unsigned 128-bit integer; the contract's `validate_capacity` bound. */
const U128_MAX = (1n << 128n) - 1n;

export interface StreamFormValues {
  asset: "native" | "contract";
  token: string;
  recipient: string;
  /** Typed text, in smallest token units. */
  deposit: string;
  /** Typed text, in days. */
  days: string;
}

export interface ValidationOptions {
  locale: Locale;
  t: Formatter;
  /** Governance policy for the selected asset, once loaded (`null` while loading). */
  policy: StreamPolicyView | null;
  /** Token decimals, for formatting amounts inside messages. */
  decimals: number;
  /** Locale-aware smallest-unit formatting, from `useLocale().formatToken`. */
  formatToken: (raw: bigint, decimals: number) => string;
}

/** Empty or checksum-invalid recipient address, else `null`. */
export function validateRecipientAddress(value: string, t: Formatter): string | null {
  const trimmed = value.trim();
  if (!trimmed) return t("form.recipientRequired");
  // A contract (`C…`) recipient is allowed: a multisig or other custom
  // account withdraws through its own `__check_auth` (issue #50).
  if (!StrKey.isValidEd25519PublicKey(trimmed) && !StrKey.isValidContract(trimmed)) {
    return t("form.recipientInvalid");
  }
  return null;
}

/** Empty or checksum-invalid token contract id, else `null`. */
export function validateTokenContractId(value: string, t: Formatter): string | null {
  const trimmed = value.trim();
  if (!trimmed) return t("form.tokenRequired");
  if (!StrKey.isValidContract(trimmed)) return t("form.tokenInvalid");
  return null;
}

/**
 * Duration in seconds for a `days` input, or the duration issue.
 * `durationSecondsFromDays` is the shared days→seconds conversion (the same
 * one the operation builder uses), so its 36,500-day cap and its rejection
 * of non-positive input apply here too.
 */
export function durationSeconds(
  days: string,
  policy: StreamPolicyView | null,
  t: Formatter
): { seconds: bigint | null; issue: FieldIssue | null } {
  let seconds: bigint;
  try {
    seconds = durationSecondsFromDays(days);
  } catch {
    return { seconds: null, issue: { field: "duration", message: t("form.durationInvalid") } };
  }
  if (seconds > BigInt(MAX_DURATION_SECONDS)) {
    return {
      seconds,
      issue: {
        field: "duration",
        message: t("form.durationTooLong", { max: MAX_DURATION_SECONDS }),
      },
    };
  }
  if (policy) {
    const actual = Number(seconds);
    if (policy.minDuration > 0 && seconds < BigInt(policy.minDuration)) {
      return {
        seconds,
        issue: {
          field: "duration",
          message: t("form.policyDurationLow", { actual, min: policy.minDuration }),
        },
      };
    }
    if (policy.maxDuration > 0 && seconds > BigInt(policy.maxDuration)) {
      return {
        seconds,
        issue: {
          field: "duration",
          message: t("form.policyDurationHigh", { actual, max: policy.maxDuration }),
        },
      };
    }
  }
  return { seconds, issue: null };
}

/**
 * Deposit rules: locale-aware smallest-unit parsing (fractions are refused,
 * not rounded — see `parseTokenAmount`), positivity, the policy deposit
 * floor, sufficiency for the chosen duration (rate >= 1 smallest unit/s),
 * the `u128` capacity bound, and the policy rate bounds.
 *
 * Rate issues attach to the deposit field: the rate is `deposit / duration`,
 * and raising (or lowering) the deposit is the fix the message names. The
 * duration field keeps the duration bounds, which are its own.
 */
export function validateDeposit(
  depositText: string,
  durationSeconds: bigint | null,
  options: ValidationOptions
): FieldIssue | null {
  const { locale, t, policy, decimals, formatToken } = options;
  const parsed = parseTokenAmount(depositText, locale, {
    decimals: 0,
    allowNegative: false,
  });
  if (!parsed.ok) {
    return {
      field: "deposit",
      message: describeParseFailure(t, parsed.reason, {
        input: depositText,
        locale,
        decimals: 0,
      }),
    };
  }
  const deposit = parsed.value;
  if (deposit <= 0n) {
    return { field: "deposit", message: t("form.amountNegative") };
  }
  if (policy && BigInt(policy.minDeposit) > 0n && deposit < BigInt(policy.minDeposit)) {
    return {
      field: "deposit",
      message: t("form.policyDepositLow", {
        min: formatToken(BigInt(policy.minDeposit), decimals),
      }),
    };
  }
  if (durationSeconds !== null) {
    if (deposit < durationSeconds) {
      return {
        field: "deposit",
        message: t("form.depositTooSmallForDuration", {
          min: formatToken(durationSeconds, decimals),
        }),
      };
    }
    if (deposit > U128_MAX / durationSeconds) {
      return { field: "deposit", message: t("form.depositTooLarge") };
    }
    if (policy) {
      const rate = deposit / durationSeconds;
      if (BigInt(policy.minRate) > 0n && rate < BigInt(policy.minRate)) {
        return {
          field: "deposit",
          message: t("form.policyRateLow", {
            rate: formatToken(rate, decimals),
            min: formatToken(BigInt(policy.minRate), decimals),
          }),
        };
      }
      if (BigInt(policy.maxRate) > 0n && rate > BigInt(policy.maxRate)) {
        return {
          field: "deposit",
          message: t("form.policyRateHigh", {
            rate: formatToken(rate, decimals),
            max: formatToken(BigInt(policy.maxRate), decimals),
          }),
        };
      }
    }
  }
  return null;
}

/**
 * Every field of the single-stream form, in field order, at most one issue
 * per field. A policy that has not loaded yet (`null`) skips the policy
 * rules — the contract still enforces them, and the rejection is mapped
 * back by `mapCreationErrorToField`.
 */
export function validateStreamForm(
  values: StreamFormValues,
  options: ValidationOptions
): FieldIssue[] {
  const { t, policy } = options;
  const issues: FieldIssue[] = [];

  if (values.asset === "contract") {
    const tokenMessage = validateTokenContractId(values.token, t);
    if (tokenMessage) issues.push({ field: "token", message: tokenMessage });
  }

  const recipientMessage = validateRecipientAddress(values.recipient, t);
  if (recipientMessage) issues.push({ field: "recipient", message: recipientMessage });

  const { seconds, issue: durationIssue } = durationSeconds(values.days, policy, t);
  const depositIssue = validateDeposit(values.deposit, seconds, options);
  if (depositIssue) issues.push(depositIssue);
  if (durationIssue) issues.push(durationIssue);

  return issues;
}

/** One parsed batch row, with the 1-based CSV line it came from. */
interface BatchRow {
  entry: BatchStreamEntry;
  row: number;
}

function batchRows(csv: string, entries: BatchStreamEntry[]): BatchRow[] {
  const lines = csv.split(/\r?\n/);
  const firstNonEmpty = lines.findIndex((line) => line.trim());
  const isHeader = (line: string): boolean => {
    const columns = line.split(",").map((column) => column.trim().toLowerCase());
    return (
      columns.length === 3 &&
      columns[0] === "address" &&
      columns[1] === "rate" &&
      columns[2] === "duration"
    );
  };
  const dataLines: number[] = [];
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    if (index === firstNonEmpty && isHeader(line)) return;
    dataLines.push(index + 1);
  });
  return entries.map((entry, i) => ({ entry, row: dataLines[i] ?? i + 1 }));
}

function batchRowIssue(row: number, detail: string, t: Formatter): FieldIssue {
  return { field: "csv", message: t("form.batchRowIssue", { row, detail }) };
}

/** Rate/duration/deposit bounds for one batch row, against the same policy. */
function validateBatchRow(
  { entry, row }: BatchRow,
  options: ValidationOptions
): FieldIssue | null {
  const { t, policy, decimals, formatToken } = options;
  const wrap = (detail: string): FieldIssue => batchRowIssue(row, detail, t);

  const recipientMessage = validateRecipientAddress(entry.recipient, t);
  if (recipientMessage) return wrap(recipientMessage);

  const duration = BigInt(entry.duration);
  const deposit = BigInt(entry.deposit);
  if (duration > BigInt(MAX_DURATION_SECONDS)) {
    return wrap(t("form.durationTooLong", { max: MAX_DURATION_SECONDS }));
  }
  if (policy) {
    const actual = Number(duration);
    if (policy.minDuration > 0 && duration < BigInt(policy.minDuration)) {
      return wrap(t("form.policyDurationLow", { actual, min: policy.minDuration }));
    }
    if (policy.maxDuration > 0 && duration > BigInt(policy.maxDuration)) {
      return wrap(t("form.policyDurationHigh", { actual, max: policy.maxDuration }));
    }
    if (BigInt(policy.minDeposit) > 0n && deposit < BigInt(policy.minDeposit)) {
      return wrap(
        t("form.policyDepositLow", {
          min: formatToken(BigInt(policy.minDeposit), decimals),
        })
      );
    }
    const rate = deposit / duration;
    if (BigInt(policy.minRate) > 0n && rate < BigInt(policy.minRate)) {
      return wrap(
        t("form.policyRateLow", {
          rate: formatToken(rate, decimals),
          min: formatToken(BigInt(policy.minRate), decimals),
        })
      );
    }
    if (BigInt(policy.maxRate) > 0n && rate > BigInt(policy.maxRate)) {
      return wrap(
        t("form.policyRateHigh", {
          rate: formatToken(rate, decimals),
          max: formatToken(BigInt(policy.maxRate), decimals),
        })
      );
    }
  }
  return null;
}

/**
 * The batch CSV field: syntax errors keep `parseBatchCsv`'s message (which
 * already names the row), then the batch-size bounds and one issue per row,
 * first failure wins. Returns `null` when the CSV is submittable.
 */
export function validateBatchCsv(
  csv: string,
  options: ValidationOptions
): FieldIssue | null {
  const { t } = options;
  let entries: BatchStreamEntry[];
  try {
    entries = parseBatchCsv(csv);
  } catch (reason) {
    return {
      field: "csv",
      message: reason instanceof Error ? reason.message : String(reason),
    };
  }
  if (entries.length < MIN_BATCH) {
    return { field: "csv", message: t("form.batchEmpty") };
  }
  if (entries.length > MAX_BATCH) {
    return { field: "csv", message: t("form.batchTooLarge", { max: MAX_BATCH }) };
  }
  for (const row of batchRows(csv, entries)) {
    const issue = validateBatchRow(row, options);
    if (issue) return issue;
  }
  return null;
}

export interface SingleCreationContext {
  kind: "single";
  /** Parsed deposit, in smallest units. */
  deposit: bigint;
  /** Duration in seconds, as validated before submit. */
  durationSeconds: bigint;
  policy: StreamPolicyView | null;
  decimals: number;
  formatToken: (raw: bigint, decimals: number) => string;
}

export type CreationContext = SingleCreationContext | { kind: "batch" };

/**
 * Maps a contract/API rejection after submit back to the field that can fix
 * it, using the error catalog (`lib/errors.ts`, generated from
 * `docs/errors/`). Codes with no field fix — clock skew, a frozen contract,
 * an unmapped code — stay form-level with the catalog's remediation.
 *
 * Creation-relevant codes (`contracts/streaming-payments/src/surface.rs`):
 * `#9` non-positive deposit, `#8` duration over the protocol cap, `#11`
 * capacity overflow, `#26` deposit pull, `#28` recipient payout, `#31`
 * asset allowlist, `#42`/`#43` rate floor/ceiling, `#44`/`#45` duration
 * floor/ceiling, `#46` deposit floor, `#47`/`#48` batch empty/too large.
 */
export function mapCreationErrorToField(
  err: unknown,
  t: Formatter,
  context: CreationContext
): MappedRejection {
  const formLevel = (): MappedRejection => ({ field: null, message: describeError(err) });
  const entry = getErrorDetails(err);
  if (!entry) return formLevel();

  switch (entry.code) {
    case 9:
      return { field: "deposit", message: t("form.amountNegative") };
    case 8:
      return {
        field: "duration",
        message: t("form.durationTooLong", { max: MAX_DURATION_SECONDS }),
      };
    case 11:
      return { field: "deposit", message: t("form.depositTooLarge") };
    case 26:
      return { field: "deposit", message: t("form.depositTransferFailed") };
    case 28:
      return { field: "recipient", message: t("form.recipientPayoutFailed") };
    case 31:
      return { field: "token", message: t("form.assetNotAllowed") };
    case 42:
    case 43:
    case 44:
    case 45:
    case 46: {
      if (context.kind !== "single" || !context.policy) return formLevel();
      const { policy, deposit, durationSeconds, decimals, formatToken } = context;
      const rate = deposit / (durationSeconds === 0n ? 1n : durationSeconds);
      if (entry.code === 42) {
        return {
          field: "deposit",
          message: t("form.policyRateLow", {
            rate: formatToken(rate, decimals),
            min: formatToken(BigInt(policy.minRate), decimals),
          }),
        };
      }
      if (entry.code === 43) {
        return {
          field: "deposit",
          message: t("form.policyRateHigh", {
            rate: formatToken(rate, decimals),
            max: formatToken(BigInt(policy.maxRate), decimals),
          }),
        };
      }
      if (entry.code === 44) {
        return {
          field: "duration",
          message: t("form.policyDurationLow", {
            actual: Number(durationSeconds),
            min: policy.minDuration,
          }),
        };
      }
      if (entry.code === 45) {
        return {
          field: "duration",
          message: t("form.policyDurationHigh", {
            actual: Number(durationSeconds),
            max: policy.maxDuration,
          }),
        };
      }
      return {
        field: "deposit",
        message: t("form.policyDepositLow", {
          min: formatToken(BigInt(policy.minDeposit), decimals),
        }),
      };
    }
    case 47:
      return context.kind === "batch"
        ? { field: "csv", message: t("form.batchEmpty") }
        : formLevel();
    case 48:
      return context.kind === "batch"
        ? { field: "csv", message: t("form.batchTooLarge", { max: MAX_BATCH }) }
        : formLevel();
    default:
      return formLevel();
  }
}
