import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OfframpParseError,
  parseSep24Info,
  parseSep24InteractiveResponse,
  parseSep24Transaction,
  parseStellarToml,
} from "./index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.resolve(__dirname, "../__fixtures__/offramp");

function readTextFixture(relPath: string): string {
  return readFileSync(path.join(FIXTURE_ROOT, relPath), "utf8");
}

function readJsonFixture(relPath: string): unknown {
  return JSON.parse(readTextFixture(relPath));
}

function collectFixtureFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...collectFixtureFiles(full));
    } else if (entry.endsWith(".json") || entry.endsWith(".toml") || entry.endsWith(".md")) {
      files.push(full);
    }
  }
  return files;
}

function expectOfframpError(
  fn: () => unknown,
  expectedCode: OfframpParseError["code"]
): OfframpParseError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(OfframpParseError);
    const typed = err as OfframpParseError;
    expect(typed.code).toBe(expectedCode);
    return typed;
  }
  throw new Error(`Expected OfframpParseError(${expectedCode}), but no error was thrown`);
}

describe("SEP-1 stellar.toml conformance", () => {
  it("parses anchor with TRANSFER_SERVER_SEP0024, quoted/unquoted values, comments, and currencies", () => {
    const raw = readTextFixture("sep1/anchor-with-sep24.toml");
    const parsed = parseStellarToml(raw);

    expect(parsed.version).toBe("2.2.0");
    expect(parsed.networkPassphrase).toBe("Test SDF Network ; September 2015");
    expect(parsed.transferServer).toBe("https://anchor.example.test/sep6");
    expect(parsed.transferServerSep24).toBe("https://anchor.example.test/sep24");
    expect(parsed.webAuthEndpoint).toBe("https://anchor.example.test/auth");
    expect(parsed.signingKey).toBe(
      "GANCHORSIGNINGKEYEXAMPLE00000000000000000000000000000001"
    );
    expect(parsed.currencies).toEqual([
      {
        code: "USDC",
        issuer: "GISSUEREXAMPLEUSDC00000000000000000000000000000000000002",
        status: "live",
      },
      {
        code: "EURC",
        issuer: "GISSUEREXAMPLEEURC00000000000000000000000000000000000003",
        status: "live",
      },
    ]);
    expect(parsed).not.toHaveProperty("CUSTOM_ANCHOR_FLAG");
  });

  it("parses anchor with multi-line ACCOUNTS array", () => {
    const res = parseStellarToml(readTextFixture("sep1/anchor-multiline-accounts.toml"));
    expect(res.accounts).toEqual([
      "GANCHORSIGNINGKEYEXAMPLE00000000000000000000000000000001",
      "GANCHOROPERATINGKEYEXAMPLE000000000000000000000000000002",
    ]);
    expect(res.transferServerSep24).toBe("https://anchor.example.test/sep24");
  });

  it("parses anchor without TRANSFER_SERVER_SEP0024", () => {
    const raw = readTextFixture("sep1/anchor-without-sep24.toml");
    const parsed = parseStellarToml(raw);

    expect(parsed.version).toBe("2.0.0");
    expect(parsed.transferServer).toBe("https://legacy-anchor.example.test/sep6");
    expect(parsed.transferServerSep24).toBeUndefined();
    expect(parsed.currencies).toHaveLength(1);
    expect(parsed.currencies[0]?.code).toBe("USDC");
  });

  it("rejects non-HTTPS transfer server URLs with NON_HTTPS_URL", () => {
    const raw = readTextFixture("sep1/malformed-non-https.toml");
    const err = expectOfframpError(() => parseStellarToml(raw), "NON_HTTPS_URL");
    expect(err.field).toBe("TRANSFER_SERVER_SEP0024");
  });

  it("rejects malformed TOML syntax with INVALID_TOML", () => {
    const raw = readTextFixture("sep1/malformed-syntax.toml");
    expectOfframpError(() => parseStellarToml(raw), "INVALID_TOML");
  });
});

