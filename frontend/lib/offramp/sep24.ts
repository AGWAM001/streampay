import { assertHttpsUrl, OfframpParseError, type OfframpSurface } from "./errors.ts";

export interface Sep24AssetInfo {
  enabled: boolean;
  fee_fixed?: number;
  fee_percent?: number;
  min_amount?: number;
  max_amount?: number;
}

export interface Sep24FeaturesInfo {
  account_creation?: boolean;
  claimable_balances?: boolean;
}

export interface Sep24FeeInfo {
  enabled: boolean;
  authentication_required?: boolean;
  description?: string;
}

export interface Sep24Info {
  withdraw: Record<string, Sep24AssetInfo>;
  deposit?: Record<string, Sep24AssetInfo>;
  features?: Sep24FeaturesInfo;
  fee?: Sep24FeeInfo;
}

export interface Sep24InteractiveResponse {
  type: string;
  url: string;
  id: string;
}

export type Sep24TransactionStatus =
  | "incomplete"
  | "pending_user_transfer_start"
  | "pending_user_transfer_complete"
  | "pending_external"
  | "pending_anchor"
  | "pending_stellar"
  | "pending_trust"
  | "pending_user"
  | "completed"
  | "refunded"
  | "expired"
  | "no_market"
  | "too_small"
  | "too_large"
  | "error";

const VALID_SEP24_STATUSES = new Set<Sep24TransactionStatus>([
  "incomplete",
  "pending_user_transfer_start",
  "pending_user_transfer_complete",
  "pending_external",
  "pending_anchor",
  "pending_stellar",
  "pending_trust",
  "pending_user",
  "completed",
  "refunded",
  "expired",
  "no_market",
  "too_small",
  "too_large",
  "error",
]);

export interface Sep24Transaction {
  id: string;
  kind?: "withdrawal" | "deposit";
  status: Sep24TransactionStatus;
  status_eta?: number;
  amount_in?: string;
  amount_out?: string;
  amount_fee?: string;
  asset_code?: string;
  asset_issuer?: string;
  withdraw_anchor_account?: string;
  withdraw_memo?: string;
  withdraw_memo_type?: "text" | "id" | "hash";
  stellar_transaction_id?: string;
  external_transaction_id?: string;
  more_info_url?: string;
  started_at?: string;
  completed_at?: string;
  message?: string;
  refunded?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalNumber(
  value: unknown,
  surface: OfframpSurface,
  field: string
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", surface, `Invalid number for "${field}"`, field);
    }
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", surface, `Invalid numeric string for "${field}"`, field);
    }
    return parsed;
  }
  throw new OfframpParseError(
    "INVALID_FIELD_TYPE",
    surface,
    `Expected number or numeric string for "${field}"`,
    field
  );
}

function parseOptionalAmountString(
  value: unknown,
  surface: OfframpSurface,
  field: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || !Number.isFinite(Number(trimmed))) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", surface, `Invalid amount string for "${field}"`, field);
    }
    return trimmed;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", surface, `Invalid amount number for "${field}"`, field);
    }
    return String(value);
  }
  throw new OfframpParseError(
    "INVALID_FIELD_TYPE",
    surface,
    `Expected string or number for "${field}"`,
    field
  );
}

function parseOptionalString(
  value: unknown,
  surface: OfframpSurface,
  field: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new OfframpParseError("INVALID_FIELD_TYPE", surface, `Expected string for "${field}"`, field);
  }
  return value;
}

