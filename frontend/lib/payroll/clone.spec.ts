import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { hashPayrollRun, type PayrollRun } from "../payroll-approvals";
import {
  deserializePayrollApprovalState,
  EMPTY_PAYROLL_APPROVAL_STATE,
  saveClonedPayrollDraft,
  serializePayrollApprovalState,
  type StoredPayrollRun,
} from "../payroll-approval-store";
import type { RosterEmployee } from "../payroll-roster";
import { clonePayrollRun } from "./clone";

const MAKER = Keypair.random().publicKey();
const CHECKER = Keypair.random().publicKey();
const EMP_A = Keypair.random().publicKey();
const EMP_B = Keypair.random().publicKey();
const EMP_C = Keypair.random().publicKey();

function makeSourceRun(overrides: Partial<PayrollRun> = {}): PayrollRun {
  return {
    id: "payroll-source-001",
    maker: MAKER,
    asset: "native",
    lineItems: [
      { recipient: EMP_A, amount: 5_000_0000000n, durationSeconds: 2_592_000n, label: "emp-a" },
      { recipient: EMP_B, amount: 3_000_0000000n, durationSeconds: 2_592_000n, label: "emp-b" },
    ],
    createdAt: 1_767_225_600,
    revision: 1,
    instanceId: "inst-source-1",
    cancelable: true,
    cadence: "monthly",
    period: { startDate: "2026-01-01", endDate: "2026-02-01", timeZone: "UTC" },
    ...overrides,
  };
}

