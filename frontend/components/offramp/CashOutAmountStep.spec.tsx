// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { useState } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import CashOutAmountStep from "./CashOutAmountStep";
import type { AnchorLimits } from "@/lib/offramp/amount";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

afterEach(() => {
  for (const root of roots) {
    act(() => root.unmount());
  }
  for (const container of containers) container.remove();
  roots.length = 0;
  containers.length = 0;
});

function Harness({
  available,
  anchorLimits,
}: {
  available: bigint | null;
  anchorLimits?: AnchorLimits | null;
}) {
  const [amount, setAmount] = useState("");
  return (
    <CashOutAmountStep
      available={available}
      decimals={2}
      code="USDC"
      anchorLimits={anchorLimits}
      amount={amount}
      onAmountChange={setAmount}
      inputLabel="Withdrawal amount"
    />
  );
}

function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(ui));
  return container;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("CashOutAmountStep", () => {
  it("preset click fills the field, editing clears selection, and validation copy follows", () => {
    const container = mount(
      <Harness
        available={10_000n}
        anchorLimits={{ minAmount: 1_000n, maxAmount: 9_900n }}
      />
    );
    const input = container.querySelector("input") as HTMLInputElement;
    const preset25 = container.querySelector(
      'button[aria-label^="25%"]'
    ) as HTMLButtonElement;
    expect(preset25).toBeTruthy();

    act(() => preset25.click());
    expect(input.value).toBe("25");
    expect(preset25.getAttribute("aria-pressed")).toBe("true");

    // Manual edit clears the preset selection and shows below-min copy.
    setInputValue(input, "5");
    expect(preset25.getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).toContain(
      "Amount is below the anchor minimum of 10 USDC."
    );

    // Above max copy.
    setInputValue(input, "99.5");
    expect(container.textContent).toContain(
      "Amount is above the anchor maximum of 99 USDC."
    );

    // Above accrued copy (includes the over-estimated accrual race).
    setInputValue(input, "120");
    expect(container.textContent).toContain(
      "Amount exceeds the accrued balance of 100 USDC."
    );

    // Dust remainder warning for a sub-min remainder.
    setInputValue(input, "95");
    expect(container.textContent).toContain(
      "This leaves 5 USDC, below the anchor minimum of 10 USDC."
    );
    expect(container.textContent).toContain(
      "That remainder cannot be cashed out alone."
    );
  });

  it("disables all presets and shows the shortfall when accrued is below anchor min", () => {
    const container = mount(
      <Harness
        available={500n}
        anchorLimits={{ minAmount: 1_000n, maxAmount: null }}
      />
    );
    const buttons = Array.from(
      container.querySelectorAll('button')
    ) as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((b) => b.disabled)).toBe(true);
    expect(container.textContent).toContain(
      "Accrued balance of 5 USDC is below the anchor minimum of 10 USDC. Short by 5 USDC."
    );
  });

  it("collapses presets when anchor max is below 25% of accrued", () => {
    const container = mount(
      <Harness
        available={10_000n}
        anchorLimits={{ minAmount: null, maxAmount: 2_000n }}
      />
    );
    const percentButtons = Array.from(
      container.querySelectorAll('button[aria-label*="%"]')
    ) as HTMLButtonElement[];
    expect(percentButtons.length).toBe(1);
    expect(percentButtons[0].getAttribute("aria-label")).toContain("20 USDC");
  });
});