function parseAssetMap(
  rawMap: unknown,
  section: string
): Record<string, Sep24AssetInfo> {
  if (!isPlainObject(rawMap)) {
    throw new OfframpParseError(
      "INVALID_FIELD_TYPE",
      "sep24_info",
      `Expected object for "${section}"`,
      section
    );
  }
  const result: Record<string, Sep24AssetInfo> = {};
  for (const [assetCode, rawEntry] of Object.entries(rawMap)) {
    if (!isPlainObject(rawEntry)) {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep24_info",
        `Expected object for "${section}.${assetCode}"`,
        `${section}.${assetCode}`
      );
    }
    if (typeof rawEntry.enabled !== "boolean") {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep24_info",
        `Expected boolean for "${section}.${assetCode}.enabled"`,
        `${section}.${assetCode}.enabled`
      );
    }
    result[assetCode] = {
      enabled: rawEntry.enabled,
      fee_fixed: parseOptionalNumber(rawEntry.fee_fixed, "sep24_info", `${section}.${assetCode}.fee_fixed`),
      fee_percent: parseOptionalNumber(rawEntry.fee_percent, "sep24_info", `${section}.${assetCode}.fee_percent`),
      min_amount: parseOptionalNumber(rawEntry.min_amount, "sep24_info", `${section}.${assetCode}.min_amount`),
      max_amount: parseOptionalNumber(rawEntry.max_amount, "sep24_info", `${section}.${assetCode}.max_amount`),
    };
  }
  return result;
}

/**
 * Parses a SEP-24 `GET /info` payload, normalizing numeric/string fees and dropping unknown fields.
 */
export function parseSep24Info(payload: unknown): Sep24Info {
  if (!isPlainObject(payload)) {
    throw new OfframpParseError("INVALID_PAYLOAD", "sep24_info", "SEP-24 /info payload must be an object");
  }
  if (payload.withdraw === undefined) {
    throw new OfframpParseError(
      "MISSING_REQUIRED_FIELD",
      "sep24_info",
      'Missing required field "withdraw" in SEP-24 /info',
      "withdraw"
    );
  }
  const withdraw = parseAssetMap(payload.withdraw, "withdraw");
  const deposit =
    payload.deposit !== undefined ? parseAssetMap(payload.deposit, "deposit") : undefined;

  let features: Sep24FeaturesInfo | undefined;
  if (payload.features !== undefined) {
    if (!isPlainObject(payload.features)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", "sep24_info", 'Expected object for "features"', "features");
    }
    features = {
      ...(typeof payload.features.account_creation === "boolean"
        ? { account_creation: payload.features.account_creation }
        : {}),
      ...(typeof payload.features.claimable_balances === "boolean"
        ? { claimable_balances: payload.features.claimable_balances }
        : {}),
    };
  }

  let fee: Sep24FeeInfo | undefined;
  if (payload.fee !== undefined) {
    if (!isPlainObject(payload.fee)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", "sep24_info", 'Expected object for "fee"', "fee");
    }
    if (typeof payload.fee.enabled !== "boolean") {
      throw new OfframpParseError("INVALID_FIELD_TYPE", "sep24_info", 'Expected boolean for "fee.enabled"', "fee.enabled");
    }
    fee = {
      enabled: payload.fee.enabled,
      ...(typeof payload.fee.authentication_required === "boolean"
        ? { authentication_required: payload.fee.authentication_required }
        : {}),
      ...(typeof payload.fee.description === "string"
        ? { description: payload.fee.description }
        : {}),
    };
  }

  return {
    withdraw,
    ...(deposit ? { deposit } : {}),
    ...(features ? { features } : {}),
    ...(fee ? { fee } : {}),
  };
}

/**
 * Parses a SEP-24 `POST /transactions/withdraw/interactive` response.
 */
export function parseSep24InteractiveResponse(payload: unknown): Sep24InteractiveResponse {
  if (!isPlainObject(payload)) {
    throw new OfframpParseError(
      "INVALID_PAYLOAD",
      "sep24_interactive",
      "SEP-24 interactive response must be an object"
    );
  }
  if (typeof payload.type !== "string" || payload.type.trim().length === 0) {
    throw new OfframpParseError(
      payload.type === undefined ? "MISSING_REQUIRED_FIELD" : "INVALID_FIELD_TYPE",
      "sep24_interactive",
      'Missing or invalid "type" in SEP-24 interactive response',
      "type"
    );
  }
  if (typeof payload.id !== "string" || payload.id.trim().length === 0) {
    throw new OfframpParseError(
      payload.id === undefined ? "MISSING_REQUIRED_FIELD" : "INVALID_FIELD_TYPE",
      "sep24_interactive",
      'Missing or invalid "id" in SEP-24 interactive response',
      "id"
    );
  }
  if (payload.url === undefined) {
    throw new OfframpParseError(
      "MISSING_REQUIRED_FIELD",
      "sep24_interactive",
      'Missing required field "url" in SEP-24 interactive response',
      "url"
    );
  }
  const url = assertHttpsUrl(payload.url, "sep24_interactive", "url");

  return {
    type: payload.type,
    url,
    id: payload.id,
  };
}

