// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import BulkStatusActionPanel from "./BulkStatusActionPanel";
import type { StreamView } from "@/lib/stream-types";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const OPERATOR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function stream(partial: Partial<StreamView> & { id: string }): StreamView {
  return {
    sender: OPERATOR,
    recipient: OTHER,
    token: "USDC",
    deposit: "1000",
    withdrawn: "0",
    startTime: 100,
    endTime: 1000,
    cancelable: true,
    status: "Active",
    ...partial,
  };
}

const streams: StreamView[] = [
  stream({ id: "1", status: "Active" }),
  stream({ id: "2", status: "Active", token: "XLM" }),
  stream({ id: "3", status: "Paused" }),
  stream({ id: "4", status: "Active", sender: OTHER }),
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

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  } as unknown as Storage;
}

function button(labelPrefix: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").startsWith(labelPrefix),
  );
  if (!found) throw new Error(`No button starting with ${labelPrefix}`);
  return found;
}

function setSelect(index: number, value: string) {
  const select = container.querySelectorAll("select")[index] as HTMLSelectElement;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setInput(value: string) {
  const input = container.querySelector('input[type="text"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("BulkStatusActionPanel", () => {
  it("previews transitions, requires compliance confirmation, then executes with partial-failure results and retry", async () => {
    const storage = memoryStorage();
    const calls: string[] = [];
    let failSecond = true;
    const executeFn = vi.fn(async (_operator: string, id: string) => {
      calls.push(id);
      if (id === "2" && failSecond) {
        failSecond = false;
        throw new Error("RPC timeout on #2");
      }
    });
    const onApplied = vi.fn();

    await act(async () => {
      root.render(
        <BulkStatusActionPanel
          streams={streams}
          selectedIds={["1", "2", "3", "4"]}
          operator={OPERATOR}
          executeFn={executeFn}
          onApplied={onApplied}
          storage={storage}
          now={() => 1_800_000_000}
        />,
      );
    });

    // Preview: execute, no-op (already Paused), unauthorized blocked.
    expect(container.querySelector('[data-testid="bulk-preview-1"]')?.textContent)
      .toContain("Active → Paused");
    expect(container.querySelector('[data-testid="bulk-preview-3"]')?.textContent)
      .toContain("No change: already Paused");
    expect(container.querySelector('[data-testid="bulk-preview-4"]')?.textContent)
      .toContain("only the stream sender");
    expect(container.textContent).toContain("Pausing freezes accrual");
    expect(container.textContent).toContain("same sender-only");

    // Pick reason code funding + note.
    setSelect(1, "funding");
    setInput("Q4 funding gap");

    await act(async () => {
      button("Confirm pause").click();
    });

    // #1 succeeds, #2 fails, #3 no-op, #4 blocked; no duplicate submissions.
    expect(calls).toEqual(["1", "2"]);
    expect(container.querySelector('[data-testid="bulk-result-1"]')?.textContent)
      .toContain("Succeeded");
    expect(container.querySelector('[data-testid="bulk-result-2"]')?.textContent)
      .toContain("RPC timeout on #2");
    expect(container.querySelector('[data-testid="bulk-result-3"]')?.textContent)
      .toContain("No-op");
    expect(container.querySelector('[data-testid="bulk-result-4"]')?.textContent)
      .toContain("Failed");
    expect(onApplied).toHaveBeenCalledWith(["1", "3"]);

    // Retry failed only: #1 is not re-applied, #2 is retried and succeeds.
    await act(async () => {
      button("Retry failed").click();
    });
    expect(calls).toEqual(["1", "2", "2"]);
    expect(container.querySelector('[data-testid="bulk-result-2"]')?.textContent)
      .toContain("Succeeded");
    expect(container.textContent).toContain("Q4 funding gap");
    expect(container.textContent).toContain("Funding gap");

    // Reason code + note persisted in the off-chain record.
    const raw = storage.map.get([...storage.map.keys()][0]) ?? "";
    expect(raw).toContain("funding");
    expect(raw).toContain("Q4 funding gap");
  });

  it("requires an extra confirmation to resume a compliance-hold paused stream", async () => {
    const storage = memoryStorage();
    storage.setItem(
      `streampay.payroll-bulk-actions.v1.${encodeURIComponent(OPERATOR)}`,
      JSON.stringify([
        {
          id: "rec-1",
          at: 1_700_000_000,
          actor: OPERATOR,
          streamId: "3",
          action: "pause",
          targetStatus: "Paused",
          reasonCode: "compliance-hold",
          note: "Hold",
          outcome: "succeeded",
          storage: "off-chain-browser-local",
        },
      ]),
    );
    const executeFn = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <BulkStatusActionPanel
          streams={streams}
          selectedIds={["3"]}
          operator={OPERATOR}
          executeFn={executeFn}
          storage={storage}
        />,
      );
    });
    setSelect(0, "resume");
    expect(button("Confirm resume").disabled).toBe(true);
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(container.textContent).toContain("compliance hold");
    act(() => {
      checkbox.click();
    });
    expect(button("Confirm resume").disabled).toBe(false);
  });
});
