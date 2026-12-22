/**
 * SEP-31/SEP-38 anchor payout tests (issue #1013).
 *
 * Unit coverage for discovery / quote expiry / status mapping / KYC
 * redaction, plus mock-anchor integration (happy, error, refund) over a
 * fetch mock — CI never talks to a live anchor.
 */

import { describe, expect, it, vi } from "vitest";
import {
  AnchorPayoutClient,
  AnchorUnsupportedError,
  QuoteExpiredError,
  assertAnchorSupports,
  backoffDelayMs,
  buildIndexerPayload,
  buildLogPayload,
  isQuoteExpired,
  mapSep31Status,
  parseAnchorToml,
  parseSep31Info,
  parseSep31Transaction,
  pickAnchorFields,
  pollSep31Status,
  quoteSecondsRemaining,
  redactForLog,
  requireReceiveAsset,
  sep31Timeline,
  type PayoutConfirmation,
  type Sep31Transaction,
} from "./index";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const KYC_SECRET = "Adaeze-Recipient-Secret-Name";
const BANK_SECRET = "0123456789-secret-account";

const TOML = `
TRANSFER_SERVER_SEP0031="https://anchor.example.com/sep31"
ANCHOR_QUOTE_SERVER="https://anchor.example.com/sep38"
WEB_AUTH_ENDPOINT="https://anchor.example.com/auth"
NETWORK_PASSPHRASE="Test SDF Network ; September 2015"

[DOCUMENTATION]
ORG_NAME="Example Anchor"
ORG_SUPPORT_EMAIL="support@anchor.example.com"

[[CURRENCIES]]
code="USDC"
issuer="GISSUER"
status="live"
countries=["NG", "GH"]

[[CURRENCIES]]
code="EURC"
status="dead"
`;

const INFO = {
  receive: {
    USDC: {
      quotes_supported: true,
      quotes_required: true,
      fee_fixed: 1,
      fields: {
        transaction: {
          receiver_account_number: { description: "Bank account" },
          receiver_bank: { description: "Bank name" },
        },
        customer: {
          first_name: { description: "First name" },
          last_name: { description: "Last name" },
          email_address: { description: "Email", optional: true },
        },
      },
    },
  },
};

function quoteBody(expiresAt = new Date(NOW + 60_000).toISOString()) {
  return {
    id: "quote-1",
    expires_at: expiresAt,
    total_price: "1500.5",
    price: "1500",
    sell_asset: "stellar:USDC:GISSUER",
    sell_amount: "10",
    buy_asset: "iso4217:NGN",
    buy_amount: "15000",
    fee: { total: "0.5", asset: "stellar:USDC:GISSUER", details: [] },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  } as unknown as Response;
}

function textResponse(body: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => body,
    headers: { get: () => null },
  } as unknown as Response;
}

interface MockAnchor {
  fetchFn: typeof fetch;
  calls: Array<{ url: string; init?: RequestInit }>;
}

