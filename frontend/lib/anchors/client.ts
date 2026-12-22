/**
 * SEP-31 anchor payout client (issue #1013), composed from SEP-1
 * discovery, SEP-38 firm quotes, SEP-31 /info + transaction creation,
 * and status polling.
 *
 * Safety contract:
 * - Creation requires an explicit confirmation object naming the
 *   recipient, amount, rate, fees, and anchor the user saw; a mismatch
 *   with the quote being submitted blocks creation.
 * - The quote is re-checked for expiry at submission time.
 * - No auto-signing and no custody: creation returns payment
 *   instructions (destination + memo) for the user's own wallet to
 *   sign. This client never holds keys or funds.
 * - KYC values go only to the anchor, only in anchor-declared fields;
 *   logger/indexer payloads are redacted/whitelisted (see kyc.ts).
 * - Errors never echo the request body (which may contain KYC).
 */

import {
  AnchorDiscoveryError,
  AnchorHttpError,
  AnchorUnsupportedError,
  assertAnchorSupports,
  discoverAnchor,
  type AnchorDiscovery,
  type AnchorFetch,
} from "./discovery";
import {
  buildIndexerPayload,
  buildLogPayload,
  missingRequiredFields,
  parseSep31Info,
  pickAnchorFields,
  requireReceiveAsset,
  type IndexerPayoutPayload,
  type Sep31Info,
  type Sep31ReceiveAsset,
} from "./kyc";
import {
  assertQuoteUsable,
  fetchSep38FirmQuote,
  type Sep38FirmQuote,
  type Sep38QuoteRequest,
} from "./quote";
import {
  parseSep31Transaction,
  pollSep31Status,
  type PollOptions,
  type Sep31Transaction,
} from "./status";

export interface PayoutConfirmation {
  /** Must be literally true — set only by an explicit user action. */
  confirmed: true;
  recipientLabel: string;
  /** Sell amount shown to the user, decimal string. */
  amount: string;
  /** Quote price shown to the user. */
  rate: string;
  /** Fee total shown to the user, when the quote carried one. */
  feeTotal?: string;
  anchorDomain: string;
  confirmedAtMs: number;
}

export interface CreatedPayout {
  id: string;
  /** Stellar account the user pays from their own wallet. */
  stellarAccountId: string;
  stellarMemoType?: string;
  stellarMemo?: string;
  amount: string;
  assetCode: string;
  quoteId: string;
  /** Always true: the user's wallet signs; nothing is auto-signed. */
  requiresUserSigning: true;
  custodial: false;
}

export interface AnchorPayoutClientOptions {
  homeDomain: string;
  fetchFn?: AnchorFetch;
  /** SEP-10 JWT from the user's anchor session. Memory-only, never stored. */
  authToken?: string | (() => string | undefined | Promise<string | undefined>);
  now?: () => number;
  timeoutMs?: number;
  /** Receives redacted payloads only. */
  logger?: (payload: Record<string, unknown>) => void;
  /** Receives whitelisted, KYC-free payloads only. */
  indexerSink?: (payload: IndexerPayoutPayload) => void;
}

export class AnchorPayoutClient {
  private readonly homeDomain: string;
  private readonly fetchFn: AnchorFetch;
  private readonly authToken?: AnchorPayoutClientOptions["authToken"];
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly logger?: AnchorPayoutClientOptions["logger"];
  private readonly indexerSink?: AnchorPayoutClientOptions["indexerSink"];
  private discoveryCache?: Promise<AnchorDiscovery>;

  constructor(options: AnchorPayoutClientOptions) {
    this.homeDomain = options.homeDomain;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.authToken = options.authToken;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.logger = options.logger;
    this.indexerSink = options.indexerSink;
  }

  private log(
    event: string,
    meta: Record<string, unknown>,
    kycFieldNames: string[] = []
  ): void {
    this.logger?.(buildLogPayload(event, meta, kycFieldNames));
  }

  private async token(): Promise<string | undefined> {
    const token =
      typeof this.authToken === "function"
        ? await this.authToken()
        : this.authToken;
    return token?.trim() ? token.trim() : undefined;
  }

