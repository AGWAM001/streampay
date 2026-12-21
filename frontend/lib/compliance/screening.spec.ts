import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isMockScreeningEnabled,
  isStale,
  listScreeningResults,
  MOCK_SCREENING_RESULTS,
  SCREENING_STALENESS_THRESHOLD_MS,
} from "./screening";

afterEach(() => {
  vi.unstubAllEnvs();
});

const now = Date.now();

describe("screening module", () => {
  it("exposes a deterministic mock fixture set", () => {
    expect(Array.isArray(MOCK_SCREENING_RESULTS)).toBe(true);
    expect(MOCK_SCREENING_RESULTS.length).toBeGreaterThan(0);
    for (const r of MOCK_SCREENING_RESULTS) {
      expect(typeof r.subject).toBe("string");
      expect(["clear", "flagged", "inconclusive"]).toContain(r.status);
      expect(Array.isArray(r.reasonCodes)).toBe(true);
      expect(typeof r.screenedAt).toBe("number");
      expect(typeof r.providerReferenceId).toBe("string");
    }
  });

  it("lists all results by default", () => {
    expect(listScreeningResults()).toHaveLength(MOCK_SCREENING_RESULTS.length);
  });

  it("filters results to one subject", () => {
    const subject = MOCK_SCREENING_RESULTS[0].subject;
    const filtered = listScreeningResults(subject);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((r) => r.subject === subject)).toBe(true);
  });

  it("returns empty for a subject with no results", () => {
    expect(listScreeningResults("GCNOSUCHADDRESS1111111111111111111111111")).toEqual([]);
  });

  it("STALENESS_THRESHOLD_MS is 30 days", () => {
    expect(SCREENING_STALENESS_THRESHOLD_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("labels recent screenings as not stale", () => {
    expect(isStale(now - 5 * 60 * 1000, now)).toBe(false); // 5 minutes ago
    expect(isStale(now - 24 * 60 * 60 * 1000, now)).toBe(false); // 1 day ago
  });

  it("labels screenings older than 30 days as stale", () => {
    expect(isStale(now - 31 * 24 * 60 * 60 * 1000, now)).toBe(true); // 31 days ago
    expect(isStale(now - 45 * 24 * 60 * 60 * 1000, now)).toBe(true); // 45 days ago
  });

  it("treats exactly the threshold as not stale (boundary)", () => {
    expect(isStale(now - SCREENING_STALENESS_THRESHOLD_MS, now)).toBe(false);
  });

  it("includes a stale clear result in the mock fixture", () => {
    const staleClears = MOCK_SCREENING_RESULTS.filter(
      (r) => r.status === "clear" && isStale(r.screenedAt, now)
    );
    expect(staleClears.length).toBeGreaterThan(0);
  });

  it("includes a flagged result with an unknown reason code", () => {
    const unknown = MOCK_SCREENING_RESULTS.find(
      (r) => r.status === "flagged" && r.reasonCodes.some((c) => c === "UNKNOWN_CODE_X")
    );
    expect(unknown).toBeDefined();
  });

  it("deduplicates keep latest per subject — list returns all (history visible in detail)", () => {
    const subjects = new Set(MOCK_SCREENING_RESULTS.map((r) => r.subject));
    const listed = listScreeningResults();
    for (const subject of subjects) {
      expect(listed.some((r) => r.subject === subject)).toBe(true);
    }
  });

  it("gates mock screening results off in production builds by default", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_SCREENING", "");
    expect(isMockScreeningEnabled()).toBe(false);
    expect(listScreeningResults()).toEqual([]);
  });

  it("respects explicit mock opt-out even in test/development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_SCREENING", "false");
    expect(isMockScreeningEnabled()).toBe(false);
    expect(listScreeningResults()).toEqual([]);
  });

  it("allows explicit mock opt-in via NEXT_PUBLIC_ENABLE_MOCK_SCREENING", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_SCREENING", "true");
    expect(isMockScreeningEnabled()).toBe(true);
    expect(listScreeningResults()).toHaveLength(MOCK_SCREENING_RESULTS.length);
  });
});