/** Mock anchor: toml + /info + /quote + create + a status script. */
function mockAnchor(options: {
  toml?: string;
  statuses?: Array<Record<string, unknown>>;
  createStatus?: number;
  quoteExpiresAt?: string;
} = {}): MockAnchor {
  const calls: MockAnchor["calls"] = [];
  const statuses = [...(options.statuses ?? [{ status: "completed" }])];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/.well-known/stellar.toml")) {
      return textResponse(options.toml ?? TOML);
    }
    if (url.endsWith("/sep31/info")) return jsonResponse(INFO);
    if (url.endsWith("/sep38/quote")) {
      return jsonResponse(quoteBody(options.quoteExpiresAt));
    }
    if (url.endsWith("/sep31/transactions") && init?.method === "POST") {
      if (options.createStatus && options.createStatus >= 400) {
        // Anchor error bodies may echo submitted KYC; the client must not.
        return jsonResponse(
          { error: `rejected for ${KYC_SECRET} ${BANK_SECRET}` },
          options.createStatus
        );
      }
      return jsonResponse(
        {
          id: "tx-1",
          stellar_account_id: "GANCHORACCOUNT",
          stellar_memo_type: "hash",
          stellar_memo: "memo-1",
        },
        201
      );
    }
    if (url.includes("/sep31/transactions/")) {
      const next = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return jsonResponse({ transaction: { id: "tx-1", ...next } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function confirmation(
  overrides: Partial<PayoutConfirmation> = {}
): PayoutConfirmation {
  return {
    confirmed: true,
    recipientLabel: "Recipient in NG",
    amount: "10",
    rate: "1500",
    feeTotal: "0.5",
    anchorDomain: "anchor.example.com",
    confirmedAtMs: NOW,
    ...overrides,
  };
}

async function quotedClient(
  mock: MockAnchor,
  extra: Partial<ConstructorParameters<typeof AnchorPayoutClient>[0]> = {}
) {
  const client = new AnchorPayoutClient({
    homeDomain: "anchor.example.com",
    fetchFn: mock.fetchFn,
    authToken: "test-sep10-token",
    now: () => NOW,
    ...extra,
  });
  const info = await client.getInfo();
  const receiveAsset = requireReceiveAsset(info, "USDC");
  const quote = await client.getQuote({
    assetCode: "USDC",
    sellAsset: "stellar:USDC:GISSUER",
    buyAsset: "iso4217:NGN",
    sellAmount: "10",
    countryCode: "NG",
  });
  return { client, receiveAsset, quote };
}

const KYC = {
  customerFields: {
    first_name: KYC_SECRET,
    last_name: "Example",
    undeclared_secret_field: "must-not-be-sent",
  },
  transactionFields: {
    receiver_account_number: BANK_SECRET,
    receiver_bank: "Example Bank",
  },
};

describe("SEP-1 discovery", () => {
  it("parses SEP-31/SEP-38 endpoints, currencies, countries, support", () => {
    const d = parseAnchorToml(TOML, "anchor.example.com");
    expect(d.transferServerSep31).toBe("https://anchor.example.com/sep31");
    expect(d.quoteServer).toBe("https://anchor.example.com/sep38");
    expect(d.supportsSep31WithQuotes).toBe(true);
    expect(d.isTestnet).toBe(true);
    expect(d.supportLink).toBe("mailto:support@anchor.example.com");
    expect(d.currencies[0]).toMatchObject({
      code: "USDC",
      status: "live",
      countries: ["NG", "GH"],
    });
    expect(d.countries).toEqual(["NG", "GH"]);
  });

  it("accepts DIRECT_PAYMENT_SERVER / QUOTE_SERVER aliases", () => {
    const d = parseAnchorToml(
      'DIRECT_PAYMENT_SERVER="https://a.example.com/sep31"\n' +
        'QUOTE_SERVER="https://a.example.com/sep38"\n',
      "a.example.com"
    );
    expect(d.transferServerSep31).toBe("https://a.example.com/sep31");
    expect(d.quoteServer).toBe("https://a.example.com/sep38");
  });

  it("fails closed: unsupported anchor, dead asset, undeclared country", () => {
    const sep24Only = parseAnchorToml(
      'TRANSFER_SERVER_SEP0024="https://anchor.example.com/sep24"',
      "anchor.example.com"
    );
    expect(sep24Only.supportsSep31WithQuotes).toBe(false);
    expect(() => assertAnchorSupports(sep24Only)).toThrow(
      AnchorUnsupportedError
    );

    const d = parseAnchorToml(TOML, "anchor.example.com");
    expect(() => assertAnchorSupports(d, { assetCode: "EURC" })).toThrow(
      /dead/
    );
    expect(() => assertAnchorSupports(d, { assetCode: "XLM" })).toThrow(
      /does not list/
    );
    expect(() =>
      assertAnchorSupports(d, { assetCode: "USDC", countryCode: "KE" })
    ).toThrow(/does not declare payout support for KE/);
    expect(() =>
      assertAnchorSupports(d, {
        assetCode: "USDC",
        countryCode: "NG",
        requireQuote: true,
      })
    ).not.toThrow();
  });

  it("refuses non-HTTPS endpoints and currency-block endpoint spoofing", () => {
    expect(() =>
      parseAnchorToml(
        'TRANSFER_SERVER_SEP0031="http://anchor.example.com/sep31"',
        "anchor.example.com"
      )
    ).toThrow(/not an HTTPS URL/);
    const d = parseAnchorToml(
      `${TOML}\n[[CURRENCIES]]\ncode="USDC"\n` +
        'TRANSFER_SERVER_SEP0031="https://evil.example.com/sep31"\n',
      "anchor.example.com"
    );
    expect(d.transferServerSep31).toBe("https://anchor.example.com/sep31");
  });
});

describe("SEP-38 quote expiry", () => {
  const req = {
    sellAsset: "stellar:USDC:GISSUER",
    buyAsset: "iso4217:NGN",
    sellAmount: "10",
  };

  it("parses rate/fees and counts down to expiry", async () => {
    const { parseSep38FirmQuote } = await import("./quote");
    const quote = parseSep38FirmQuote(quoteBody(), req, NOW);
    expect(quote.price).toBe("1500");
    expect(quote.feeTotal).toBe("0.5");
    expect(quoteSecondsRemaining(quote, NOW)).toBe(60);
    expect(isQuoteExpired(quote, NOW + 59_000)).toBe(false);
    expect(isQuoteExpired(quote, NOW + 60_000)).toBe(true);
    expect(quoteSecondsRemaining(quote, NOW + 999_000)).toBe(0);
  });

  it("rejects an already-expired quote from the anchor", async () => {
    const { parseSep38FirmQuote } = await import("./quote");
    expect(() =>
      parseSep38FirmQuote(
        quoteBody(new Date(NOW - 1).toISOString()),
        req,
        NOW
      )
    ).toThrow(QuoteExpiredError);
  });
});

describe("SEP-31 status mapping + polling", () => {
  it("maps every required phase; unknown never reads as complete", () => {
    for (const phase of [
      "pending_sender",
      "pending_stellar",
      "pending_receiver",
      "completed",
      "error",
      "refunded",
    ] as const) {
      expect(mapSep31Status(phase)).toBe(phase);
    }
    expect(mapSep31Status("pending_customer_info_update")).toBe(
      "pending_sender"
    );
    expect(mapSep31Status("some_future_status")).toBe("unknown");
    const tx = parseSep31Transaction(
      { transaction: { id: "tx-1", status: "pending_receiver" } },
      "tx-1",
      NOW
    );
    expect(tx.phase).not.toBe("completed");
    expect(tx.terminal).toBe(false);
  });

  it("timeline shows refund/error as failed terminal, not progress", () => {
    expect(sep31Timeline("refunded").at(-1)).toEqual({
      phase: "refunded",
      state: "failed",
    });
    expect(sep31Timeline("error").at(-1)?.state).toBe("failed");
    expect(sep31Timeline("pending_stellar")).toEqual([
      { phase: "pending_sender", state: "done" },
      { phase: "pending_stellar", state: "current" },
      { phase: "pending_receiver", state: "upcoming" },
      { phase: "completed", state: "upcoming" },
    ]);
  });

  it("polls with exponential backoff until terminal", async () => {
    const phases = [
      "pending_sender",
      "pending_stellar",
      "pending_receiver",
      "completed",
    ] as const;
    let i = 0;
    const delays: number[] = [];
    const seen: string[] = [];
    const final = await pollSep31Status(
      async () =>
        parseSep31Transaction(
          { transaction: { id: "tx-1", status: phases[i++] } },
          "tx-1",
          NOW
        ),
      {
        initialDelayMs: 100,
        maxDelayMs: 250,
        random: () => 0,
        sleep: async (ms) => {
          delays.push(ms);
        },
        onUpdate: (s) => seen.push(s.phase),
      }
    );
    expect(final.phase).toBe("completed");
    expect(seen).toEqual([...phases]);
    expect(delays).toEqual([100, 200, 250]);
    expect(backoffDelayMs(10, { initialDelayMs: 100, maxDelayMs: 250 })).toBe(
      250
    );
  });

  it("poll errors back off too, and exhaustion throws (no stale success)", async () => {
    const fetchStatus = vi
      .fn<() => Promise<Sep31Transaction>>()
      .mockRejectedValue(new Error("anchor down"));
    await expect(
      pollSep31Status(fetchStatus, {
        maxAttempts: 3,
        random: () => 0,
        sleep: async () => {},
      })
    ).rejects.toThrow("anchor down");
    expect(fetchStatus).toHaveBeenCalledTimes(3);
  });
});

describe("KYC field scoping + redaction", () => {
  it("only anchor-declared fields are picked for submission", () => {
    const asset = requireReceiveAsset(parseSep31Info(INFO), "USDC");
    const picked = pickAnchorFields(KYC.customerFields, asset.customerFields);
    expect(picked).toEqual({ first_name: KYC_SECRET, last_name: "Example" });
    expect(() => requireReceiveAsset(parseSep31Info(INFO), "EURC")).toThrow(
      /does not list EURC/
    );
  });

  it("logger and indexer payloads exclude KYC values", () => {
    const log = buildLogPayload(
      "anchor_payout.create",
      {
        anchorDomain: "anchor.example.com",
        request: { fields: { customer: KYC.customerFields, transaction: KYC.transactionFields } },
      },
      ["first_name", "last_name", "receiver_account_number", "receiver_bank"]
    );
    const tx = parseSep31Transaction(
      {
        transaction: {
          id: "tx-1",
          status: "pending_receiver",
          amount_in: "10",
          amount_out: "15000",
        },
      },
      "tx-1",
      NOW
    );
    const indexer = buildIndexerPayload({
      anchorDomain: "anchor.example.com",
      assetCode: "USDC",
      transaction: tx,
    });
    for (const payload of [log, indexer]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(KYC_SECRET);
      expect(serialized).not.toContain(BANK_SECRET);
      expect(serialized).not.toContain("must-not-be-sent");
    }
    expect(redactForLog({ first_name: KYC_SECRET })).toEqual({
      first_name: "[redacted]",
    });
  });
});

describe("mock-anchor integration", () => {
  it("happy path: discover → info → quote → confirm → create → poll", async () => {
    const mock = mockAnchor({
      statuses: [
        { status: "pending_sender" },
        { status: "pending_stellar", stellar_transaction_id: "hash-1" },
        { status: "pending_receiver" },
        {
          status: "completed",
          amount_in: "10",
          amount_out: "15000",
          amount_fee: "0.5",
        },
      ],
    });
    const logs: Array<Record<string, unknown>> = [];
    const indexed: unknown[] = [];
    const { client, receiveAsset, quote } = await quotedClient(mock, {
      logger: (p) => logs.push(p),
      indexerSink: (p) => indexed.push(p),
    });

    const created = await client.createTransaction({
      assetCode: "USDC",
      quote,
      confirmation: confirmation(),
      receiveAsset,
      ...KYC,
    });
    expect(created).toMatchObject({
      id: "tx-1",
      stellarAccountId: "GANCHORACCOUNT",
      stellarMemo: "memo-1",
      requiresUserSigning: true,
      custodial: false,
    });

    const createCall = mock.calls.find(
      (c) => c.url.endsWith("/sep31/transactions") && c.init?.method === "POST"
    )!;
    const body = JSON.parse(String(createCall.init?.body));
    expect(body).toMatchObject({ amount: "10", asset_code: "USDC", quote_id: "quote-1" });
    expect(body.fields.customer).toEqual({
      first_name: KYC_SECRET,
      last_name: "Example",
    });
    expect(JSON.stringify(body)).not.toContain("must-not-be-sent");
    const quoteCall = mock.calls.find((c) => c.url.endsWith("/sep38/quote"))!;
    expect(JSON.parse(String(quoteCall.init?.body)).context).toBe("sep31");

    const seen: string[] = [];
    const final = await client.pollTransaction("tx-1", {
      assetCode: "USDC",
      random: () => 0,
      sleep: async () => {},
      onUpdate: (s) => seen.push(s.phase),
    });
    expect(seen).toEqual([
      "pending_sender",
      "pending_stellar",
      "pending_receiver",
      "completed",
    ]);
    expect(final.phase).toBe("completed");

    // KYC reached the anchor only — never the logger or indexer sink.
    for (const payload of [...logs, ...indexed]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(KYC_SECRET);
      expect(serialized).not.toContain(BANK_SECRET);
    }
    expect(indexed.length).toBeGreaterThan(0);
  });

  it("creation without matching explicit confirmation never POSTs", async () => {
    const mock = mockAnchor();
    const { client, receiveAsset, quote } = await quotedClient(mock);
    await expect(
      client.createTransaction({
        assetCode: "USDC",
        quote,
        confirmation: confirmation({ amount: "999" }),
        receiveAsset,
        ...KYC,
      })
    ).rejects.toThrow(/Confirmation does not match/);
    await expect(
      client.createTransaction({
        assetCode: "USDC",
        quote,
        confirmation: { ...confirmation(), confirmed: false } as never,
        receiveAsset,
        ...KYC,
      })
    ).rejects.toThrow(/Explicit user confirmation/);
    expect(
      mock.calls.some((c) => c.init?.method === "POST" && c.url.includes("/sep31/"))
    ).toBe(false);
  });

  it("quote expiring between confirm and submit blocks creation", async () => {
    const mock = mockAnchor();
    let now = NOW;
    const client = new AnchorPayoutClient({
      homeDomain: "anchor.example.com",
      fetchFn: mock.fetchFn,
      now: () => now,
    });
    const receiveAsset = requireReceiveAsset(await client.getInfo(), "USDC");
    const quote = await client.getQuote({
      assetCode: "USDC",
      sellAsset: "stellar:USDC:GISSUER",
      buyAsset: "iso4217:NGN",
      sellAmount: "10",
      countryCode: "NG",
    });
    now = NOW + 61_000; // user confirmed, then the quote lapsed
    await expect(
      client.createTransaction({
        assetCode: "USDC",
        quote,
        confirmation: confirmation(),
        receiveAsset,
        ...KYC,
      })
    ).rejects.toBeInstanceOf(QuoteExpiredError);
    expect(
      mock.calls.some((c) => c.init?.method === "POST" && c.url.includes("/sep31/"))
    ).toBe(false);
  });

  it("missing anchor-required KYC blocks creation before any POST", async () => {
    const mock = mockAnchor();
    const { client, receiveAsset, quote } = await quotedClient(mock);
    await expect(
      client.createTransaction({
        assetCode: "USDC",
        quote,
        confirmation: confirmation(),
        receiveAsset,
        customerFields: { first_name: KYC_SECRET },
        transactionFields: KYC.transactionFields,
      })
    ).rejects.toThrow(/missing: last_name/);
  });

  it("error path: anchor error is terminal, honest, with support link", async () => {
    const mock = mockAnchor({
      statuses: [
        {
          status: "error",
          message: "Recipient account rejected by receiving bank",
          more_info_url: "https://anchor.example.com/support/tx-1",
        },
      ],
    });
    const { client } = await quotedClient(mock);
    const final = await client.pollTransaction("tx-1", {
      random: () => 0,
      sleep: async () => {},
    });
    expect(final.phase).toBe("error");
    expect(final.phase).not.toBe("completed");
    expect(final.message).toMatch(/rejected/);
    expect(final.moreInfoUrl).toBe("https://anchor.example.com/support/tx-1");
    const discovery = await client.discover();
    expect(discovery.supportLink).toBe("mailto:support@anchor.example.com");
  });

  it("refund path: recipient rejected after Stellar payment → refunded", async () => {
    const mock = mockAnchor({
      statuses: [
        { status: "pending_stellar", stellar_transaction_id: "hash-1" },
        { status: "pending_receiver" },
        {
          status: "refunded",
          message: "Recipient rejected; funds returned to sender",
          refunds: {
            payments: [{ id: "refund-1", amount: "9.5", fee: "0.5" }],
          },
        },
      ],
    });
    const { client } = await quotedClient(mock);
    const final = await client.pollTransaction("tx-1", {
      random: () => 0,
      sleep: async () => {},
    });
    expect(final.phase).toBe("refunded");
    expect(final.refunds).toEqual([
      { id: "refund-1", amount: "9.5", fee: "0.5" },
    ]);
    expect(sep31Timeline(final.phase).at(-1)).toEqual({
      phase: "refunded",
      state: "failed",
    });
  });

  it("unsupported anchor fails closed before quoting", async () => {
    const mock = mockAnchor({
      toml: 'TRANSFER_SERVER_SEP0024="https://anchor.example.com/sep24"',
    });
    const client = new AnchorPayoutClient({
      homeDomain: "anchor.example.com",
      fetchFn: mock.fetchFn,
      now: () => NOW,
    });
    await expect(
      client.getQuote({
        sellAsset: "stellar:USDC:GISSUER",
        buyAsset: "iso4217:NGN",
        sellAmount: "10",
      })
    ).rejects.toBeInstanceOf(AnchorUnsupportedError);
    expect(mock.calls).toHaveLength(1); // discovery only
  });

  it("anchor HTTP errors never echo KYC from the response body", async () => {
    const mock = mockAnchor({ createStatus: 400 });
    const { client, receiveAsset, quote } = await quotedClient(mock);
    let err: Error | null = null;
    try {
      await client.createTransaction({
        assetCode: "USDC",
        quote,
        confirmation: confirmation(),
        receiveAsset,
        ...KYC,
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    err = err!;
    expect(err.message).toMatch(/HTTP 400/);
    expect(err.message).not.toContain(KYC_SECRET);
    expect(err.message).not.toContain(BANK_SECRET);
  });
});