describe("SEP-24 /info conformance", () => {
  it("parses standard numeric /info payload and drops unknown fields", () => {
    const parsed = parseSep24Info(readJsonFixture("sep24/info-standard.json"));

    expect(parsed.withdraw.USDC).toEqual({
      enabled: true,
      fee_fixed: 1.5,
      fee_percent: 0.1,
      min_amount: 5,
      max_amount: 10000,
    });
    expect(parsed.withdraw.EURC?.enabled).toBe(true);
    expect(parsed.deposit?.USDC?.enabled).toBe(true);
    expect(parsed).not.toHaveProperty("_unknown_anchor_metadata");
  });

  it("normalizes string-encoded fee and limit values", () => {
    const parsed = parseSep24Info(readJsonFixture("sep24/info-string-fees.json"));

    expect(parsed.withdraw.USDC).toEqual({
      enabled: true,
      fee_fixed: 2,
      fee_percent: 0.25,
      min_amount: 10,
      max_amount: 25000.5,
    });
    expect(parsed.deposit).toBeUndefined();
  });

  it("rejects /info missing withdraw with MISSING_REQUIRED_FIELD", () => {
    expectOfframpError(
      () => parseSep24Info(readJsonFixture("sep24/info-malformed-missing-withdraw.json")),
      "MISSING_REQUIRED_FIELD"
    );
  });

  it("rejects /info with wrong fee type with INVALID_FIELD_TYPE", () => {
    expectOfframpError(
      () => parseSep24Info(readJsonFixture("sep24/info-malformed-bad-fee-type.json")),
      "INVALID_FIELD_TYPE"
    );
  });
});

describe("SEP-24 interactive response conformance", () => {
  it("parses standard interactive response and drops unknown fields", () => {
    const parsed = parseSep24InteractiveResponse(
      readJsonFixture("sep24/interactive-standard.json")
    );

    expect(parsed).toEqual({
      type: "interactive_customer_info_needed",
      url: "https://anchor.example.test/sep24/interactive?transaction_id=tx_fixture_001",
      id: "tx_fixture_001",
    });
  });

  it("parses extremely long interactive URL with query params without truncation", () => {
    const raw = readJsonFixture("sep24/interactive-long-url.json") as { url: string; id: string };
    const parsed = parseSep24InteractiveResponse(raw);

    expect(parsed.id).toBe("tx_fixture_002");
    expect(parsed.url).toBe(raw.url);
    expect(parsed.url.length).toBeGreaterThan(200);
    expect(parsed).not.toHaveProperty("unknown_field");
  });

  it("rejects non-HTTPS interactive URL with NON_HTTPS_URL", () => {
    expectOfframpError(
      () =>
        parseSep24InteractiveResponse(
          readJsonFixture("sep24/interactive-malformed-non-https.json")
        ),
      "NON_HTTPS_URL"
    );
  });

  it("rejects interactive response missing id with MISSING_REQUIRED_FIELD", () => {
    expectOfframpError(
      () =>
        parseSep24InteractiveResponse(
          readJsonFixture("sep24/interactive-malformed-missing-id.json")
        ),
      "MISSING_REQUIRED_FIELD"
    );
  });
});

