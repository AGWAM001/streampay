import { describe, expect, it, vi } from "vitest";
import {
  assessClaimStaleness,
  buildClaimLinks,
  buildInvoiceLinks,
  formatRawAmount,
  MAX_QR_PAYLOAD_CHARS,
  parseSep7Link,
  qrPayloadTooDense,
  resolveInvoiceForSigning,
  Sep7Error,
  shareSep7Link,
  type ClaimStreamState,
  type InvoiceIntentInput,
} from "./sep7";

const CONTRACT = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
const RECIPIENT = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";
const SENDER = "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP";
const ORIGIN = "https://app.example";
const NOW = 1_700_000_000_000;

const claimState: ClaimStreamState = {
  contractId: CONTRACT,
  streamId: 42n,
  claimableRaw: 12_500_000n, // 1.25 XLM
  asset: { code: "XLM", decimals: 7 },
  recipient: RECIPIENT,
  sender: SENDER,
  status: "active",
  network: "testnet",
};

const invoiceInput: InvoiceIntentInput = {
  recipient: RECIPIENT,
  sender: SENDER,
  asset: { code: "USDC", issuer: SENDER, decimals: 7 },
  amountRaw: 1_000_000_000n,
  durationSeconds: 30 * 24 * 60 * 60,
  network: "testnet",
};

function expectSep7Error(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(Sep7Error);
    expect((err as Sep7Error).code).toBe(code);
    return;
  }
  throw new Error(`expected Sep7Error(${code})`);
}

