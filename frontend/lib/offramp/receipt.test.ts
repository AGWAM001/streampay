/**
 * Unit tests for off-ramp receipt bundle assembly and redaction.
 *
 * Uses node:test (same runner as tax-lots.test.ts) so the suite is included
 * in `npm test` via `node --test`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  assembleReceipt,
  receiptFilename,
  redactSensitiveKeys,
  serializeReceipt,
  RECEIPT_SCHEMA_VERSION,
  SENSITIVE_KEYS,
  type OfframpReceipt,
} from "./receipt.ts";
import {
  fixtureReceiptInput,
  fixtureSep24Transaction,
  fixtureWithdrawals,
  fixtureAnchor,
  sensitiveSep24Payload,
} from "../__fixtures__/offramp-receipt.ts";

// ---------------------------------------------------------------------------
// Assembly tests
// ---------------------------------------------------------------------------

describe("assembleReceipt — basic assembly", () => {
  it("populates top-level fields from input", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.equal(receipt.schema_version, RECEIPT_SCHEMA_VERSION);
    assert.equal(receipt.sep24_transaction_id, "sep24-txn-abc123");
    assert.equal(receipt.terminal_status, "completed");
    assert.equal(receipt.asset, "USDC");
    assert.equal(receipt.anchor_name, "Example Anchor");
    assert.equal(receipt.anchor_domain, "anchor.example.com");
    assert.equal(receipt.generated_at, "2024-01-15T10:30:00.000Z");
  });

  it("sums withdrawal amounts correctly", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    // 10000000 + 5000000 = 15000000 raw; 1.5 at 7 decimals
    assert.equal(receipt.total_amount_raw, "15000000");
    assert.equal(receipt.total_amount_display, "1.5");
  });

  it("deduplicates stream ids and hashes", () => {
    const duplicated = {
      ...fixtureReceiptInput,
      withdrawals: [...fixtureWithdrawals, ...fixtureWithdrawals],
    };
    const receipt = assembleReceipt(duplicated);
    assert.deepEqual(receipt.stream_ids, ["42", "43"]);
    assert.deepEqual(receipt.withdrawal_hashes, [
      "aabbccdd1122334455667788",
      "deadbeef99887766554433",
    ]);
  });

  it("includes all withdrawal detail records", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.equal(receipt.withdrawals.length, 2);
    assert.equal(receipt.withdrawals[0].stream_id, "42");
    assert.equal(receipt.withdrawals[1].stream_id, "43");
  });

  it("copies anchor-reported amounts and fees", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.equal(receipt.amount_out, "14.85");
    assert.equal(receipt.fee, "0.15");
    assert.equal(receipt.quoted_amount_out, "14.80");
    assert.equal(receipt.quoted_fee, "0.20");
  });

  it("renders missing optional anchor fields as null, not invented values", () => {
    const noAmounts = {
      ...fixtureReceiptInput,
      sep24Transaction: { id: "txn-sparse", status: "completed" },
    };
    const receipt = assembleReceipt(noAmounts);
    assert.equal(receipt.amount_out, null, "amount_out must be null when absent");
    assert.equal(receipt.fee, null, "fee must be null when absent");
    assert.equal(receipt.quoted_amount_out, null, "quoted_amount_out must be null when absent");
    assert.equal(receipt.quoted_fee, null, "quoted_fee must be null when absent");
  });

  it("includes full status history", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.equal(receipt.status_history.length, 3);
    assert.equal(receipt.status_history[0].status, "pending_anchor");
    assert.equal(receipt.status_history[2].status, "completed");
    assert.equal(receipt.status_history[2].timestamp, "2024-01-15T10:30:00.000Z");
  });

  it("handles missing status_history gracefully", () => {
    const noHistory = {
      ...fixtureReceiptInput,
      sep24Transaction: { ...fixtureSep24Transaction, status_history: undefined },
    };
    const receipt = assembleReceipt(noHistory);
    assert.deepEqual(receipt.status_history, []);
  });

  it("handles status_history entries with missing timestamp", () => {
    const partialHistory = {
      ...fixtureReceiptInput,
      sep24Transaction: {
        ...fixtureSep24Transaction,
        status_history: [{ status: "pending_anchor" }],
      },
    };
    const receipt = assembleReceipt(partialHistory);
    assert.equal(receipt.status_history[0].timestamp, null);
  });

  it("generates a fresh timestamp when generatedAt is omitted", () => {
    const noFixedTime = { ...fixtureReceiptInput, generatedAt: undefined };
    const before = Date.now();
    const receipt = assembleReceipt(noFixedTime);
    const after = Date.now();
    const ts = Date.parse(receipt.generated_at);
    assert.ok(ts >= before && ts <= after, "generated_at must be near now");
  });

  it("marks terminal status for refunded cash-outs", () => {
    const refunded = {
      ...fixtureReceiptInput,
      terminalStatus: "refunded" as const,
      sep24Transaction: { ...fixtureSep24Transaction, status: "refunded" },
    };
    const receipt = assembleReceipt(refunded);
    assert.equal(receipt.terminal_status, "refunded");
  });

  it("marks terminal status for error cash-outs", () => {
    const errored = {
      ...fixtureReceiptInput,
      terminalStatus: "error" as const,
      sep24Transaction: { ...fixtureSep24Transaction, status: "error" },
    };
    const receipt = assembleReceipt(errored);
    assert.equal(receipt.terminal_status, "error");
  });

  it("renders null anchor name/domain when not provided", () => {
    const noAnchor = {
      ...fixtureReceiptInput,
      anchor: {},
    };
    const receipt = assembleReceipt(noAnchor);
    assert.equal(receipt.anchor_name, null);
    assert.equal(receipt.anchor_domain, null);
  });
});

// ---------------------------------------------------------------------------
// Terminal status verification tests
// ---------------------------------------------------------------------------

describe("assembleReceipt — terminal status verification", () => {
  it("keeps 'completed' when anchor also reports completed", () => {
    const receipt = assembleReceipt(fixtureReceiptInput); // status: "completed"
    assert.equal(receipt.terminal_status, "completed");
  });

  it("downgrades to 'error' when caller says completed but anchor says pending_anchor", () => {
    const mismatch = {
      ...fixtureReceiptInput,
      terminalStatus: "completed" as const,
      sep24Transaction: { ...fixtureSep24Transaction, status: "pending_anchor" },
    };
    const receipt = assembleReceipt(mismatch);
    assert.equal(receipt.terminal_status, "error",
      "anchor disagreement must downgrade to error — never produce a completed receipt for a non-completed anchor status");
  });

  it("downgrades to 'error' when caller says refunded but anchor says completed", () => {
    const mismatch = {
      ...fixtureReceiptInput,
      terminalStatus: "refunded" as const,
      sep24Transaction: { ...fixtureSep24Transaction, status: "completed" },
    };
    const receipt = assembleReceipt(mismatch);
    assert.equal(receipt.terminal_status, "error");
  });

  it("keeps 'refunded' when anchor also reports refunded", () => {
    const refunded = {
      ...fixtureReceiptInput,
      terminalStatus: "refunded" as const,
      sep24Transaction: { ...fixtureSep24Transaction, status: "refunded" },
    };
    const receipt = assembleReceipt(refunded);
    assert.equal(receipt.terminal_status, "refunded");
  });

  it("keeps 'error' for any anchor error-class status", () => {
    for (const status of ["error", "expired", "no_market", "too_small", "too_large"]) {
      const errored = {
        ...fixtureReceiptInput,
        terminalStatus: "error" as const,
        sep24Transaction: { ...fixtureSep24Transaction, status },
      };
      const receipt = assembleReceipt(errored);
      assert.equal(receipt.terminal_status, "error", `expected error for anchor status ${status}`);
    }
  });

  it("trusts caller when anchor status is absent (no cross-check possible)", () => {
    const noStatus = {
      ...fixtureReceiptInput,
      sep24Transaction: { id: "txn-no-status" } as typeof fixtureSep24Transaction,
    };
    const receipt = assembleReceipt(noStatus);
    assert.equal(receipt.terminal_status, fixtureReceiptInput.terminalStatus);
  });
});



describe("redactSensitiveKeys — strips all PII/token fields", () => {
  it("strips every key listed in SENSITIVE_KEYS even when present in source payload", () => {
    const redacted = redactSensitiveKeys(sensitiveSep24Payload);
    for (const key of SENSITIVE_KEYS) {
      assert.ok(
        !(key in redacted),
        `Sensitive key "${key}" must be stripped from the redacted output`
      );
    }
  });

  it("retains safe fields after redaction", () => {
    const redacted = redactSensitiveKeys(sensitiveSep24Payload);
    assert.equal(redacted.id, "sep24-txn-sensitive");
    assert.equal(redacted.status, "completed");
    assert.equal(redacted.amount_out, "9.99");
    assert.equal(redacted.amount_fee, "0.01");
  });

  it("does not mutate the original record", () => {
    const original = { ...sensitiveSep24Payload };
    redactSensitiveKeys(sensitiveSep24Payload);
    assert.deepEqual(sensitiveSep24Payload, original);
  });

  it("handles an empty record", () => {
    assert.deepEqual(redactSensitiveKeys({}), {});
  });

  it("strips sensitive keys nested inside a child object", () => {
    const nested = {
      id: "txn-nested",
      kyc_data: {
        first_name: "Alice",
        last_name: "Smith",
        safe_field: "keep-me",
      },
    };
    const redacted = redactSensitiveKeys(nested) as {
      kyc_data: { first_name?: unknown; last_name?: unknown; safe_field?: unknown };
    };
    assert.ok(!("first_name" in redacted.kyc_data), "first_name must be stripped from nested object");
    assert.ok(!("last_name" in redacted.kyc_data), "last_name must be stripped from nested object");
    assert.equal(redacted.kyc_data.safe_field, "keep-me");
  });

  it("strips sensitive keys nested inside an array of objects", () => {
    const withArray = {
      id: "txn-array",
      kyc_steps: [
        { step: "identity", ssn: "123-45-6789", status: "verified" },
        { step: "bank", bank_account_number: "9999", status: "verified" },
      ],
    };
    const redacted = redactSensitiveKeys(withArray) as {
      kyc_steps: Array<Record<string, unknown>>;
    };
    assert.ok(!("ssn" in redacted.kyc_steps[0]), "ssn must be stripped from array element");
    assert.equal(redacted.kyc_steps[0].status, "verified");
    assert.ok(!("bank_account_number" in redacted.kyc_steps[1]), "bank_account_number must be stripped");
    assert.equal(redacted.kyc_steps[1].status, "verified");
  });

  it("covers the full SENSITIVE_KEYS set — no gaps for known-sensitive keys", () => {
    // This is the canonical exhaustive list from the issue requirements.
    const required = [
      "first_name", "last_name", "email", "email_address", "phone", "phone_number",
      "date_of_birth", "ssn", "tax_id", "id_type", "id_number", "id_country_code",
      "id_issue_date", "id_expiration_date", "address", "street_address", "city",
      "state", "country", "zip_code", "postal_code",
      "bank_account_number", "bank_account_type", "bank_routing_number", "bank_name",
      "bank_branch", "iban", "bic", "swift", "routing_number", "account_number",
      "clabe", "mobile_number", "mobile_money_number",
      "more_info_url", "stellar_memo", "stellar_memo_type", "token", "jwt",
      "auth_token", "access_token",
    ];
    for (const key of required) {
      assert.ok(
        SENSITIVE_KEYS.has(key),
        `"${key}" must be in SENSITIVE_KEYS`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Filename tests
// ---------------------------------------------------------------------------

describe("receiptFilename", () => {
  it("produces a deterministic collision-safe filename", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    const name = receiptFilename(receipt);
    assert.equal(name, "streampay-offramp-receipt-20240115-sep24txn.json");
  });

  it("strips non-alphanumeric characters from the transaction id segment", () => {
    const receipt: OfframpReceipt = {
      ...assembleReceipt(fixtureReceiptInput),
      sep24_transaction_id: "txn-abc!@#123",
      generated_at: "2024-06-01T00:00:00.000Z",
    };
    const name = receiptFilename(receipt);
    assert.match(name, /^streampay-offramp-receipt-20240601-[a-z0-9]+\.json$/);
  });
});

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

describe("serializeReceipt", () => {
  it("produces valid JSON that round-trips", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    const json = serializeReceipt(receipt);
    const parsed = JSON.parse(json) as OfframpReceipt;
    assert.deepEqual(parsed, receipt);
  });

  it("ends with a newline", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.ok(serializeReceipt(receipt).endsWith("\n"));
  });
});

// ---------------------------------------------------------------------------
// Golden-file test — matches ../lib/__fixtures__/tax-lots.golden.json precedent
// ---------------------------------------------------------------------------

describe("golden-file: JSON bundle shape", () => {
  it("matches the versioned golden fixture", async () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    const actual = serializeReceipt(receipt);
    const expected = await readFile(
      new URL("../__fixtures__/offramp-receipt.golden.json", import.meta.url),
      "utf8"
    );
    assert.equal(actual, expected);
  });
});

// ---------------------------------------------------------------------------
// Multi-stream edge cases
// ---------------------------------------------------------------------------

describe("multi-stream cash-out", () => {
  it("lists all hashes and shows per-stream breakdown", () => {
    const receipt = assembleReceipt(fixtureReceiptInput);
    assert.equal(receipt.withdrawals.length, 2);
    assert.equal(receipt.stream_ids.length, 2);
    assert.equal(receipt.withdrawal_hashes.length, 2);
    // Total is the sum, not invented
    assert.equal(receipt.total_amount_raw, "15000000");
  });
});

// ---------------------------------------------------------------------------
// Single-stream edge cases
// ---------------------------------------------------------------------------

describe("single-stream cash-out", () => {
  it("works with a single withdrawal", () => {
    const single = {
      ...fixtureReceiptInput,
      withdrawals: [fixtureWithdrawals[0]],
    };
    const receipt = assembleReceipt(single);
    assert.equal(receipt.stream_ids.length, 1);
    assert.equal(receipt.total_amount_raw, "10000000");
    assert.equal(receipt.total_amount_display, "1");
  });
});
