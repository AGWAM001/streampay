// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import {
  attachDispositions,
  getDisposition,
  getDispositions,
  recordDisposition,
  removeDisposition,
} from "./dispositions";
import type { ScreeningDisposition, ScreeningResult } from "./screening";

const ADDRESS_A = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const ADDRESS_B = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const REF_1 = "screen_001";
const REF_2 = "screen_002";

const dispositionA: ScreeningDisposition = {
  kind: "acknowledged",
  note: "Reviewed, low risk.",
  recordedAt: 1_000_000_000_000,
  recordedBy: ADDRESS_A,
};

const dispositionB: ScreeningDisposition = {
  kind: "escalated",
  recordedAt: 1_000_000_001_000,
  recordedBy: ADDRESS_A,
};

afterEach(() => {
  if (typeof window !== "undefined") {
    window.localStorage.clear();
  }
});

describe("disposition store", () => {
  it("records and reads back a disposition per provider reference", () => {
    const stored = recordDisposition(ADDRESS_A, REF_1, dispositionA);
    expect(stored).toEqual(dispositionA);
    expect(getDisposition(ADDRESS_A, REF_1)).toEqual(dispositionA);
  });

  it("returns undefined when no disposition exists", () => {
    expect(getDisposition(ADDRESS_A, REF_1)).toBeUndefined();
  });

  it("scopes dispositions by address — address B does not see address A's", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    expect(getDisposition(ADDRESS_B, REF_1)).toBeUndefined();
    expect(getDispositions(ADDRESS_B)).toEqual({});
  });

  it("lists all dispositions for an address", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    recordDisposition(ADDRESS_A, REF_2, dispositionB);
    const all = getDispositions(ADDRESS_A);
    expect(all[REF_1]).toEqual(dispositionA);
    expect(all[REF_2]).toEqual(dispositionB);
    expect(Object.keys(all)).toHaveLength(2);
  });

  it("removes a disposition", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    removeDisposition(ADDRESS_A, REF_1);
    expect(getDisposition(ADDRESS_A, REF_1)).toBeUndefined();
    expect(getDispositions(ADDRESS_A)).toEqual({});
  });

  it("replaces an existing disposition on re-record", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    recordDisposition(ADDRESS_A, REF_1, dispositionB);
    expect(getDisposition(ADDRESS_A, REF_1)).toEqual(dispositionB);
    expect(Object.keys(getDispositions(ADDRESS_A))).toHaveLength(1);
  });

  it("persists across store reload (localStorage round-trip)", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    const loaded = getDisposition(ADDRESS_A, REF_1);
    expect(loaded).toEqual(dispositionA);
  });

  it("attachDispositions merges dispositions into results keyed by providerReferenceId", () => {
    recordDisposition(ADDRESS_A, REF_1, dispositionA);
    const results: ScreeningResult[] = [
      { providerReferenceId: REF_1, subject: ADDRESS_A, status: "flagged", reasonCodes: [], screenedAt: 1 },
      { providerReferenceId: REF_2, subject: ADDRESS_A, status: "clear", reasonCodes: [], screenedAt: 2 },
    ];
    const attached = attachDispositions(ADDRESS_A, results);
    expect(attached[0].disposition).toEqual(dispositionA);
    expect(attached[1].disposition).toBeUndefined();
  });
});