describe("claim links", () => {
  it("round-trips web and web+stellar:tx forms from live state", () => {
    const links = buildClaimLinks(claimState, {
      origin: ORIGIN,
      msg: "Claim your stream",
      now: NOW,
    });
    expect(links.webUrl.startsWith(`${ORIGIN}/claim?`)).toBe(true);
    expect(links.stellarUri.startsWith("web+stellar:tx?")).toBe(true);
    expect(links.isTestnet).toBe(true);
    expect(links.snapshot?.claimableRaw).toBe(12_500_000n);

    for (const uri of [links.webUrl, links.stellarUri]) {
      const parsed = parseSep7Link(uri, { expectedNetwork: "testnet" });
      expect(parsed.kind).toBe("claim");
      expect(parsed.contractId).toBe(CONTRACT);
      expect(parsed.streamId).toBe("42");
      expect(parsed.claimableRaw).toBe(12_500_000n);
      expect(parsed.recipient).toBe(RECIPIENT);
      expect(parsed.network).toBe("testnet");
      expect(parsed.generatedAt).toBe(NOW);
    }
    const stellar = parseSep7Link(links.stellarUri);
    expect(stellar.msg).toBe("Claim your stream");
    expect(stellar.callback).toBe(links.webUrl);
  });

  it("never embeds secrets, session tokens, or XDR", () => {
    const links = buildClaimLinks(claimState, { origin: ORIGIN, now: NOW });
    const invoice = buildInvoiceLinks(invoiceInput, { origin: ORIGIN, now: NOW });
    for (const uri of [links.webUrl, links.stellarUri, invoice.webUrl, invoice.stellarUri]) {
      const params = new URLSearchParams(uri.split("?")[1]);
      for (const forbidden of ["xdr", "signature", "secret", "seed", "token", "session"]) {
        expect(params.has(forbidden), `${forbidden} in ${uri}`).toBe(false);
      }
      // No secret-key-shaped (S…) values anywhere in the URI.
      expect(uri).not.toMatch(/[?&][^=]*=S[A-Z2-7]{55}/);
    }
  });

  it("rejects tampered links with clear errors", () => {
    const links = buildClaimLinks(claimState, { origin: ORIGIN, now: NOW });
    // Corrupted recipient checksum.
    expectSep7Error(
      () => parseSep7Link(links.stellarUri.replace(RECIPIENT, RECIPIENT.slice(0, -1) + "A")),
      "bad-address"
    );
    // Corrupted contract checksum.
    expectSep7Error(
      () => parseSep7Link(links.stellarUri.replace(CONTRACT, CONTRACT.slice(0, -1) + "A")),
      "bad-contract"
    );
    // Smuggled signed XDR / secret.
    expectSep7Error(() => parseSep7Link(`${links.stellarUri}&xdr=AAAA`), "forbidden-param");
    expectSep7Error(() => parseSep7Link(`${links.webUrl}&session_token=abc`), "forbidden-param");
    // Negative / fractional claimable.
    expectSep7Error(
      () => parseSep7Link(links.stellarUri.replace("claimable=12500000", "claimable=-5")),
      "bad-amount"
    );
    expectSep7Error(
      () => parseSep7Link(links.stellarUri.replace("claimable=12500000", "claimable=1.5")),
      "bad-amount"
    );
    // Non-https callback.
    expectSep7Error(
      () =>
        parseSep7Link(
          links.stellarUri.replace(
            encodeURIComponent(links.webUrl),
            encodeURIComponent("http://evil.example/cb")
          )
        ),
      "bad-callback"
    );
    expectSep7Error(() => parseSep7Link("web+stellar:pay?destination=x"), "bad-scheme");
  });

  it("rejects network mismatch and passphrase tampering", () => {
    const links = buildClaimLinks(claimState, { origin: ORIGIN, now: NOW });
    expectSep7Error(
      () => parseSep7Link(links.stellarUri, { expectedNetwork: "public" }),
      "network-mismatch"
    );
    // network=testnet but passphrase swapped to public.
    const encode = (v: string) => new URLSearchParams({ v }).toString().slice(2);
    const tampered = links.stellarUri.replace(
      encode("Test SDF Network ; September 2015"),
      encode("Public Global Stellar Network ; September 2015")
    );
    expectSep7Error(() => parseSep7Link(tampered), "network-mismatch");
  });

  it("validates generation inputs (asset, amount, addresses)", () => {
    expectSep7Error(
      () => buildClaimLinks({ ...claimState, recipient: "GINVALID" }, { origin: ORIGIN }),
      "bad-address"
    );
    expectSep7Error(
      () =>
        buildClaimLinks(
          { ...claimState, asset: { code: "USDC", decimals: 7 } },
          { origin: ORIGIN }
        ),
      "bad-asset"
    );
    expectSep7Error(
      () => buildInvoiceLinks({ ...invoiceInput, amountRaw: 0n }, { origin: ORIGIN }),
      "bad-amount"
    );
    expectSep7Error(
      () => buildInvoiceLinks({ ...invoiceInput, durationSeconds: -1 }, { origin: ORIGIN }),
      "bad-duration"
    );
    expectSep7Error(
      () =>
        buildClaimLinks(claimState, { origin: ORIGIN, msg: "x".repeat(301) }),
      "bad-msg"
    );
  });
});

describe("invoice links + confirmation gate", () => {
  it("round-trips prefill fields", () => {
    const links = buildInvoiceLinks(invoiceInput, { origin: ORIGIN, now: NOW });
    const parsed = parseSep7Link(links.stellarUri, { expectedNetwork: "testnet" });
    expect(parsed.kind).toBe("invoice");
    expect(parsed.recipient).toBe(RECIPIENT);
    expect(parsed.amountRaw).toBe(1_000_000_000n);
    expect(parsed.durationSeconds).toBe(30 * 24 * 60 * 60);
    expect(parsed.asset).toEqual({ code: "USDC", issuer: SENDER, decimals: 7 });
  });

  it("requires re-read + explicit confirmation; never auto-signs", async () => {
    const parsed = parseSep7Link(
      buildInvoiceLinks(invoiceInput, { origin: ORIGIN }).stellarUri
    );
    const reread = vi.fn(async () => ({
      recipient: RECIPIENT,
      asset: invoiceInput.asset,
      amountRaw: invoiceInput.amountRaw,
      durationSeconds: invoiceInput.durationSeconds,
      network: "testnet" as const,
    }));

    // Declined confirmation -> throws, nothing signable returned.
    await expect(
      resolveInvoiceForSigning(parsed, { reread, confirm: async () => false })
    ).rejects.toMatchObject({ code: "confirmation-declined" });
    expect(reread).toHaveBeenCalled();

    // Confirmed after re-read -> signable summary.
    const confirmed = await resolveInvoiceForSigning(parsed, {
      reread,
      confirm: async (summary) => summary.amountRaw === 1_000_000_000n,
    });
    expect(confirmed.confirmed).toBe(true);
    expect(confirmed.recipient).toBe(RECIPIENT);
  });

  it("rejects when re-read state no longer matches the link", async () => {
    const parsed = parseSep7Link(
      buildInvoiceLinks(invoiceInput, { origin: ORIGIN }).stellarUri
    );
    await expect(
      resolveInvoiceForSigning(parsed, {
        reread: async () => ({
          recipient: SENDER, // swapped recipient
          asset: invoiceInput.asset,
          amountRaw: invoiceInput.amountRaw,
          durationSeconds: invoiceInput.durationSeconds,
          network: "testnet" as const,
        }),
        confirm: async () => true,
      })
    ).rejects.toMatchObject({ code: "revalidation-failed" });
  });
});

