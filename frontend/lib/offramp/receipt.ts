/**
 * Off-ramp receipt bundle — assembles and redacts a downloadable proof record
 * per completed (or terminal) SEP-24 cash-out.
 *
 * Design:
 *  - Reuses the tax-lot download mechanics from ../tax-lot-download.ts.
 *  - JSON is the canonical form; a print stylesheet renders the human-readable view.
 *  - No KYC fields, bank details, or more_info_url query tokens are included.
 *  - Missing optional anchor fields render as null ("not reported by anchor").
 */

export const RECEIPT_SCHEMA_VERSION = "1.0.0" as const;

/** Terminal states for which a receipt may be generated. */
export type OfframpTerminalStatus = "completed" | "refunded" | "error";

/** One stream withdrawal that contributed to this cash-out. */
export interface OfframpWithdrawal {
  stream_id: string;
  tx_hash: string;
  amount_raw: string;
  amount_display: string;
}

/** Anchor-reported status history entry (timestamps only, no PII). */
export interface OfframpStatusHistoryEntry {
  status: string;
  timestamp: string | null;
}

/**
 * Fully assembled, redacted receipt bundle for one off-ramp cash-out.
 * All amounts match anchor-reported values; missing fields are null.
 */
export interface OfframpReceipt {
  schema_version: typeof RECEIPT_SCHEMA_VERSION;
  /** StreamPay stream id(s) that funded this cash-out. */
  stream_ids: string[];
  /** Withdrawal transaction hash(es) from the stream contract. */
  withdrawal_hashes: string[];
  /** Per-stream withdrawal detail — hash, raw amount, human-readable amount. */
  withdrawals: OfframpWithdrawal[];
  /** Asset code (e.g. USDC). */
  asset: string;
  /** Asset contract / issuer. */
  asset_contract: string;
  /** Sum of all withdrawal amounts (raw, in smallest units). */
  total_amount_raw: string;
  /** Sum of all withdrawal amounts (human-readable). */
  total_amount_display: string;
  /** Anchor name as reported. null if not provided. */
  anchor_name: string | null;
  /** Anchor domain (home_domain). null if not provided. */
  anchor_domain: string | null;
  /** SEP-24 transaction id assigned by the anchor. */
  sep24_transaction_id: string;
  /** Anchor-reported terminal status. */
  terminal_status: OfframpTerminalStatus;
  /** Anchor-reported amount out (after fees), null if not reported. */
  amount_out: string | null;
  /** Anchor-reported fee, null if not reported. */
  fee: string | null;
  /** Quote amount the anchor offered before execution, null if not reported. */
  quoted_amount_out: string | null;
  /** Quote fee the anchor offered before execution, null if not reported. */
  quoted_fee: string | null;
  /** Anchor status history (status + timestamp pairs). Never contains PII. */
  status_history: OfframpStatusHistoryEntry[];
  /** ISO-8601 timestamp when this receipt bundle was generated. */
  generated_at: string;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * Keys that must never appear in a receipt bundle even if present in the
 * anchor's raw payload.  Covers KYC fields, bank/fiat routing details, and
 * URL query tokens that may carry auth or PII.
 */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  // KYC / identity
  "first_name",
  "last_name",
  "email",
  "email_address",
  "phone",
  "phone_number",
  "date_of_birth",
  "ssn",
  "tax_id",
  "id_type",
  "id_number",
  "id_country_code",
  "id_issue_date",
  "id_expiration_date",
  "address",
  "street_address",
  "city",
  "state",
  "country",
  "zip_code",
  "postal_code",
  // Bank / fiat routing
  "bank_account_number",
  "bank_account_type",
  "bank_routing_number",
  "bank_name",
  "bank_branch",
  "iban",
  "bic",
  "swift",
  "routing_number",
  "account_number",
  "clabe",
  "mobile_number",
  "mobile_money_number",
  // Anchor tokens / auth
  "more_info_url",
  "stellar_memo",
  "stellar_memo_type",
  "token",
  "jwt",
  "auth_token",
  "access_token",
]);

/**
 * Strips all sensitive keys from a plain-object record, recursively into
 * nested objects and arrays. Returns a new structure; the original is not
 * mutated. Array elements that are plain objects are redacted in place;
 * primitive array elements are kept as-is.
 */
export function redactSensitiveKeys(
  record: Record<string, unknown>
): Record<string, unknown> {
  return redactDeep(record) as Record<string, unknown>;
}

function redactDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactDeep);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (!SENSITIVE_KEYS.has(key)) {
        out[key] = redactDeep(val);
      }
    }
    return out;
  }
  return value;
}

/**
 * The set of SEP-24 statuses the anchor reports for each terminal outcome.
 * A `completed` receipt is only issued when the anchor also confirms
 * `completed`; a mismatch drops to `error` so the receipt is never
 * more optimistic than what the anchor actually reported.
 */
const TERMINAL_STATUS_ANCHOR_VALUES: Record<OfframpTerminalStatus, ReadonlySet<string>> = {
  completed: new Set(["completed"]),
  refunded: new Set(["refunded"]),
  error: new Set(["error", "expired", "no_market", "too_small", "too_large"]),
};

/**
 * Cross-checks the caller-supplied terminalStatus against the anchor's
 * own `status` field. If the anchor disagrees (e.g. still pending, or
 * reports a different terminal state), downgrades to `error` so the
 * receipt is never more optimistic than what the anchor confirmed.
 */