describe("payroll/clone", () => {
  it("clones draft, approved, and executed runs into a clean draft without mutating source", () => {
    const baseRun = makeSourceRun();
    // Simulate a legacy/runtime streamId attached to a source line item.
    const sourceLineWithStreamId = {
      ...baseRun.lineItems[0],
      streamId: "stream-999",
    } as PayrollRun["lineItems"][number];
    const sourceRun: PayrollRun = {
      ...baseRun,
      lineItems: [sourceLineWithStreamId, baseRun.lineItems[1]],
    };

    const variants: StoredPayrollRun[] = [
      // Draft / pending
      { run: sourceRun, approvals: [], auditLog: [] },
      // Approved
      {
        run: sourceRun,
        approvals: [
          {
            approver: CHECKER,
            decision: "approve",
            runHash: hashPayrollRun(sourceRun),
            network: "Test SDF Network ; September 2015",
            decidedAt: 1_767_226_000,
          },
        ],
        auditLog: [
          {
            seq: 1,
            at: 1_767_225_600,
            actor: MAKER,
            action: "run_created",
            runId: sourceRun.id,
            runHash: hashPayrollRun(sourceRun),
          },
        ],
      },
      // Executed
      {
        run: sourceRun,
        approvals: [
          {
            approver: CHECKER,
            decision: "approve",
            runHash: hashPayrollRun(sourceRun),
            network: "Test SDF Network ; September 2015",
            decidedAt: 1_767_226_000,
          },
        ],
        auditLog: [],
        executedAt: 1_767_230_000,
      },
    ];

    const snapshotBefore = JSON.stringify(sourceRun, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );

    for (const source of variants) {
      const cloned = clonePayrollRun({ source, now: 1_769_904_000 });
      expect(cloned.run.id).not.toBe(sourceRun.id);
      expect(cloned.run.instanceId).not.toBe(sourceRun.instanceId);
      expect(cloned.run.revision).toBe(1);
      expect(cloned.run.asset).toBe(sourceRun.asset);
      expect(cloned.run.maker).toBe(sourceRun.maker);
      expect(cloned.run.period).toEqual({
        startDate: "2026-02-01",
        endDate: "2026-03-01",
        timeZone: "UTC",
      });
      // Approvals & execution state cleared
      expect(cloned.stored.approvals).toEqual([]);
      expect(cloned.stored.executedAt).toBeUndefined();
      expect(cloned.stored.previousRun).toBeUndefined();
      // Roster/amounts copied, duration updated to Feb (28 days), no streamId carried
      expect(cloned.run.lineItems).toHaveLength(2);
      expect(cloned.run.lineItems[0].amount).toBe(5_000_0000000n);
      expect(cloned.run.lineItems[0].durationSeconds).toBe(28n * 86_400n);
      expect("streamId" in cloned.run.lineItems[0]).toBe(false);
      // Lineage recorded
      expect(cloned.run.clonedFrom?.sourceRunId).toBe(sourceRun.id);
      expect(cloned.run.clonedFrom?.sourceRevision).toBe(1);
      expect(cloned.stored.auditLog[0]?.detail).toContain(
        `cloned from ${sourceRun.id}`,
      );
    }

    // Source run is never mutated
    const snapshotAfter = JSON.stringify(sourceRun, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    expect(snapshotAfter).toBe(snapshotBefore);
  });

  it("flags removed and terminated roster entries without silently dropping them", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun({
        lineItems: [
          { recipient: EMP_A, amount: 5_000_0000000n, durationSeconds: 2_592_000n, label: "emp-a" },
          { recipient: EMP_B, amount: 3_000_0000000n, durationSeconds: 2_592_000n, label: "emp-b" },
          { recipient: EMP_C, amount: 2_000_0000000n, durationSeconds: 2_592_000n, label: "emp-c" },
        ],
      }),
      approvals: [],
      auditLog: [],
    };

    const roster: RosterEmployee[] = [
      {
        id: "emp-a",
        payoutAddress: EMP_A,
        assetId: "native",
        salaryPerPeriod: 5_000_0000000n,
        periodSeconds: 2_592_000,
        startDate: "2025-01-01",
        status: "active",
      },
      {
        id: "emp-b",
        payoutAddress: EMP_B,
        assetId: "native",
        salaryPerPeriod: 3_000_0000000n,
        periodSeconds: 2_592_000,
        startDate: "2025-01-01",
        endDate: "2026-01-20",
        status: "ended",
      },
      // emp-c removed from roster
    ];

    const cloned = clonePayrollRun({ source, roster, now: 1_769_904_000 });
    // All 3 entries are carried forward (not silently dropped)
    expect(cloned.run.lineItems).toHaveLength(3);
    // 2 entries are flagged: emp-b terminated, emp-c removed
    expect(cloned.flaggedEntries).toHaveLength(2);
    expect(cloned.flaggedEntries.map((f) => f.reason)).toEqual([
      "employee_terminated",
      "employee_removed",
    ]);
    expect(cloned.run.flaggedEntries).toHaveLength(2);
    expect(cloned.notices.some((n) => n.includes("2 entries are flagged"))).toBe(true);
  });

  it("flags terminated and removed streams when stream sets are provided", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun(),
      approvals: [],
      auditLog: [],
    };
    const cloned = clonePayrollRun({
      source,
      terminatedStreamRecipients: [EMP_A],
      activeStreamRecipients: [],
      now: 1_769_904_000,
    });
    expect(cloned.flaggedEntries.map((f) => f.reason)).toEqual([
      "stream_terminated",
      "stream_removed",
    ]);
  });

  it("uses final source values when source run was edited mid-run and says so", () => {
    const prevRun = makeSourceRun({ revision: 1 });
    const editedRun = makeSourceRun({
      revision: 2,
      lineItems: [
        { recipient: EMP_A, amount: 6_500_0000000n, durationSeconds: 2_592_000n, label: "emp-a" },
        { recipient: EMP_B, amount: 3_000_0000000n, durationSeconds: 2_592_000n, label: "emp-b" },
      ],
    });
    const source: StoredPayrollRun = {
      run: editedRun,
      previousRun: prevRun,
      approvals: [],
      auditLog: [],
    };
    const cloned = clonePayrollRun({ source, now: 1_769_904_000 });
    expect(cloned.usedFinalSourceValues).toBe(true);
    expect(cloned.run.clonedFrom?.usedFinalSourceValues).toBe(true);
    expect(cloned.run.lineItems[0].amount).toBe(6_500_0000000n);
    expect(cloned.notices.some((n) => n.includes("final source values"))).toBe(true);
  });

  it("produces two independent lineage-tagged drafts when cloning the same run twice and round-trips through store serialization", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun(),
      approvals: [],
      auditLog: [],
    };
    const first = clonePayrollRun({ source, now: 1_769_904_000 });
    const second = clonePayrollRun({ source, now: 1_769_904_001 });

    expect(first.run.id).not.toBe(second.run.id);
    expect(first.run.instanceId).not.toBe(second.run.instanceId);
    expect(first.run.clonedFrom?.sourceRunId).toBe(source.run.id);
    expect(second.run.clonedFrom?.sourceRunId).toBe(source.run.id);

    let state = saveClonedPayrollDraft(EMPTY_PAYROLL_APPROVAL_STATE, first);
    state = saveClonedPayrollDraft(state, second);
    expect(state.runs).toHaveLength(2);

    const roundTripped = deserializePayrollApprovalState(
      serializePayrollApprovalState(state),
    );
    expect(roundTripped.runs).toHaveLength(2);
    expect(roundTripped.runs[0].run.clonedFrom?.sourceRunId).toBe(source.run.id);
    expect(roundTripped.runs[1].run.clonedFrom?.sourceRunId).toBe(source.run.id);
  });

  it("allows operator to override rolled-forward period dates before saving", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun(),
      approvals: [],
      auditLog: [],
    };
    const cloned = clonePayrollRun({
      source,
      periodOverride: { startDate: "2026-02-05", endDate: "2026-03-05", timeZone: "UTC" },
      now: 1_769_904_000,
    });
    expect(cloned.run.period).toEqual({
      startDate: "2026-02-05",
      endDate: "2026-03-05",
      timeZone: "UTC",
    });
    expect(cloned.run.lineItems[0].durationSeconds).toBe(28n * 86_400n);
  });

  it("binds cadence, period, clonedFrom, and flaggedEntries into the approval content hash", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun(),
      approvals: [],
      auditLog: [],
    };
    const cloned = clonePayrollRun({
      source,
      roster: [],
      now: 1_769_904_000,
    });
    const baseHash = hashPayrollRun(cloned.run);

    expect(
      hashPayrollRun({ ...cloned.run, cadence: "weekly" }),
    ).not.toBe(baseHash);
    expect(
      hashPayrollRun({
        ...cloned.run,
        period: { startDate: "2026-02-02", endDate: "2026-03-02", timeZone: "UTC" },
      }),
    ).not.toBe(baseHash);
    expect(
      hashPayrollRun({
        ...cloned.run,
        clonedFrom: { ...cloned.run.clonedFrom!, sourceRunId: "other-run" },
      }),
    ).not.toBe(baseHash);
    expect(
      hashPayrollRun({
        ...cloned.run,
        flaggedEntries: [],
      }),
    ).not.toBe(baseHash);
  });

  it("flags all entries and warns when cloning against an empty roster or empty source run", () => {
    const source: StoredPayrollRun = {
      run: makeSourceRun(),
      approvals: [],
      auditLog: [],
    };
    const withEmptyRoster = clonePayrollRun({
      source,
      roster: [],
      now: 1_769_904_000,
    });
    expect(withEmptyRoster.flaggedEntries).toHaveLength(2);
    expect(withEmptyRoster.flaggedEntries.every((f) => f.reason === "employee_removed")).toBe(true);
    expect(withEmptyRoster.notices.some((n) => n.toLowerCase().includes("empty"))).toBe(true);

    const emptySource: StoredPayrollRun = {
      run: makeSourceRun({ lineItems: [] }),
      approvals: [],
      auditLog: [],
    };
    const emptyClone = clonePayrollRun({
      source: emptySource,
      roster: [],
      now: 1_769_904_000,
    });
    expect(emptyClone.notices.some((n) => n.includes("no line items"))).toBe(true);
  });
});