describe("staleness", () => {
  const snapshot = buildClaimLinks(claimState, { origin: ORIGIN, now: NOW }).snapshot!;

  it("fresh within the 5% materiality threshold", () => {
    const live = { ...claimState, claimableRaw: 12_500_000n + 500_000n }; // +4%
    expect(assessClaimStaleness(snapshot, live).state).toBe("fresh");
  });

  it("stale when claimable moved materially", () => {
    const live = { ...claimState, claimableRaw: 20_000_000n };
    const result = assessClaimStaleness(snapshot, live);
    expect(result.state).toBe("stale");
    expect(result.reason).toBe("claimable-changed-materially");
    expect(result.deltaRaw).toBe(7_500_000n);
  });

  it("invalid when fully claimed or cancelled after generation", () => {
    expect(
      assessClaimStaleness(snapshot, { ...claimState, claimableRaw: 0n })
    ).toMatchObject({ state: "invalid", reason: "fully-claimed" });
    expect(
      assessClaimStaleness(snapshot, { ...claimState, status: "cancelled" })
    ).toMatchObject({ state: "invalid", reason: "stream-cancelled" });
    expect(
      assessClaimStaleness(snapshot, { ...claimState, streamId: 43n })
    ).toMatchObject({ state: "invalid", reason: "different-stream" });
  });
});

describe("amounts, QR density, share", () => {
  it("formats non-7-decimal assets exactly", () => {
    expect(formatRawAmount(1_234_567n, 7)).toBe("0.1234567");
    expect(formatRawAmount(1_500_000n, 6)).toBe("1.5"); // 6-decimal token
    expect(formatRawAmount(42n, 0)).toBe("42");
    expect(formatRawAmount(10n ** 18n, 18)).toBe("1");
    const links = buildClaimLinks(
      { ...claimState, asset: { code: "TOK", contractId: CONTRACT, decimals: 6 } },
      { origin: ORIGIN }
    );
    expect(parseSep7Link(links.stellarUri).asset.decimals).toBe(6);
  });

  it("flags over-dense QR payloads for copy fallback", () => {
    expect(qrPayloadTooDense("x".repeat(MAX_QR_PAYLOAD_CHARS))).toBe(false);
    expect(qrPayloadTooDense("x".repeat(MAX_QR_PAYLOAD_CHARS + 1))).toBe(true);
  });

  it("uses navigator.share, falling back to copy", async () => {
    const share = vi.fn(async () => {});
    await expect(
      shareSep7Link({ url: "https://app.example/claim?x=1" }, { navigator: { share } })
    ).resolves.toBe("share");
    expect(share).toHaveBeenCalledOnce();

    const writeText = vi.fn(async () => {});
    await expect(
      shareSep7Link(
        { url: "https://app.example/claim?x=1" },
        {
          navigator: {
            share: async () => {
              throw new Error("cancelled");
            },
          },
          copy: { clipboard: { writeText } },
        }
      )
    ).resolves.toBe("clipboard");
    expect(writeText).toHaveBeenCalledWith("https://app.example/claim?x=1");
  });
});
