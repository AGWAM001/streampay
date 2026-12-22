// @vitest-environment jsdom

/**
 * AnchorPayoutPanel tests (issue #1013): confirmation gating, quote
 * expiry blocking, honest unavailable/testnet labelling, and the
 * refund path — all against a mock service, never a live anchor.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AnchorPayoutPanel, {
  type AnchorPayoutService,
} from "./AnchorPayoutPanel";
import type {
  AnchorDiscovery,
  Sep31Transaction,
  Sep38FirmQuote,
} from "@/lib/anchors";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const discovery: AnchorDiscovery = {
  homeDomain: "anchor.example.com",
  transferServerSep31: "https://anchor.example.com/sep31",
  quoteServer: "https://anchor.example.com/sep38",
  isTestnet: true,
  supportLink: "mailto:support@anchor.example.com",
  currencies: [{ code: "USDC", status: "live", countries: ["NG"] }],
  countries: ["NG"],
  supportsSep31WithQuotes: true,
};

function quote(expiresInMs = 60_000): Sep38FirmQuote {
  const expiresAtMs = Date.now() + expiresInMs;
  return {
    source: "live_anchor",
    id: "quote-1",
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    price: "1500",
    totalPrice: "1500.5",
    sellAsset: "stellar:USDC:GISSUER",
    sellAmount: "10",
    buyAsset: "iso4217:NGN",
    buyAmount: "15000",
    feeTotal: "0.5",
    feeAsset: "stellar:USDC:GISSUER",
    feeDetails: [],
    fetchedAtMs: Date.now(),
  };
}

function tx(overrides: Partial<Sep31Transaction>): Sep31Transaction {
  return {
    source: "live_anchor",
    id: "tx-1",
    rawStatus: "pending_sender",
    phase: "pending_sender",
    terminal: false,
    refunds: [],
    fetchedAtMs: Date.now(),
    ...overrides,
  };
}

function mockService(
  overrides: Partial<AnchorPayoutService> = {}
): AnchorPayoutService {
  return {
    discover: vi.fn(async () => discovery),
    getReceiveAsset: vi.fn(async () => ({
      code: "USDC",
      quotesSupported: true,
      quotesRequired: true,
      transactionFields: {
        receiver_account_number: { description: "Bank account", optional: false },
      },
      customerFields: {
        first_name: { description: "First name", optional: false },
      },
    })),
    getQuote: vi.fn(async () => quote()),
    create: vi.fn(async () => ({
      id: "tx-1",
      stellarAccountId: "GANCHORACCOUNT",
      stellarMemoType: "hash",
      stellarMemo: "memo-1",
      amount: "10",
      assetCode: "USDC",
      quoteId: "quote-1",
      requiresUserSigning: true as const,
      custodial: false as const,
    })),
    poll: vi.fn(async (_id, onUpdate) => {
      const pending = tx({});
      onUpdate(pending);
      const done = tx({
        rawStatus: "completed",
        phase: "completed",
        terminal: true,
      });
      onUpdate(done);
      return done;
    }),
    ...overrides,
  };
}

function render(service?: AnchorPayoutService) {
  act(() => {
    root.render(
      <AnchorPayoutPanel
        anchorDomain={service ? "anchor.example.com" : undefined}
        recipientLabel="Recipient in NG"
        assetCode="USDC"
        sellAsset="stellar:USDC:GISSUER"
        buyAsset="iso4217:NGN"
        amount="10"
        countryCode="NG"
        network="testnet"
        service={service}
      />
    );
  });
}

async function click(element: Element) {
  await act(async () => {
    (element as HTMLElement).click();
  });
  await act(async () => {});
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text)
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe("AnchorPayoutPanel", () => {
  it("labels unavailable + testnet honestly with no anchor configured", () => {
    render(undefined);
    expect(
      container.querySelector('[data-testid="anchor-unavailable"]')?.textContent
    ).toMatch(/unavailable/);
    expect(
      container.querySelector('[data-testid="anchor-testnet-label"]')?.textContent
    ).toMatch(/Testnet/);
    expect(container.textContent).not.toMatch(/complete/i);
  });

  it("quote → explicit confirmation → create → anchor-confirmed completion", async () => {
    const service = mockService();
    render(service);
    await click(buttonByText("Check anchor and get quote"));

    const text = container.textContent ?? "";
    expect(text).toContain("Recipient in NG");
    expect(text).toContain("1500");
    expect(text).toContain("0.5");
    expect(text).toContain("anchor.example.com");
    expect(
      container.querySelector('[data-testid="anchor-quote-countdown"]')
        ?.textContent
    ).toMatch(/Quote expires in \d+s/);

    const createButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="anchor-confirm-create"]'
    )!;
    expect(createButton.disabled).toBe(true);

    const inputs = container.querySelectorAll<HTMLInputElement>(
      'input:not([type="checkbox"])'
    );
    setInput(inputs[0], "Adaeze");
    setInput(inputs[1], "0123456789");
    // Still blocked until the explicit confirmation checkbox.
    expect(createButton.disabled).toBe(true);
    await click(container.querySelector('input[type="checkbox"]')!);
    expect(createButton.disabled).toBe(false);

    await click(createButton);
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customerFields: { first_name: "Adaeze" },
        transactionFields: { receiver_account_number: "0123456789" },
        confirmation: expect.objectContaining({
          confirmed: true,
          recipientLabel: "Recipient in NG",
          amount: "10",
          rate: "1500",
          feeTotal: "0.5",
          anchorDomain: "anchor.example.com",
        }),
      })
    );
    expect(container.textContent).toContain("GANCHORACCOUNT");
    expect(container.textContent).toContain("memo-1");
    expect(container.textContent).toMatch(/own wallet/);
    expect(container.textContent).toContain(
      "The anchor confirmed this payout is complete."
    );
  });

  it("expired quote blocks confirmation and creation until re-quoted", async () => {
    const service = mockService({
      getQuote: vi.fn(async () => quote(-1_000)),
    });
    render(service);
    await click(buttonByText("Check anchor and get quote"));
    expect(
      container.querySelector('[data-testid="anchor-quote-expired"]')
        ?.textContent
    ).toMatch(/expired/);
    expect(
      container.querySelector<HTMLInputElement>('input[type="checkbox"]')
        ?.disabled
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="anchor-confirm-create"]'
      )?.disabled
    ).toBe(true);
    expect(service.create).not.toHaveBeenCalled();
  });

  it("refund path shows refund state + support link, never completion", async () => {
    const refunded = tx({
      rawStatus: "refunded",
      phase: "refunded",
      terminal: true,
      message: "Recipient rejected; funds returned to sender",
      refunds: [{ id: "refund-1", amount: "9.5", fee: "0.5" }],
    });
    const service = mockService({
      poll: vi.fn(async (_id, onUpdate) => {
        onUpdate(refunded);
        return refunded;
      }),
    });
    render(service);
    await click(buttonByText("Check anchor and get quote"));
    const inputs = container.querySelectorAll<HTMLInputElement>(
      'input:not([type="checkbox"])'
    );
    setInput(inputs[0], "Adaeze");
    setInput(inputs[1], "0123456789");
    await click(container.querySelector('input[type="checkbox"]')!);
    await click(
      container.querySelector('[data-testid="anchor-confirm-create"]')!
    );

    const text = container.textContent ?? "";
    expect(text).toMatch(/refunded this payout/);
    expect(text).toContain("Recipient rejected");
    expect(text).toContain("refund-1: 9.5");
    expect(text).not.toContain("confirmed this payout is complete");
    const support = [...container.querySelectorAll("a")].find((a) =>
      a.textContent?.includes("support")
    );
    expect(support?.getAttribute("href")).toBe(
      "mailto:support@anchor.example.com"
    );
  });

  it("unsupported anchor fails closed with an error, no quote shown", async () => {
    const service = mockService({
      discover: vi.fn(async () => ({
        ...discovery,
        transferServerSep31: undefined,
        supportsSep31WithQuotes: false,
      })),
    });
    render(service);
    await click(buttonByText("Check anchor and get quote"));
    expect(
      container.querySelector('[data-testid="anchor-error"]')?.textContent
    ).toMatch(/does not publish TRANSFER_SERVER_SEP0031/);
    expect(container.querySelector('[data-testid="anchor-quote"]')).toBeNull();
    expect(service.getQuote).not.toHaveBeenCalled();
  });
});
