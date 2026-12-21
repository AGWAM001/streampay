// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PayrollFundingPanel from "./PayrollFundingPanel";
import type { RosterEmployee } from "@/lib/payroll-roster";
import type { FundingBalanceRead } from "@/lib/payroll/funding-check";
import type { FundingAlertNotification } from "@/lib/notifications/funding-alerts";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const NOW = 1_800_000_000;

const roster: RosterEmployee[] = [
  {
    id: "e1",
    payoutAddress: ADDRESS,
    assetId: "USDC",
    salaryPerPeriod: 600n,
    periodSeconds: 10,
    startDate: "2026-01-01",
    status: "active",
  },
];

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

async function render(read: Record<string, FundingBalanceRead | Error>) {
  const readBalance = vi.fn(async (assetId: string) => {
    const value = read[assetId];
    if (value instanceof Error) throw value;
    return value ?? { balance: null, trustline: null };
  });
  const notify = vi.fn(async () => undefined);
  const storage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
    key: () => null,
    length: 0,
  } as unknown as Storage;
  await act(async () => {
    root.render(
      <PayrollFundingPanel
        address={ADDRESS}
        roster={roster}
        rosterVersion={0}
        readBalance={readBalance}
        notify={notify}
        now={NOW}
        storage={storage}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { readBalance, notify };
}

describe("PayrollFundingPanel", () => {
  it("renders shortfall with required, available, exact missing amount and timestamp", async () => {
    await render({ USDC: { balance: 250n, trustline: true } });
    const row = container.querySelector('[data-testid="funding-row-USDC"]')!;
    expect(row.getAttribute("data-state")).toBe("shortfall");
    expect(row.textContent).toContain("600");
    expect(row.textContent).toContain("250");
    expect(row.textContent).toContain("Shortfall: 350 missing");
    expect(container.querySelector('[data-testid="funding-check-timestamp"]')?.textContent)
      .toContain(new Date(NOW * 1000).toISOString());
    expect(container.textContent).toContain("Amounts already deposited into active streams");
  });

  it("renders funded when the balance covers the cumulative requirement", async () => {
    await render({ USDC: { balance: 900n, trustline: true } });
    const row = container.querySelector('[data-testid="funding-row-USDC"]')!;
    expect(row.getAttribute("data-state")).toBe("funded");
    expect(row.textContent).toContain("Funded");
  });

  it("renders unknown, not funded or zero, when the balance read fails", async () => {
    await render({ USDC: new Error("RPC down") });
    const row = container.querySelector('[data-testid="funding-row-USDC"]')!;
    expect(row.getAttribute("data-state")).toBe("unknown");
    expect(row.textContent).toContain("Unknown");
    expect(row.textContent).not.toContain("Funded");
    expect(row.textContent).not.toMatch(/Available\s*0/);
  });

  it("notifies opted-in operators once on a new shortfall and dedupes on re-check", async () => {
    const storageMap = new Map<string, string>();
    const storage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => void storageMap.set(key, value),
      removeItem: (key: string) => void storageMap.delete(key),
    } as unknown as Storage;
    const readBalance = async () => ({ balance: 100n, trustline: true });
    const notify = vi.fn<(alerts: FundingAlertNotification[]) => Promise<unknown>>(async () => undefined);
    await act(async () => {
      root.render(
        <PayrollFundingPanel
          address={ADDRESS}
          roster={roster}
          rosterVersion={0}
          readBalance={readBalance}
          notify={notify}
          now={NOW}
          storage={storage}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });
    expect(notify).toHaveBeenCalledTimes(1);
    const firstAlerts = notify.mock.calls[0][0];
    expect(firstAlerts[0].shortfall).toBe("500");
    expect(firstAlerts[0].kind).toBe("new");

    // Re-render (same inputs) with remounted panel using the same storage:
    // deduped per run+asset, no duplicate notification.
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <PayrollFundingPanel
          address={ADDRESS}
          roster={roster}
          rosterVersion={1}
          readBalance={readBalance}
          notify={notify}
          now={NOW + 5}
          storage={storage}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
