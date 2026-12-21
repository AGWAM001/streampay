import { describe, expect, it } from "vitest";
import {
  checkPayrollFunding,
  fundingAlertKey,
  isFundingCheckStale,
  planFundingAlerts,
  rosterRunRequirements,
  type FundingBalanceRead,
  type FundingBalanceReader,
  type FundingRun,
} from "./funding-check";
import { fundingAlertToEvent } from "../notifications/funding-alerts";
import type { RosterEmployee } from "../payroll-roster";

const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function reader(
  reads: Record<string, FundingBalanceRead | Error>,
): FundingBalanceReader {
  return async (assetId) => {
    const value = reads[assetId];
    if (value instanceof Error) throw value;
    if (!value) return { balance: null, trustline: null, error: "missing mock" };
    return value;
  };
}

const runs: FundingRun[] = [
  {
    id: "run-a",
    status: "pending",
    requirements: [
      { assetId: "USDC", amount: 600n },
      { assetId: "XLM", amount: 100n },
    ],
  },
];

describe("checkPayrollFunding", () => {
  it("aggregates per asset and reports funded vs exact shortfall", async () => {
    const result = await checkPayrollFunding({
      fundingAccount: ACCOUNT,
      runs,
      checkedAt: 1000,
      readBalance: reader({
        USDC: { balance: 500n, trustline: true },
        XLM: { balance: 100n, trustline: true },
      }),
    });

    const usdc = result.assets.find((a) => a.assetId === "USDC")!;
    expect(usdc.state).toBe("shortfall");
    expect(usdc.required).toBe(600n);
    expect(usdc.available).toBe(500n);
    expect(usdc.shortfall).toBe(100n);

    const xlm = result.assets.find((a) => a.assetId === "XLM")!;
    expect(xlm.state).toBe("funded");
    expect(xlm.shortfall).toBe(0n);

    // No cross-asset netting: USDC surplus/deficit never offsets XLM.
    expect(result.hasShortfall).toBe(true);
    expect(result.hasUnknown).toBe(false);
  });

  it("sums cumulative requirements across multiple upcoming runs on the same account", async () => {
    const result = await checkPayrollFunding({
      fundingAccount: ACCOUNT,
      runs: [
        { id: "run-1", status: "pending", requirements: [{ assetId: "USDC", amount: 400n }] },
        { id: "run-2", status: "upcoming", requirements: [{ assetId: "USDC", amount: 300n }] },
      ],
      checkedAt: 1000,
      readBalance: reader({ USDC: { balance: 500n, trustline: true } }),
    });
    const usdc = result.assets[0];
    expect(usdc.required).toBe(700n);
    expect(usdc.available).toBe(500n);
    expect(usdc.shortfall).toBe(200n);
    expect(usdc.runs).toEqual([
      { runId: "run-1", assetId: "USDC", required: 400n, cumulativeRequired: 400n, shortfall: 0n },
      { runId: "run-2", assetId: "USDC", required: 300n, cumulativeRequired: 700n, shortfall: 200n },
    ]);
  });

  it("marks failed balance reads as unknown, never funded or zero", async () => {
    const result = await checkPayrollFunding({
      fundingAccount: ACCOUNT,
      runs,
      checkedAt: 42,
      readBalance: reader({
        USDC: new Error("RPC unavailable"),
        XLM: { balance: null, trustline: null, error: "simulation failed" },
      }),
    });
    for (const asset of result.assets) {
      expect(asset.state).toBe("unknown");
      expect(asset.available).toBeNull();
      expect(asset.shortfall).toBeNull();
      expect(asset.message).toContain("Unknown");
      expect(asset.runs[0].shortfall).toBeNull();
      expect(asset.checkedAt).toBe(42);
    }
    expect(result.hasUnknown).toBe(true);
    expect(result.allFunded).toBe(false);
  });

  it("reports a missing trustline distinctly from a zero balance", async () => {
    const result = await checkPayrollFunding({
      fundingAccount: ACCOUNT,
      runs,
      checkedAt: 1,
      readBalance: reader({
        USDC: { balance: 0n, trustline: false },
        XLM: { balance: 0n, trustline: true },
      }),
    });
    const usdc = result.assets.find((a) => a.assetId === "USDC")!;
    const xlm = result.assets.find((a) => a.assetId === "XLM")!;
    expect(usdc.trustlineMissing).toBe(true);
    expect(usdc.message).toContain("no trustline");
    expect(xlm.trustlineMissing).toBe(false);
    expect(xlm.message).not.toContain("no trustline");
    expect(usdc.shortfall).toBe(600n);
    expect(xlm.shortfall).toBe(100n);
  });

  it("flags a stale check based on checkedAt", () => {
    expect(isFundingCheckStale({ checkedAt: 100, staleAfterSeconds: 120 }, 200)).toBe(false);
    expect(isFundingCheckStale({ checkedAt: 100, staleAfterSeconds: 120 }, 300)).toBe(true);
  });

  it("builds roster requirements per asset using effective per-period amounts", () => {
    const roster: RosterEmployee[] = [
      {
        id: "e1", payoutAddress: ACCOUNT, assetId: "USDC", salaryPerPeriod: 100n,
        periodSeconds: 10, startDate: "2026-01-01", status: "active",
      },
      {
        id: "e2", payoutAddress: ACCOUNT, assetId: "USDC", salaryPerPeriod: 55n,
        periodSeconds: 10, startDate: "2026-01-01", status: "active",
      },
      {
        id: "e3", payoutAddress: ACCOUNT, assetId: "XLM", salaryPerPeriod: 999n,
        periodSeconds: 10, startDate: "2026-01-01", status: "ended", endDate: "2026-02-01",
      },
    ];
    const run = rosterRunRequirements(roster, "roster-upcoming");
    expect(run.requirements).toEqual([{ assetId: "USDC", amount: 150n }]);
  });
});