function verifyTerminalStatus(
  claimed: OfframpTerminalStatus,
  anchorStatus: string | undefined
): OfframpTerminalStatus {
  if (!anchorStatus) return claimed;
  const allowed = TERMINAL_STATUS_ANCHOR_VALUES[claimed];
  if (allowed.has(anchorStatus)) return claimed;
  // Anchor status disagrees — downgrade to error so the receipt is honest.
  return "error";
}



/** Raw SEP-24 transaction data as returned by the anchor's /transaction endpoint. */
export interface Sep24TransactionPayload {
  id: string;
  status: string;
  amount_in?: string | null;
  amount_out?: string | null;
  amount_fee?: string | null;
  quote_id?: string | null;
  // Quote fields some anchors embed directly:
  quoted_amount_out?: string | null;
  quoted_fee?: string | null;
  status_history?: Array<{
    status?: string;
    status_description?: string;
    timestamp?: string;
  }>;
  // Sensitive / redacted fields intentionally omitted from the type to
  // signal to callers that they should not reach for them here.
  [key: string]: unknown;
}

/** Minimal anchor info needed for the receipt (name + domain). */
export interface AnchorInfo {
  name?: string | null;
  domain?: string | null;
}

// ---------------------------------------------------------------------------
// Assembly input types
// ---------------------------------------------------------------------------
export interface ReceiptInput {
  withdrawals: OfframpWithdrawal[];
  asset: string;
  asset_contract: string;
  decimals: number;
  anchor: AnchorInfo;
  sep24Transaction: Sep24TransactionPayload;
  terminalStatus: OfframpTerminalStatus;
  /** Override generation timestamp (for deterministic tests). */
  generatedAt?: string;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function optionalString(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

function safeStatusHistory(
  raw: Sep24TransactionPayload["status_history"]
): OfframpStatusHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => ({
    status: typeof entry?.status === "string" ? entry.status : "unknown",
    timestamp: typeof entry?.timestamp === "string" ? entry.timestamp : null,
  }));
}

/**
 * Assembles a redacted OfframpReceipt from already-fetched data.
 * No network calls are made; all anchor-reported fields that are absent
 * or empty produce null — amounts are never invented.
 */
export function assembleReceipt(input: ReceiptInput): OfframpReceipt {
  const { withdrawals, asset, asset_contract, anchor, sep24Transaction } = input;

  const streamIds = [...new Set(withdrawals.map((w) => w.stream_id))];
  const hashes = [...new Set(withdrawals.map((w) => w.tx_hash))];

  // Sum raw amounts from the per-stream withdrawal records (not the anchor's
  // amount_in) so the receipt reflects what the stream contract actually paid.
  const totalRaw = withdrawals.reduce(
    (sum, w) => sum + BigInt(w.amount_raw),
    0n
  );
  const totalDisplay = formatUnits(totalRaw, input.decimals);

  const statusHistory = safeStatusHistory(sep24Transaction.status_history);

  // Cross-check the caller-supplied terminal status against the anchor's own
  // `status` field. The anchor is the authority; a mismatch (e.g. still
  // pending, or reports a different terminal state) downgrades to "error" so
  // the receipt is never more optimistic than what the anchor confirmed.
  const verifiedStatus = verifyTerminalStatus(
    input.terminalStatus,
    typeof sep24Transaction.status === "string" ? sep24Transaction.status : undefined
  );

  return {
    schema_version: RECEIPT_SCHEMA_VERSION,
    stream_ids: streamIds,
    withdrawal_hashes: hashes,
    withdrawals,
    asset,
    asset_contract,
    total_amount_raw: totalRaw.toString(),
    total_amount_display: totalDisplay,
    anchor_name: optionalString(anchor.name),
    anchor_domain: optionalString(anchor.domain),
    sep24_transaction_id: sep24Transaction.id,
    terminal_status: verifiedStatus,
    amount_out: optionalString(sep24Transaction.amount_out),
    fee: optionalString(sep24Transaction.amount_fee),
    quoted_amount_out: optionalString(sep24Transaction.quoted_amount_out),
    quoted_fee: optionalString(sep24Transaction.quoted_fee),
    status_history: statusHistory,
    generated_at: input.generatedAt ?? new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Filename generation
// ---------------------------------------------------------------------------

/**
 * Produces a deterministic, collision-safe filename for a receipt download.
 *
 * Pattern: `streampay-offramp-receipt-YYYYMMDD-<short_tx_id>.json`
 * Where <short_tx_id> is the first 8 chars of the SEP-24 transaction id,
 * alphanumeric characters only (safe on all file systems).
 */
export function receiptFilename(receipt: OfframpReceipt): string {
  const date = receipt.generated_at.slice(0, 10).replace(/-/g, "");
  const shortId = receipt.sep24_transaction_id
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 8)
    .toLowerCase();
  return `streampay-offramp-receipt-${date}-${shortId}.json`;
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

/**
 * Serialises a receipt to a pretty-printed JSON string.
 * This is the canonical bundle representation; no CSV variant is needed.
 */
export function serializeReceipt(receipt: OfframpReceipt): string {
  return JSON.stringify(receipt, null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// Helpers (kept internal; duplicated from tax-lots.ts to avoid a circular dep)
// ---------------------------------------------------------------------------

function formatUnits(amount: bigint, decimals: number): string {
  if (decimals <= 0) return amount.toString();
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