/**
 * Parses a SEP-24 `GET /transaction` response, dropping unknown, KYC, and fiat-custody fields.
 */
export function parseSep24Transaction(payload: unknown): Sep24Transaction {
  if (!isPlainObject(payload)) {
    throw new OfframpParseError(
      "INVALID_PAYLOAD",
      "sep24_transaction",
      "SEP-24 /transaction payload must be an object"
    );
  }
  const rawTx = payload.transaction;
  if (!isPlainObject(rawTx)) {
    throw new OfframpParseError(
      rawTx === undefined ? "MISSING_REQUIRED_FIELD" : "INVALID_FIELD_TYPE",
      "sep24_transaction",
      'Missing or invalid "transaction" object in SEP-24 /transaction response',
      "transaction"
    );
  }

  if (typeof rawTx.id !== "string" || rawTx.id.trim().length === 0) {
    throw new OfframpParseError(
      rawTx.id === undefined ? "MISSING_REQUIRED_FIELD" : "INVALID_FIELD_TYPE",
      "sep24_transaction",
      'Missing or invalid "transaction.id"',
      "id"
    );
  }
  if (typeof rawTx.status !== "string" || !VALID_SEP24_STATUSES.has(rawTx.status as Sep24TransactionStatus)) {
    throw new OfframpParseError(
      rawTx.status === undefined ? "MISSING_REQUIRED_FIELD" : "INVALID_FIELD_TYPE",
      "sep24_transaction",
      'Missing or invalid "transaction.status"',
      "status"
    );
  }

  let kind: "withdrawal" | "deposit" | undefined;
  if (rawTx.kind !== undefined && rawTx.kind !== null) {
    if (rawTx.kind !== "withdrawal" && rawTx.kind !== "deposit") {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep24_transaction",
        'Invalid "transaction.kind"',
        "kind"
      );
    }
    kind = rawTx.kind;
  }

  let withdrawMemoType: "text" | "id" | "hash" | undefined;
  if (rawTx.withdraw_memo_type !== undefined && rawTx.withdraw_memo_type !== null) {
    if (
      rawTx.withdraw_memo_type !== "text" &&
      rawTx.withdraw_memo_type !== "id" &&
      rawTx.withdraw_memo_type !== "hash"
    ) {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep24_transaction",
        'Invalid "transaction.withdraw_memo_type"',
        "withdraw_memo_type"
      );
    }
    withdrawMemoType = rawTx.withdraw_memo_type;
  }

  let moreInfoUrl: string | undefined;
  if (rawTx.more_info_url !== undefined && rawTx.more_info_url !== null) {
    moreInfoUrl = assertHttpsUrl(rawTx.more_info_url, "sep24_transaction", "more_info_url");
  }

  let refunded: boolean | undefined;
  if (rawTx.refunded !== undefined && rawTx.refunded !== null) {
    if (typeof rawTx.refunded !== "boolean") {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep24_transaction",
        'Expected boolean for "transaction.refunded"',
        "refunded"
      );
    }
    refunded = rawTx.refunded;
  }

  return {
    id: rawTx.id,
    kind,
    status: rawTx.status as Sep24TransactionStatus,
    status_eta: parseOptionalNumber(rawTx.status_eta, "sep24_transaction", "status_eta"),
    amount_in: parseOptionalAmountString(rawTx.amount_in, "sep24_transaction", "amount_in"),
    amount_out: parseOptionalAmountString(rawTx.amount_out, "sep24_transaction", "amount_out"),
    amount_fee: parseOptionalAmountString(rawTx.amount_fee, "sep24_transaction", "amount_fee"),
    asset_code: parseOptionalString(rawTx.asset_code, "sep24_transaction", "asset_code"),
    asset_issuer: parseOptionalString(rawTx.asset_issuer, "sep24_transaction", "asset_issuer"),
    withdraw_anchor_account: parseOptionalString(
      rawTx.withdraw_anchor_account,
      "sep24_transaction",
      "withdraw_anchor_account"
    ),
    withdraw_memo: parseOptionalString(rawTx.withdraw_memo, "sep24_transaction", "withdraw_memo"),
    withdraw_memo_type: withdrawMemoType,
    stellar_transaction_id: parseOptionalString(
      rawTx.stellar_transaction_id,
      "sep24_transaction",
      "stellar_transaction_id"
    ),
    external_transaction_id: parseOptionalString(
      rawTx.external_transaction_id,
      "sep24_transaction",
      "external_transaction_id"
    ),
    more_info_url: moreInfoUrl,
    started_at: parseOptionalString(rawTx.started_at, "sep24_transaction", "started_at"),
    completed_at: parseOptionalString(rawTx.completed_at, "sep24_transaction", "completed_at"),
    message: parseOptionalString(rawTx.message, "sep24_transaction", "message"),
    refunded,
  };
}

