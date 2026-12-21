// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  clearStreamCreationDraft,
  loadStreamCreationDraft,
  saveStreamCreationDraft,
  streamDraftStorageKey,
  STREAM_DRAFT_TTL_MS,
} from "./stream-draft.ts";

const ADDRESS_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ADDRESS_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const values = {
  token: "C-token",
  recipient: "G-recipient",
  deposit: "123",
  days: "30",
  cancelable: true,
};

afterEach(() => window.localStorage.clear());

describe("stream creation draft store", () => {
  it("scopes drafts by network and sender and clears only the requested scope", () => {
    saveStreamCreationDraft(ADDRESS_A, "contract", values, 1000, "testnet");
    saveStreamCreationDraft(ADDRESS_A, "native", values, 1000, "public");
    saveStreamCreationDraft(ADDRESS_B, "native", values, 1000, "testnet");

    expect(loadStreamCreationDraft(ADDRESS_A, 1000, "testnet")?.asset).toBe("contract");
    expect(loadStreamCreationDraft(ADDRESS_A, 1000, "public")?.asset).toBe("native");
    expect(loadStreamCreationDraft(ADDRESS_B, 1000, "testnet")?.asset).toBe("native");

    clearStreamCreationDraft(ADDRESS_A, "testnet");
    expect(loadStreamCreationDraft(ADDRESS_A, 1000, "testnet")).toBeNull();
    expect(window.localStorage.getItem(streamDraftStorageKey(ADDRESS_A, "public"))).not.toBeNull();
  });

  it("ignores expired, corrupt, and unknown-version drafts without partial values", () => {
    const key = streamDraftStorageKey(ADDRESS_A, "testnet");
    saveStreamCreationDraft(ADDRESS_A, "native", values, 1000, "testnet");
    expect(loadStreamCreationDraft(ADDRESS_A, 1000 + STREAM_DRAFT_TTL_MS, "testnet")).not.toBeNull();
    expect(loadStreamCreationDraft(ADDRESS_A, 1001 + STREAM_DRAFT_TTL_MS, "testnet")).toBeNull();

    window.localStorage.setItem(key, "{");
    expect(loadStreamCreationDraft(ADDRESS_A, 2000, "testnet")).toBeNull();

    window.localStorage.setItem(
      key,
      JSON.stringify({
        version: 99,
        savedAt: 2000,
        asset: "native",
        args: { ...values, recipient: undefined },
      })
    );
    expect(loadStreamCreationDraft(ADDRESS_A, 2000, "testnet")).toBeNull();
  });

  it("stores only the editable fields and refreshes the expiry from each save", () => {
    saveStreamCreationDraft(ADDRESS_A, "native", values, 1000, "testnet");
    saveStreamCreationDraft(ADDRESS_A, "contract", { ...values, days: "45" }, 5000, "testnet");

    expect(loadStreamCreationDraft(ADDRESS_A, 5000, "testnet")).toEqual({
      version: 1,
      savedAt: 5000,
      asset: "contract",
      args: { ...values, days: "45" },
    });
  });
});