describe("planFundingAlerts", () => {
  const shortfallResult = (
    amount: bigint,
    balance: bigint,
  ) => ({
    fundingAccount: ACCOUNT,
    checkedAt: 10,
    staleAfterSeconds: 120,
    assets: [
      {
        assetId: "USDC",
        required: amount,
        available: balance,
        shortfall: amount > balance ? amount - balance : 0n,
        state: (amount > balance ? "shortfall" : "funded") as "shortfall" | "funded",
        trustlineMissing: false,
        trustlineKnown: true,
        checkedAt: 10,
        message: "m",
        runs: [
          {
            runId: "run-a",
            assetId: "USDC",
            required: amount,
            cumulativeRequired: amount,
            shortfall: amount > balance ? amount - balance : 0n,
          },
        ],
      },
    ],
    allFunded: amount <= balance,
    hasShortfall: amount > balance,
    hasUnknown: false,
  });

  it("alerts once per run+asset for a new shortfall and again only when worsened", () => {
    const first = planFundingAlerts(shortfallResult(600n, 500n));
    expect(first.alerts.map((a) => [a.kind, a.shortfall])).toEqual([["new", 100n]]);
    expect(first.state[fundingAlertKey("run-a", "USDC")]).toBe("100");

    const same = planFundingAlerts(shortfallResult(600n, 500n), first.state);
    expect(same.alerts).toEqual([]);

    const worse = planFundingAlerts(shortfallResult(650n, 500n), first.state);
    expect(worse.alerts.map((a) => [a.kind, a.shortfall])).toEqual([["worsened", 150n]]);
    expect(worse.state[fundingAlertKey("run-a", "USDC")]).toBe("150");
  });

  it("clears the alert state when funding arrives, without manual dismissal", () => {
    const first = planFundingAlerts(shortfallResult(600n, 500n));
    const cleared = planFundingAlerts(shortfallResult(600n, 600n), first.state);
    expect(cleared.alerts).toEqual([]);
    expect(cleared.state[fundingAlertKey("run-a", "USDC")]).toBeUndefined();
    // A later shortfall alerts again as new.
    const again = planFundingAlerts(shortfallResult(600n, 500n), cleared.state);
    expect(again.alerts.map((a) => a.kind)).toEqual(["new"]);
  });

  it("does not alert or clear state when the balance read is unknown", () => {
    const first = planFundingAlerts(shortfallResult(600n, 500n));
    const unknown = {
      ...shortfallResult(600n, 500n),
      assets: [
        {
          ...shortfallResult(600n, 500n).assets[0],
          available: null,
          shortfall: null,
          state: "unknown" as const,
          runs: [
            { runId: "run-a", assetId: "USDC", required: 600n, cumulativeRequired: 600n, shortfall: null },
          ],
        },
      ],
      hasShortfall: false,
      hasUnknown: true,
    };
    const result = planFundingAlerts(unknown, first.state);
    expect(result.alerts).toEqual([]);
    expect(result.state[fundingAlertKey("run-a", "USDC")]).toBe("100");
  });

  it("builds a deterministic notification event per run+asset", () => {
    const alert = planFundingAlerts(shortfallResult(600n, 500n)).alerts[0];
    const event = fundingAlertToEvent({
      runId: alert.runId,
      assetId: alert.assetId,
      required: alert.required.toString(),
      cumulativeRequired: alert.cumulativeRequired.toString(),
      available: alert.available.toString(),
      shortfall: alert.shortfall.toString(),
      kind: alert.kind,
      message: alert.message,
      fundingAccount: ACCOUNT,
      checkedAt: 10,
    });
    expect(event.type).toBe("payroll_funding_shortfall");
    expect(event.id).toBe("payroll-funding:run-a:USDC:100");
    expect(event.address).toBe(ACCOUNT);
    expect(event.payload.amount).toBe("100");
    expect(event.payload.token).toBe("USDC");
  });
});