describe("SEP-24 transaction status conformance", () => {
  it("parses pending_user_transfer_start across two anchor shapes", () => {
    const a = parseSep24Transaction(
      readJsonFixture("sep24/tx-pending-user-transfer-start-a.json")
    );
    expect(a.status).toBe("pending_user_transfer_start");
    expect(a.amount_in).toBe("250.00");
    expect(a.amount_out).toBeUndefined();
    expect(a.withdraw_memo_type).toBe("text");
    expect(a.more_info_url).toContain("trace=");
    expect(a).not.toHaveProperty("extra_anchor_field");

    const b = parseSep24Transaction(
      readJsonFixture("sep24/tx-pending-user-transfer-start-b.json")
    );
    expect(b.status).toBe("pending_user_transfer_start");
    expect(b.status_eta).toBe(120);
    expect(b.amount_in).toBe("500");
    expect(b.withdraw_memo_type).toBe("id");
  });

  it("parses pending_anchor across two anchor shapes (string and numeric amounts)", () => {
    const a = parseSep24Transaction(readJsonFixture("sep24/tx-pending-anchor-a.json"));
    expect(a.status).toBe("pending_anchor");
    expect(a.amount_in).toBe("250.00");
    expect(a.amount_out).toBe("246.00");
    expect(a.amount_fee).toBe("4.00");

    const b = parseSep24Transaction(readJsonFixture("sep24/tx-pending-anchor-b.json"));
    expect(b.status).toBe("pending_anchor");
    expect(b.amount_in).toBe("1000");
    expect(b.amount_out).toBe("996.5");
    expect(b.amount_fee).toBe("3.5");
    expect(b).not.toHaveProperty("custom_clearing_rail");
  });

  it("parses completed across two anchor shapes", () => {
    const a = parseSep24Transaction(readJsonFixture("sep24/tx-completed-a.json"));
    expect(a.status).toBe("completed");
    expect(a.refunded).toBe(false);
    expect(a.completed_at).toBe("2026-01-15T11:30:00Z");

    const b = parseSep24Transaction(readJsonFixture("sep24/tx-completed-b.json"));
    expect(b.status).toBe("completed");
    expect(b.amount_fee).toBeUndefined();
    expect(b).not.toHaveProperty("anchor_internal_batch");
  });

  it("parses error state across two anchor shapes", () => {
    const a = parseSep24Transaction(readJsonFixture("sep24/tx-error-a.json"));
    expect(a.status).toBe("error");
    expect(a.status_eta).toBeUndefined();
    expect(a.message).toContain("Jurisdiction");

    const b = parseSep24Transaction(readJsonFixture("sep24/tx-error-b.json"));
    expect(b.status).toBe("error");
    expect(b.message).toBeUndefined();
    expect(b).not.toHaveProperty("unknown_error_code");
  });

  it("drops KYC and fiat custody fields if returned by an anchor", () => {
    const parsed = parseSep24Transaction({
      transaction: {
        id: "tx_kyc_drop_check",
        status: "completed",
        amount_in: "100.00",
        amount_out: "98.50",
        kyc_status: "approved",
        bank_account_last4: "4821",
        iban: "DE00000000000000000000",
        fiat_payout_reference: "ACH-0000",
        ssn: "000-00-0000",
      },
    });

    expect(parsed.id).toBe("tx_kyc_drop_check");
    expect(parsed).not.toHaveProperty("kyc_status");
    expect(parsed).not.toHaveProperty("bank_account_last4");
    expect(parsed).not.toHaveProperty("iban");
    expect(parsed).not.toHaveProperty("fiat_payout_reference");
    expect(parsed).not.toHaveProperty("ssn");
  });

  it("rejects malformed transaction payloads with typed errors", () => {
    expectOfframpError(
      () => parseSep24Transaction(readJsonFixture("sep24/tx-malformed-missing-id.json")),
      "MISSING_REQUIRED_FIELD"
    );
    expectOfframpError(
      () => parseSep24Transaction(readJsonFixture("sep24/tx-malformed-bad-status.json")),
      "INVALID_FIELD_TYPE"
    );
    expectOfframpError(
      () =>
        parseSep24Transaction(
          readJsonFixture("sep24/tx-malformed-non-https-more-info.json")
        ),
      "NON_HTTPS_URL"
    );
  });
});

describe("Offramp fixture sanitization guard", () => {
  const FORBIDDEN_KEY_PATTERN =
    /(?:^|[^a-z0-9_])(access_token|refresh_token|bearer|jwt|client_secret|api_key|secret_key|password|kyc_status|kyc_verified|ssn|passport|iban|routing_number|bank_account|account_number|fiat_payout_reference)[a-z0-9_]*/i;
  const JWT_VALUE_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
  const STELLAR_SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/;

  it("matches underscore-suffixed sensitive keys like bank_account_last4", () => {
    expect('{"bank_account_last4": "1234"}').toMatch(FORBIDDEN_KEY_PATTERN);
  });

  it("ensures all offramp fixtures are free of tokens, secrets, and KYC/bank keys", () => {
    const files = collectFixtureFiles(FIXTURE_ROOT);
    expect(files.length).toBeGreaterThanOrEqual(15);

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const rel = path.relative(FIXTURE_ROOT, file);
      expect(content, `Forbidden token/KYC/bank key in ${rel}`).not.toMatch(
        FORBIDDEN_KEY_PATTERN
      );
      expect(content, `JWT-shaped token in ${rel}`).not.toMatch(JWT_VALUE_PATTERN);
      expect(content, `Stellar secret seed in ${rel}`).not.toMatch(
        STELLAR_SECRET_SEED_PATTERN
      );
    }
  });
});
