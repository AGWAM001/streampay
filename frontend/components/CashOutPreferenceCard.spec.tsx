// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@/lib/i18n/provider";
import CashOutPreferenceCard from "./CashOutPreferenceCard";
import CashOutPreferences from "./CashOutPreferences";
import type { AnchorTerms, CashOutPreference } from "@/lib/offramp/preference-terms";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));

const base: AnchorTerms = { feeFixed: 1, feePercent: 0.5, minAmount: 10, maxAmount: 1000 };
const worse: AnchorTerms = { ...base, feeFixed: 3, maxAmount: 50 };
const pref = (id: string): CashOutPreference => ({
  id,
  anchorId: `anchor-${id}`,
  asset: "USDC",
  transferServer: `https://${id}.example`,
  typicalAmount: 100,
  createdAt: 1,
  snapshot: { ...base, anchorId: `anchor-${id}`, asset: "USDC", takenAt: 1 },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const show = (node: React.ReactNode) => root.render(<LocaleProvider locale="en">{node}</LocaleProvider>);
const click = (label: string, scope: ParentNode = container) => {
  const btn = Array.from(scope.querySelectorAll("button")).find((b) => b.textContent === label)!;
  act(() => btn.click());
};
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe("CashOutPreferenceCard", () => {
  it("renders old vs new values and fires the actions", () => {
    const onKeep = vi.fn();
    const onUpdate = vi.fn();
    act(() =>
      show(
        <CashOutPreferenceCard
          preference={pref("a")}
          check={{
            status: "changed",
            current: worse,
            diff: {
              representationChanged: false,
              alerts: [
                { kind: "fee-increase", oldFee: 1.5, newFee: 3.5 },
                { kind: "max-below-typical", oldMax: 1000, newMax: 50 },
              ],
            },
          }}
          onKeep={onKeep}
          onUpdateSnapshot={onUpdate}
        />
      )
    );
    const alert = container.querySelector('[data-testid="cashout-alert"]')!;
    expect(alert.textContent).toContain("rose from 1.5 to 3.5 USDC");
    expect(alert.textContent).toContain("dropped from 1000 to 50 USDC");
    expect(alert.textContent).toContain("can still cash out");
    click("Keep");
    click("Update snapshot");
    expect(onKeep).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith(worse);
  });

  it("shows distinct unverified and delisted states", () => {
    act(() =>
      show(
        <CashOutPreferenceCard preference={pref("a")} check={{ status: "unverified" }} onKeep={vi.fn()} onUpdateSnapshot={vi.fn()} />
      )
    );
    expect(container.textContent).toContain("Couldn't verify current terms");
    act(() =>
      show(
        <CashOutPreferenceCard preference={pref("a")} check={{ status: "delisted" }} onKeep={vi.fn()} onUpdateSnapshot={vi.fn()} />
      )
    );
    expect(container.textContent).toContain("no longer available");
    expect(container.querySelector('[data-testid="cashout-alert"]')).toBeNull();
  });

  it("renders nothing alarming for unchanged terms", () => {
    act(() =>
      show(
        <CashOutPreferenceCard preference={pref("a")} check={{ status: "ok" }} onKeep={vi.fn()} onUpdateSnapshot={vi.fn()} />
      )
    );
    expect(container.querySelector("[role=alert]")).toBeNull();
  });
});

describe("CashOutPreferences acknowledge flow", () => {
  const seed = (...ids: string[]) =>
    window.localStorage.setItem(
      "streampay:testnet:cashOutPreferences",
      JSON.stringify(ids.map(pref))
    );

  it("acknowledges per preference, persists, and re-alerts after dismiss-only", async () => {
    seed("a", "b");
    const fetchTerms = vi.fn(async () => ({ status: "ok" as const, terms: worse }));
    act(() => show(<CashOutPreferences fetchTerms={fetchTerms} now={() => 42} />));
    await flush();
    expect(container.querySelectorAll('[data-testid="cashout-alert"]')).toHaveLength(2);

    // Update snapshot on "a" only.
    const [cardA, cardB] = Array.from(container.querySelectorAll('[data-testid="cashout-pref"]'));
    click("Update snapshot", cardA);
    expect(container.querySelectorAll('[data-testid="cashout-alert"]')).toHaveLength(1);
    const stored = JSON.parse(window.localStorage.getItem("streampay:testnet:cashOutPreferences")!);
    expect(stored[0].snapshot).toMatchObject({ feeFixed: 3, maxAmount: 50, takenAt: 42 });
    expect(stored[1].snapshot.feeFixed).toBe(1);

    // Keep on "b" hides it this visit but stores nothing...
    click("Keep", cardB);
    expect(container.querySelectorAll('[data-testid="cashout-alert"]')).toHaveLength(0);

    // ...so the next visit alerts for "b" again, and not for "a".
    act(() => root.unmount());
    root = createRoot(container);
    act(() => show(<CashOutPreferences fetchTerms={fetchTerms} now={() => 43} />));
    await flush();
    const alerts = container.querySelectorAll('[data-testid="cashout-alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].closest("section")?.getAttribute("aria-label")).toContain("anchor-b");
  });

  it("snapshots legacy preferences silently on view", async () => {
    const legacy = { ...pref("a"), snapshot: undefined };
    window.localStorage.setItem("streampay:testnet:cashOutPreferences", JSON.stringify([legacy]));
    act(() =>
      show(
        <CashOutPreferences fetchTerms={async () => ({ status: "ok", terms: worse })} now={() => 7} />
      )
    );
    await flush();
    expect(container.querySelector("[role=alert]")).toBeNull();
    const stored = JSON.parse(window.localStorage.getItem("streampay:testnet:cashOutPreferences")!);
    expect(stored[0].snapshot).toMatchObject({ feeFixed: 3, takenAt: 7 });
  });
});
