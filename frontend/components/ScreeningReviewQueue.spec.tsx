// @vitest-environment jsdom

import { act, fireEvent } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/provider";
import ScreeningReviewQueue from "./ScreeningReviewQueue";

const MOCK_ADDRESS = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const walletMocks = vi.hoisted(() => ({
  useWallet: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/lib/wallet-context", () => ({
  useWallet: () => walletMocks.useWallet(),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  walletMocks.useWallet.mockReturnValue({
    address: MOCK_ADDRESS,
    walletName: "Freighter",
    connectionState: "connected",
    network: "Test SDF Network ; September 2015",
    lastError: null,
    walletId: "freighter",
    disconnect: vi.fn(),
    signTransaction: vi.fn(),
  });
  window.localStorage.clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  window.localStorage.clear();
});

async function render() {
  await act(async () =>
    root.render(
      <LocaleProvider locale="en">
        <ScreeningReviewQueue />
      </LocaleProvider>
    )
  );
}

function buttonByText(text: string): HTMLButtonElement | null {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
  return buttons.find((b) => b.textContent?.includes(text)) ?? null;
}

async function clickText(text: string) {
  const button = buttonByText(text);
  expect(button, `button "${text}"`).not.toBeNull();
  await act(async () => button!.click());
}

function checkbox(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('[data-testid="hide-clear-checkbox"]');
}

function textarea(): HTMLTextAreaElement | null {
  return container.querySelector<HTMLTextAreaElement>("textarea");
}

function select(): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>("select");
}

describe("ScreeningReviewQueue", () => {
  it("lists screening results from the mock source", async () => {
    await render();
    expect(container.textContent).toContain("Screening review queue");
    expect(container.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
  });

  it("shows flagged-first ordering", async () => {
    await render();
    const rows = container.querySelectorAll("tbody tr");
    const firstStatus = rows[0]?.querySelector('span[style*="danger"]')?.textContent;
    expect(firstStatus?.toLowerCase()).toBe("flagged");
  });

  it("labels stale results when clear results are shown", async () => {
    await render();
    const cb = checkbox();
    expect(cb).not.toBeNull();
    await act(() => {
      fireEvent.click(cb as HTMLInputElement);
    });
    // Un-hiding clear results should surface stale screenings (screen_005).
    expect(container.textContent).toContain("Stale");
  });

  it("opens the detail view and shows subject, status, reason codes, screened-at, provider reference", async () => {
    await render();
    await clickText("Review");
    expect(container.textContent).toContain("Result detail");
    expect(container.textContent).toContain("Provider reference");
    expect(container.textContent).toContain("Screened at");
    expect(container.textContent).toContain("Reason codes");
    expect(container.textContent).toContain("block explorer");
  });

  it("records an acknowledged disposition and shows it", async () => {
    await render();
    await clickText("Review");
    await clickText("Acknowledged");
    expect(container.textContent).toContain("Acknowledged");
  });

  it("records an escalated disposition with a note", async () => {
    await render();
    await clickText("Review");
    const ta = textarea();
    expect(ta).not.toBeNull();
    await act(() => {
      fireEvent.change(ta!, { target: { value: "Needs manual review." } });
    });
    await clickText("Escalated");
    expect(container.textContent).toContain("Escalated");
    expect(container.textContent).toContain("Needs manual review.");
  });

  it("hides clear results by default with a toggle to show", async () => {
    await render();
    const rowsHidden = container.querySelectorAll("tbody tr").length;
    const cb = checkbox();
    expect(cb).not.toBeNull();
    await act(() => {
      fireEvent.click(cb!);
    });
    const rowsShown = container.querySelectorAll("tbody tr").length;
    expect(rowsShown).toBeGreaterThanOrEqual(rowsHidden);
  });

  it("filters by status", async () => {
    await render();
    const sel = select();
    expect(sel).not.toBeNull();
    await act(() => {
      fireEvent.change(sel as HTMLSelectElement, { target: { value: "flagged" } });
    });
    // React controlled select should reflect the chosen filter.
    expect(select()?.value).toBe("flagged");
    const rows = container.querySelector("table")?.querySelectorAll("tbody tr") ?? [];
    // 3 flagged results in the mock fixture (screen_001, screen_004, screen_006).
    expect(rows.length).toBe(3);
    expect(container.textContent).toContain("Flagged");
  });

  it("renders boundary copy stating the queue does not block funds or make a legal determination", async () => {
    await render();
    expect(container.textContent).toContain("does not block");
    expect(container.textContent).toContain("does not custody funds");
    expect(container.textContent).toContain("Do not enter sensitive personal data");
  });

  it("shows a mock fixture notice when mock screening data is active", async () => {
    await render();
    expect(container.textContent).toContain("Mock fixture data");
  });

  it("hides mock sanctions flags and shows source-unavailable state in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_SCREENING", "");
    await render();
    expect(container.textContent).toContain("Screening source unavailable.");
    expect(container.textContent).not.toContain("SANCTIONS_LIST");
    expect(container.textContent).not.toContain("HIGH_RISK_JURISDICTION");
    expect(container.textContent).not.toContain("PEP");
  });

  it("allows updating an existing disposition and note safely", async () => {
    await render();
    await clickText("Review");
    await clickText("Acknowledged");
    expect(container.textContent).toContain("Update disposition");
    expect(buttonByText("Escalated")?.disabled).toBe(false);
    expect(buttonByText("Dismissed")?.disabled).toBe(false);

    const ta = textarea();
    expect(ta).not.toBeNull();
    await act(() => {
      fireEvent.change(ta!, { target: { value: "Escalated after second review." } });
    });
    await clickText("Escalated");
    expect(container.textContent).toContain('Disposition updated from "acknowledged" to "escalated"');
    expect(container.textContent).toContain("Escalated after second review.");
    expect(buttonByText("Escalated")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("allows clearing an existing disposition back to awaiting review", async () => {
    await render();
    await clickText("Review");
    await clickText("Dismissed");
    expect(container.textContent).toContain("Current disposition: dismissed");
    await clickText("Clear disposition");
    expect(container.textContent).toContain("None — awaiting review");
    expect(container.textContent).toContain("Disposition cleared");
  });
});
