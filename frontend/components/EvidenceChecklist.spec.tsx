// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EvidenceChecklist from "./EvidenceChecklist";
import { LocaleProvider } from "@/lib/i18n/provider";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
import {
  BOUNDARY_COPY,
  type StorageLike,
} from "@/lib/compliance/evidence-checklist";
import type { AnalyticsStream } from "@/lib/analytics";

const WALLET = Keypair.random().publicKey();
const TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

let container: HTMLDivElement;
let root: Root;
let storage: StorageLike;

beforeEach(() => {
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  storage = createMemoryStorage();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function findButton(label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll("button")].find(
    (btn) => btn.textContent?.trim() === label
  );
  if (!match) {
    throw new Error(`Button not found: "${label}"`);
  }
  return match;
}

async function createMarchPeriod() {
  const labelInput = container.querySelector<HTMLInputElement>(
    "#checklist-period-label"
  )!;
  const startInput = container.querySelector<HTMLInputElement>(
    "#checklist-period-start"
  )!;
  const endInput = container.querySelector<HTMLInputElement>(
    "#checklist-period-end"
  )!;

  await act(async () => {
    setInputValue(labelInput, "2026-03 Payroll");
    setInputValue(startInput, "2026-03-01");
    setInputValue(endInput, "2026-03-31");
  });

  await act(async () => {
    findButton("Create period").click();
  });
}

describe("EvidenceChecklist", () => {
  it("11. creating a period shows the default checklist with auto and manual items distinguished", async () => {
    const cleanStream: AnalyticsStream = {
      id: "1",
      token: TOKEN,
      deposit: 1_000_000n,
      withdrawn: 1_000_000n,
      startTime: Math.floor(Date.parse("2026-03-01T00:00:00Z") / 1000),
      endTime: Math.floor(Date.parse("2026-03-31T00:00:00Z") / 1000),
      status: "Depleted",
    };

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[cleanStream]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });

    await createMarchPeriod();

    const badges = [...container.querySelectorAll(".badge-pill")].map((el) =>
      el.textContent?.trim()
    );
    expect(badges.filter((b) => b === "Auto")).toHaveLength(4);
    expect(badges.filter((b) => b === "Manual")).toHaveLength(1);

    // Auto items have no checkboxes; manual item has 1 checkbox
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(1);

    expect(container.textContent).toContain("Streams created in period");
    expect(container.textContent).toContain("Claims reconciled to period total");
    expect(container.textContent).toContain("Cancelled or paused streams in period");
    expect(container.textContent).toContain("Tax-lot export generated");
    expect(container.textContent).toContain("Exceptions noted");
    expect(container.textContent).toContain("3 of 5 complete");
  });

  it("12. checking, N/A, noting, adding, and removing items update the UI and summary", async () => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });

    await createMarchPeriod();
    // 0 streams -> all 4 auto items are no-activity (outstanding), 1 manual pending -> 0 of 5
    expect(container.textContent).toContain("0 of 5 complete");
    expect(container.textContent).toContain("No activity, confirm manually");

    // Check the default manual item
    const defaultCheckbox = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]'
    )!;
    await act(async () => {
      defaultCheckbox.click();
    });
    expect(container.textContent).toContain("1 of 5 complete");

    // Mark the default manual item N/A (still resolved: 1 of 5)
    await act(async () => {
      findButton("Mark N/A").click();
    });
    expect(container.textContent).toContain("— N/A");
    expect(container.textContent).toContain("1 of 5 complete");

    // Add a new manual item -> becomes 1 of 6
    const addInput = container.querySelector<HTMLInputElement>(
      "#checklist-new-manual-item"
    )!;
    await act(async () => {
      setInputValue(addInput, "Export archived offline");
    });
    await act(async () => {
      findButton("Add item").click();
    });
    expect(container.textContent).toContain("Export archived offline");
    expect(container.textContent).toContain("1 of 6 complete");

    // Save a note on the new manual item
    const noteInputs = container.querySelectorAll<HTMLInputElement>(
      'input[id^="note-"]'
    );
    const lastNoteInput = noteInputs[noteInputs.length - 1];
    await act(async () => {
      setInputValue(lastNoteInput, "Saved to encrypted vault #12");
    });
    const saveNoteButtons = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Save note"
    );
    await act(async () => {
      saveNoteButtons[saveNoteButtons.length - 1].click();
    });
    expect(lastNoteInput.value).toBe("Saved to encrypted vault #12");

    // Remove the newly added manual item -> returns to 1 of 5
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Export archived offline"]'
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(container.textContent).not.toContain("Export archived offline");
    expect(container.textContent).toContain("1 of 5 complete");
  });

  it("13. renders the boundary copy and sensitive-data warning visibly", async () => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });

    expect(container.textContent).toContain(BOUNDARY_COPY.organisationalAid);
    expect(container.textContent).toContain(BOUNDARY_COPY.nonCustodial);
    expect(container.textContent).toContain(BOUNDARY_COPY.localNotesWarning);
  });

  it("14. indexer unavailable shows Unknown on auto items while manual items remain operable", async () => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[]}
            indexerAvailable={false}
            storage={storage}
          />
        </LocaleProvider>
      );
    });

    await createMarchPeriod();

    expect(container.textContent).toContain("Unknown (stale)");
    expect(container.textContent).toContain("0 of 5 complete");
    expect(container.textContent).toContain("Indexer data is currently unavailable");

    // Manual item remains operable even while indexer is down
    const manualCheckbox = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]'
    )!;
    await act(async () => {
      manualCheckbox.click();
    });
    expect(container.textContent).toContain("1 of 5 complete");
  });

  it("15. switching address or network swaps to that scope's checklist with no leakage", async () => {
    const walletB = Keypair.random().publicKey();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });

    await createMarchPeriod();
    const firstNote = container.querySelector<HTMLInputElement>('input[id^="note-"]')!;
    await act(async () => {
      setInputValue(firstNote, "Wallet A private note");
    });
    const saveButtons = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Save note"
    );
    await act(async () => {
      saveButtons[0].click();
    });
    expect(container.textContent).toContain("2026-03 Payroll");

    // Switch to Wallet B on the same storage -> Wallet A's period & note must not leak
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={walletB}
            network="testnet"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });
    expect(container.textContent).not.toContain("2026-03 Payroll");
    expect(container.textContent).not.toContain("Wallet A private note");
    expect(container.textContent).toContain("No compliance periods yet");

    // Switch back to Wallet A on public network -> testnet period must not leak
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="public"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });
    expect(container.textContent).not.toContain("2026-03 Payroll");
    expect(container.textContent).toContain("No compliance periods yet");

    // Switch back to Wallet A on testnet -> original period & note are restored
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <EvidenceChecklist
            address={WALLET}
            network="testnet"
            streams={[]}
            indexerAvailable={true}
            storage={storage}
          />
        </LocaleProvider>
      );
    });
    expect(container.textContent).toContain("2026-03 Payroll");
    const restoredNote = container.querySelector<HTMLInputElement>('input[id^="note-"]')!;
    expect(restoredNote.value).toBe("Wallet A private note");
  });
});