  private async request(
    url: string,
    init: { method?: string; body?: string } = {}
  ): Promise<Response> {
    const token = await this.token();
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: init.method ?? "GET",
        headers: {
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Deliberately no request details: the body may contain KYC.
      throw new AnchorDiscoveryError(
        `Network error contacting anchor ${this.homeDomain}: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!res.ok) {
      throw new AnchorHttpError(
        res.status,
        res.status === 401 || res.status === 403
          ? `Anchor returned HTTP ${res.status}: a valid SEP-10 token from ` +
              `your anchor session is required. Nothing was submitted.`
          : `Anchor returned HTTP ${res.status}. Nothing was submitted ` +
              `successfully; check the payout status before retrying.`
      );
    }
    return res;
  }

  async discover(): Promise<AnchorDiscovery> {
    if (!this.discoveryCache) {
      this.discoveryCache = discoverAnchor(
        this.homeDomain,
        this.fetchFn,
        this.timeoutMs
      );
      this.discoveryCache.catch(() => {
        this.discoveryCache = undefined;
      });
    }
    return this.discoveryCache;
  }

  /** SEP-31 `GET /info`: supported assets + anchor-required fields. */
  async getInfo(): Promise<Sep31Info> {
    const discovery = await this.discover();
    assertAnchorSupports(discovery);
    const res = await this.request(
      `${discovery.transferServerSep31}/info`
    );
    return parseSep31Info(await res.json().catch(() => null));
  }

  /** SEP-38 firm quote in `sep31` context; fails closed when unsupported. */
  async getQuote(
    request: Sep38QuoteRequest & { assetCode?: string }
  ): Promise<Sep38FirmQuote> {
    const discovery = await this.discover();
    assertAnchorSupports(discovery, {
      assetCode: request.assetCode,
      countryCode: request.countryCode,
      requireQuote: true,
    });
    const quote = await fetchSep38FirmQuote({
      quoteServer: discovery.quoteServer!,
      request,
      authToken: await this.token(),
      fetchFn: this.fetchFn,
      nowMs: this.now(),
      timeoutMs: this.timeoutMs,
    });
    this.log("anchor_payout.quote", {
      anchorDomain: discovery.homeDomain,
      quoteId: quote.id,
      sellAmount: quote.sellAmount,
      buyAmount: quote.buyAmount,
      expiresAt: quote.expiresAt,
    });
    return quote;
  }

  /**
   * SEP-31 `POST /transactions`. Only callable with an explicit
   * confirmation matching the quote, and only while the quote is live.
   */
  async createTransaction(args: {
    assetCode: string;
    quote: Sep38FirmQuote;
    confirmation: PayoutConfirmation;
    /** Anchor /info entry declaring which fields may be sent. */
    receiveAsset: Sep31ReceiveAsset;
    customerFields?: Record<string, string>;
    transactionFields?: Record<string, string>;
    senderId?: string;
    receiverId?: string;
    refundMemo?: string;
  }): Promise<CreatedPayout> {
    const discovery = await this.discover();
    assertAnchorSupports(discovery, {
      assetCode: args.assetCode,
      requireQuote: true,
    });
    if (args.receiveAsset.code !== args.assetCode) {
      throw new AnchorUnsupportedError(
        `Anchor /info entry ${args.receiveAsset.code} does not match ` +
          `requested asset ${args.assetCode}; refusing to create the payout.`
      );
    }

    const { confirmation, quote } = args;
    if (!confirmation || confirmation.confirmed !== true) {
      throw new Error(
        "Explicit user confirmation is required before creating a SEP-31 payout."
      );
    }
    const mismatches: string[] = [];
    if (!confirmation.recipientLabel?.trim()) mismatches.push("recipient");
    if (confirmation.amount !== quote.sellAmount) mismatches.push("amount");
    if (confirmation.rate !== quote.price) mismatches.push("rate");
    if ((confirmation.feeTotal ?? undefined) !== (quote.feeTotal ?? undefined))
      mismatches.push("fees");
    if (confirmation.anchorDomain !== discovery.homeDomain)
      mismatches.push("anchor");
    if (mismatches.length) {
      throw new Error(
        `Confirmation does not match the quote being submitted ` +
          `(${mismatches.join(", ")}); review and confirm again.`
      );
    }
    // Edge: quote expired between confirmation and submission.
    assertQuoteUsable(quote, this.now());

    const customer = pickAnchorFields(
      args.customerFields,
      args.receiveAsset.customerFields
    );
    const transaction = pickAnchorFields(
      args.transactionFields,
      args.receiveAsset.transactionFields
    );
    const missing = [
      ...missingRequiredFields(customer, args.receiveAsset.customerFields),
      ...missingRequiredFields(
        transaction,
        args.receiveAsset.transactionFields
      ),
    ];
    if (missing.length) {
      throw new Error(
        `Anchor-required fields are missing: ${missing.join(", ")}. ` +
          `Nothing was submitted.`
      );
    }

    const body = {
      amount: quote.sellAmount,
      asset_code: args.assetCode,
      quote_id: quote.id,
      ...(args.senderId ? { sender_id: args.senderId } : {}),
      ...(args.receiverId ? { receiver_id: args.receiverId } : {}),
      ...(args.refundMemo ? { refund_memo: args.refundMemo } : {}),
      fields: { transaction, customer },
    };
    const kycNames = [
      ...Object.keys(args.receiveAsset.customerFields),
      ...Object.keys(args.receiveAsset.transactionFields),
    ];
    this.log(
      "anchor_payout.create",
      { anchorDomain: discovery.homeDomain, request: body },
      kycNames
    );
    const res = await this.request(
      `${discovery.transferServerSep31}/transactions`,
      { method: "POST", body: JSON.stringify(body) }
    );
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (
      !data ||
      typeof data.id !== "string" ||
      !data.id ||
      typeof data.stellar_account_id !== "string" ||
      !data.stellar_account_id
    ) {
      throw new AnchorDiscoveryError(
        "Anchor create response is malformed (missing id or " +
          "stellar_account_id); do not pay anything until the anchor " +
          "confirms the transaction."
      );
    }
    const created: CreatedPayout = {
      id: data.id,
      stellarAccountId: data.stellar_account_id,
      stellarMemoType:
        typeof data.stellar_memo_type === "string"
          ? data.stellar_memo_type
          : undefined,
      stellarMemo:
        typeof data.stellar_memo === "string" ? data.stellar_memo : undefined,
      amount: quote.sellAmount,
      assetCode: args.assetCode,
      quoteId: quote.id,
      requiresUserSigning: true,
      custodial: false,
    };
    this.log("anchor_payout.created", {
      anchorDomain: discovery.homeDomain,
      anchorTransactionId: created.id,
      assetCode: created.assetCode,
      amount: created.amount,
    });
    return created;
  }

  /** SEP-31 `GET /transactions/:id`. */
  async getTransaction(
    id: string,
    assetCode?: string
  ): Promise<Sep31Transaction> {
    if (!id.trim()) throw new AnchorDiscoveryError("Anchor transaction id is required.");
    const discovery = await this.discover();
    assertAnchorSupports(discovery);
    const res = await this.request(
      `${discovery.transferServerSep31}/transactions/${encodeURIComponent(id.trim())}`
    );
    const tx = parseSep31Transaction(
      await res.json().catch(() => null),
      id.trim(),
      this.now()
    );
    this.indexerSink?.(
      buildIndexerPayload({
        anchorDomain: discovery.homeDomain,
        assetCode,
        transaction: tx,
      })
    );
    this.log("anchor_payout.status", {
      anchorDomain: discovery.homeDomain,
      anchorTransactionId: tx.id,
      phase: tx.phase,
      rawStatus: tx.rawStatus,
    });
    return tx;
  }

  /** Polls with exponential backoff until terminal (see status.ts). */
  async pollTransaction(
    id: string,
    options: PollOptions & { assetCode?: string } = {}
  ): Promise<Sep31Transaction> {
    const { assetCode, ...pollOptions } = options;
    return pollSep31Status(
      () => this.getTransaction(id, assetCode),
      pollOptions
    );
  }
}

export { requireReceiveAsset };
