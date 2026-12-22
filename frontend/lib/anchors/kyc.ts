/**
 * SEP-31 /info field discovery + KYC handling (issue #1013).
 *
 * Privacy contract:
 * - Only fields the anchor itself declares in `GET /info` are collected,
 *   and only those fields are sent — to the anchor only. Extra values a
 *   caller passes are stripped before the request is built.
 * - KYC/recipient values are never logged and never stored in the
 *   indexer: log payloads are deep-redacted and the indexer payload is
 *   a whitelist that has no slot for them. The redaction tests prove
 *   both payloads exclude the secret values.
 */

import type { Sep31Transaction } from "./status";

export interface Sep31FieldDef {
  description?: string;
  optional: boolean;
  choices?: string[];
}

export interface Sep31ReceiveAsset {
  code: string;
  quotesSupported: boolean;
  quotesRequired: boolean;
  feeFixed?: string;
  feePercent?: number;
  minAmount?: string;
  maxAmount?: string;
  /** Fields about the transaction (e.g. receiver routing details). */
  transactionFields: Record<string, Sep31FieldDef>;
  /** KYC fields about the customer, as required by the anchor. */
  customerFields: Record<string, Sep31FieldDef>;
}

export interface Sep31Info {
  receive: Record<string, Sep31ReceiveAsset>;
}

function parseFields(raw: unknown): Record<string, Sep31FieldDef> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, Sep31FieldDef> = {};
  for (const [name, def] of Object.entries(raw as Record<string, unknown>)) {
    const d = (def ?? {}) as Record<string, unknown>;
    out[name] = {
      description:
        typeof d.description === "string" ? d.description : undefined,
      optional: d.optional === true,
      choices: Array.isArray(d.choices)
        ? d.choices.filter((c): c is string => typeof c === "string")
        : undefined,
    };
  }
  return out;
}

export function parseSep31Info(raw: unknown): Sep31Info {
  const receiveRaw =
    raw && typeof raw === "object"
      ? ((raw as Record<string, unknown>).receive as
          | Record<string, unknown>
          | undefined)
      : undefined;
  if (!receiveRaw || typeof receiveRaw !== "object") {
    throw new Error(
      "Anchor /info response is malformed (missing receive); " +
        "refusing to guess supported assets or KYC fields."
    );
  }
  const receive: Record<string, Sep31ReceiveAsset> = {};
  for (const [code, value] of Object.entries(receiveRaw)) {
    const asset = (value ?? {}) as Record<string, unknown>;
    const fields = (asset.fields ?? {}) as Record<string, unknown>;
    receive[code] = {
      code,
      quotesSupported: asset.quotes_supported === true,
      quotesRequired: asset.quotes_required === true,
      feeFixed:
        typeof asset.fee_fixed === "number"
          ? String(asset.fee_fixed)
          : typeof asset.fee_fixed === "string"
            ? asset.fee_fixed
            : undefined,
      feePercent:
        typeof asset.fee_percent === "number" ? asset.fee_percent : undefined,
      minAmount:
        typeof asset.min_amount === "number"
          ? String(asset.min_amount)
          : undefined,
      maxAmount:
        typeof asset.max_amount === "number"
          ? String(asset.max_amount)
          : undefined,
      transactionFields: parseFields(fields.transaction),
      customerFields: parseFields(fields.customer),
    };
  }
  return { receive };
}

/** The receive-asset entry, or a fail-closed error when unlisted. */
export function requireReceiveAsset(
  info: Sep31Info,
  assetCode: string
): Sep31ReceiveAsset {
  const asset = info.receive[assetCode];
  if (!asset) {
    throw new Error(
      `Anchor /info does not list ${assetCode} as a SEP-31 receive asset; ` +
        `payouts in it are unavailable.`
    );
  }
  return asset;
}

export function requiredFieldNames(
  fields: Record<string, Sep31FieldDef>
): string[] {
  return Object.entries(fields)
    .filter(([, def]) => !def.optional)
    .map(([name]) => name);
}

/**
 * Keeps only anchor-declared fields with non-empty values. Anything the
 * caller collected beyond what the anchor asked for never leaves the
 * browser.
 */
export function pickAnchorFields(
  values: Record<string, string> | undefined,
  declared: Record<string, Sep31FieldDef>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!values) return out;
  for (const name of Object.keys(declared)) {
    const value = values[name];
    if (typeof value === "string" && value.trim()) out[name] = value.trim();
  }
  return out;
}

/** Names of required fields still missing a value. */
export function missingRequiredFields(
  values: Record<string, string>,
  declared: Record<string, Sep31FieldDef>
): string[] {
  return requiredFieldNames(declared).filter(
    (name) => !values[name]?.trim()
  );
}

const SENSITIVE_KEY_RE =
  /(kyc|customer|receiver|recipient|sender|first_name|last_name|full_name|name|email|phone|mobile|address|dob|birth|passport|national|tax|id_number|account_number|bank|iban|swift|routing|memo|token|secret|password|authorization)/i;

export const REDACTED = "[redacted]";

/**
 * Deep-redacts sensitive keys (plus any caller-named KYC field names)
 * from a payload destined for a logger. Returns a copy; the input —
 * which may be the actual anchor request — is untouched.
 */
export function redactForLog<T>(value: T, extraKeys: string[] = []): T {
  const extra = new Set(extraKeys.map((k) => k.toLowerCase()));
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
        out[key] =
          extra.has(key.toLowerCase()) || SENSITIVE_KEY_RE.test(key)
            ? REDACTED
            : walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

/** Log-safe event payload: event name + deep-redacted metadata. */
export function buildLogPayload(
  event: string,
  meta: Record<string, unknown> = {},
  kycFieldNames: string[] = []
): Record<string, unknown> {
  return { event, ...redactForLog(meta, kycFieldNames) };
}

/**
 * The only payout shape allowed into indexer/storage: a whitelist of
 * non-personal fields. There is deliberately no slot for KYC, recipient,
 * bank, or memo data, so it cannot leak there by accident.
 */
export interface IndexerPayoutPayload {
  anchorDomain: string;
  anchorTransactionId: string;
  phase: string;
  rawStatus: string;
  assetCode?: string;
  amountIn?: string;
  amountOut?: string;
  amountFee?: string;
  stellarTransactionId?: string;
  updatedAtMs: number;
}

export function buildIndexerPayload(args: {
  anchorDomain: string;
  assetCode?: string;
  transaction: Sep31Transaction;
}): IndexerPayoutPayload {
  const { transaction: tx } = args;
  return {
    anchorDomain: args.anchorDomain,
    anchorTransactionId: tx.id,
    phase: tx.phase,
    rawStatus: tx.rawStatus,
    assetCode: args.assetCode,
    amountIn: tx.amountIn,
    amountOut: tx.amountOut,
    amountFee: tx.amountFee,
    stellarTransactionId: tx.stellarTransactionId,
    updatedAtMs: tx.fetchedAtMs,
  };
}