import { validateUrlSync } from "./ssrf.ts";
import type { AnchorCapability, AnchorRegistryEntry, CapabilityState } from "./types.ts";

const capabilityCache = new Map<string, AnchorCapability>();
export function clearCapabilityCache(): void { capabilityCache.clear(); }

export async function probeCapabilities(
  transferServer: string,
  opts: { fetchImpl?: typeof fetch; ttlMs?: number; homeDomain?: string } = {}
): Promise<CapabilityState> {
  const ttlMs = opts.ttlMs ?? 300000;
  const cached = capabilityCache.get(transferServer);
  if (cached && Date.now() - cached.fetchedAt < ttlMs) return { status: "ok", capability: cached };
  const url = `${transferServer.replace(/\/$/, "")}/info`;
  const check = validateUrlSync(url);
  if (!check.safe) return { status: "unreachable", reason: check.reason ?? "blocked" };
  try {
    const res = await (opts.fetchImpl ?? fetch)(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json() as { withdraw?: Record<string, Record<string, unknown>> };
    if (!json.withdraw || typeof json.withdraw !== "object") return { status: "malformed", reason: "missing withdraw" };
    const capability: AnchorCapability = {
      homeDomain: opts.homeDomain ?? new URL(transferServer).hostname,
      transferServer,
      assets: Object.entries(json.withdraw).map(([key, a]) => {
        const [code, issuer = ""] = key.split(":");
        return { code, issuer: String(a.issuer ?? issuer), feeFixed: String(a.fee_fixed ?? 0), feePercent: String(a.fee_percent ?? 0), minAmount: a.min_amount !== undefined ? String(a.min_amount) : undefined, maxAmount: a.max_amount !== undefined ? String(a.max_amount) : undefined, enabled: a.enabled !== false };
      }),
      fetchedAt: Date.now(), ttlMs,
    };
    capabilityCache.set(transferServer, capability);
    return { status: "ok", capability };
  } catch (e) {
    if (cached) return { status: "ok", capability: { ...cached, stale: true } };
    return { status: "unreachable", reason: e instanceof Error ? e.message : "fetch failed" };
  }
}

export async function getCapabilities(
  entry: AnchorRegistryEntry,
  transferServer: string,
  opts: { fetchImpl?: typeof fetch; ttlMs?: number } = {}
): Promise<CapabilityState> {
  return probeCapabilities(transferServer, { ...opts, homeDomain: entry.homeDomain });
}
