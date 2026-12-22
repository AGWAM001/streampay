// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Sep7SharePanel, { Sep7InvoiceConfirmPanel } from "./Sep7SharePanel";
import {
  buildClaimLinks,
  buildInvoiceLinks,
  parseSep7Link,
  type ClaimStreamState,
} from "@/lib/sep7/sep7";

const CONTRACT = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
const RECIPIENT = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";
const SENDER = "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP";

const claimState: ClaimStreamState = {
  contractId: CONTRACT,
  streamId: 42n,
  claimableRaw: 12_500_000n,
  asset: { code: "XLM", decimals: 7 },
  recipient: RECIPIENT,
  status: "active",
  network: "testnet",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === text
  );
  if (!button) throw new Error(`no button "${text}"`);
  return button as HTMLButtonElement;
}

describe("Sep7SharePanel", () => {
  it("renders QR, both links, and testnet labelling", async () => {
    const links = buildClaimLinks(claimState, { origin: "https://app.example" });
    await render(<Sep7SharePanel links={links} liveState={claimState} />);
    expect(container.innerHTML).toContain("<svg");
    expect(container.textContent).toContain("Testnet link");
    expect(container.textContent).toContain(links.webUrl);
    expect(container.textContent).toContain("web+stellar:tx?");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("copies via clipboard and shares via navigator.share with copy fallback", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const share = vi.fn(async () => {});
    Object.defineProperty(navigator, "share", { value: share, configurable: true });

    const links = buildClaimLinks(claimState, { origin: "https://app.example" });
    await render(<Sep7SharePanel links={links} />);

    const copyButtons = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent === "Copy"
    );
    await act(async () => copyButtons[0].click());
    expect(writeText).toHaveBeenCalledWith(links.webUrl);
    expect(container.textContent).toContain("Copied!");

    await act(async () => buttonByText("Share").click());
    expect(share).toHaveBeenCalledWith(
      expect.objectContaining({ url: links.webUrl })
    );
  });

  it("warns and offers regenerate when claimable changed materially", async () => {
    const links = buildClaimLinks(claimState, { origin: "https://app.example" });
    const onRegenerate = vi.fn();
    await render(
      <Sep7SharePanel
        links={links}
        liveState={{ ...claimState, claimableRaw: 25_000_000n }}
        onRegenerate={onRegenerate}
      />
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "claimable amount has changed"
    );
    await act(async () => buttonByText("Regenerate link").click());
    expect(onRegenerate).toHaveBeenCalledOnce();
  });

  it("shows invalid state when the stream was fully claimed/cancelled", async () => {
    const links = buildClaimLinks(claimState, { origin: "https://app.example" });
    await render(
      <Sep7SharePanel
        links={links}
        liveState={{ ...claimState, status: "cancelled", claimableRaw: 0n }}
      />
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "can no longer be claimed"
    );
  });

  it("falls back to copy message when the URI is too dense for QR", async () => {
    const links = buildClaimLinks(claimState, {
      origin: "https://app.example",
      msg: "x".repeat(300),
      callback: `https://app.example/cb/${"a".repeat(900)}`,
    });
    await render(<Sep7SharePanel links={links} />);
    expect(container.innerHTML).not.toContain("<svg");
    expect(container.textContent).toContain("too long for a reliable QR code");
  });
});

describe("Sep7InvoiceConfirmPanel", () => {
  const invoiceLinks = buildInvoiceLinks(
    {
      recipient: RECIPIENT,
      sender: SENDER,
      asset: { code: "USDC", issuer: SENDER, decimals: 7 },
      amountRaw: 1_000_000_000n,
      durationSeconds: 2_592_000,
      network: "testnet",
    },
    { origin: "https://app.example" }
  );
  const intent = parseSep7Link(invoiceLinks.stellarUri);
  const liveCheck = {
    recipient: RECIPIENT,
    asset: { code: "USDC", issuer: SENDER, decimals: 7 },
    amountRaw: 1_000_000_000n,
    durationSeconds: 2_592_000,
    network: "testnet" as const,
  };

  it("prefills but never confirms until re-read + checkbox + click", async () => {
    const onReread = vi.fn(async () => liveCheck);
    const onConfirmed = vi.fn();
    await render(
      <Sep7InvoiceConfirmPanel
        intent={intent}
        onReread={onReread}
        onConfirmed={onConfirmed}
      />
    );
    expect(container.textContent).toContain(RECIPIENT);
    expect(container.textContent).toContain("100 USDC");
    expect(container.textContent).toContain("Testnet link");
    // Nothing happens on open: no re-read, no confirmation (no auto-sign).
    expect(onReread).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(buttonByText("Confirm and continue").disabled).toBe(true);

    const checkbox = container.querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement;
    await act(async () => checkbox.click());
    expect(buttonByText("Confirm and continue").disabled).toBe(false);
    await act(async () => buttonByText("Confirm and continue").click());
    expect(onReread).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledWith(
      expect.objectContaining({ confirmed: true, recipient: RECIPIENT })
    );
  });

  it("surfaces re-validation mismatch and does not confirm", async () => {
    const onConfirmed = vi.fn();
    await render(
      <Sep7InvoiceConfirmPanel
        intent={intent}
        onReread={async () => ({ ...liveCheck, amountRaw: 5n })}
        onConfirmed={onConfirmed}
      />
    );
    const checkbox = container.querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement;
    await act(async () => checkbox.click());
    await act(async () => buttonByText("Confirm and continue").click());
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "no longer matches"
    );
  });
});
