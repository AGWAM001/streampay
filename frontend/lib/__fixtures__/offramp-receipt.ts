/**
 * Shared test fixtures for off-ramp receipt unit tests.
 */

import type {
  AnchorInfo,
  OfframpWithdrawal,
  ReceiptInput,
  Sep24TransactionPayload,
} from "../offramp/receipt.ts";

export const fixtureWithdrawals: OfframpWithdrawal[] = [
  {
    stream_id: "42",
    tx_hash: "aabbccdd1122334455667788",
    amount_raw: "10000000",
    amount_display: "1",
  },
  {
    stream_id: "43",
    tx_hash: "deadbeef99887766554433",
    amount_raw: "5000000",
    amount_display: "0.5",
  },
];

export const fixtureSep24Transaction: Sep24TransactionPayload = {
  id: "sep24-txn-abc123",
  status: "completed",
  amount_in: "15000000",
  amount_out: "14.85",
  amount_fee: "0.15",
  quoted_amount_out: "14.80",
  quoted_fee: "0.20",
  status_history: [
    { status: "pending_anchor", timestamp: "2024-01-15T10:00:00.000Z" },
    { status: "pending_external", timestamp: "2024-01-15T10:05:00.000Z" },
    { status: "completed", timestamp: "2024-01-15T10:30:00.000Z" },
  ],
};

export const fixtureAnchor: AnchorInfo = {
  name: "Example Anchor",
  domain: "anchor.example.com",
};

export const fixtureReceiptInput: ReceiptInput = {
  withdrawals: fixtureWithdrawals,
  asset: "USDC",
  asset_contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  decimals: 7,
  anchor: fixtureAnchor,
  sep24Transaction: fixtureSep24Transaction,
  terminalStatus: "completed",
  generatedAt: "2024-01-15T10:30:00.000Z",
};

/** A payload with every conceivable sensitive key injected. */
export const sensitiveSep24Payload: Record<string, unknown> = {
  id: "sep24-txn-sensitive",
  status: "completed",
  amount_out: "9.99",
  amount_fee: "0.01",
  // KYC
  first_name: "Alice",
  last_name: "Smith",
  email: "alice@example.com",
  email_address: "alice@example.com",
  phone: "+1234567890",
  phone_number: "+1234567890",
  date_of_birth: "1990-01-01",
  ssn: "123-45-6789",
  tax_id: "TAX123",
  id_type: "passport",
  id_number: "P12345678",
  id_country_code: "US",
  id_issue_date: "2015-01-01",
  id_expiration_date: "2025-01-01",
  address: "123 Main St",
  street_address: "123 Main St",
  city: "Springfield",
  state: "IL",
  country: "US",
  zip_code: "62701",
  postal_code: "62701",
  // Bank
  bank_account_number: "987654321",
  bank_account_type: "checking",
  bank_routing_number: "021000021",
  bank_name: "First Bank",
  bank_branch: "Main Branch",
  iban: "DE89370400440532013000",
  bic: "COBADEFFXXX",
  swift: "COBADEFF",
  routing_number: "021000021",
  account_number: "987654321",
  clabe: "032180000118359719",
  mobile_number: "+1234567890",
  mobile_money_number: "+1234567890",
  // Tokens
  more_info_url: "https://anchor.example.com/more?token=supersecret",
  stellar_memo: "MEMO123",
  stellar_memo_type: "text",
  token: "supersecrettoken",
  jwt: "eyJhbGciOiJIUzI1NiJ9",
  auth_token: "auth-secret",
  access_token: "access-secret",
};
