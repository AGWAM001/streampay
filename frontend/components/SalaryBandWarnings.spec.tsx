// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import SalaryBandWarnings from "./SalaryBandWarnings";
import {
  checkSalaryBands,
  isSubmitBlockedByBands,
  type SalaryBand,
} from "../lib/stream-validation";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const band: SalaryBand = {
  id: "band-1",
  role: "Engineer",
  asset: "USDC",
  period: "monthly",
  min: "1000",
  max: "2592000",
  createdAt: 1,
};

function Harness({ check }: { check: ReturnType<typeof checkSalaryBands> }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [submitted, setSubmitted] = useState(0);
  const blocked = isSubmitBlockedByBands([check], acknowledged);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (blocked) return;
        setSubmitted((count) => count + 1);
      }}
    >
      <SalaryBandWarnings
        rows={[{ check }]}
        acknowledged={acknowledged}
        onAcknowledgeChange={setAcknowledged}
      />
      <button type="submit">Submit</button>
      <output data-testid="submitted">{submitted}</output>
    </form>
  );
}

describe("SalaryBandWarnings acknowledgement gate", () => {
  it("blocks submit until the warning is acknowledged", async () => {
    const check = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 10_000_000n,
      bands: [band],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness check={check} />);
    });

    expect(container.textContent).toContain("10× band max");
    const form = container.querySelector("form")!;
    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;

    await act(async () => {
      submit.click();
    });
    expect(container.querySelector("output")?.textContent).toBe("0");

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    await act(async () => {
      checkbox.click();
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("output")?.textContent).toBe("1");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows no UI and allows submit for in-band values", async () => {
    const check = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 1_000_000n,
      bands: [band],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness check={check} />);
    });
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("output")?.textContent).toBe("1");
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
