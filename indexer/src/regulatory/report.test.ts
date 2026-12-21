import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  generateRegulatoryReport,
  type GenerateRegulatoryReportInput,
  type ReportSourceEvent,
} from "./report.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = [
  path.resolve(here, "../../fixtures/regulatory"),
  path.resolve(process.cwd(), "fixtures/regulatory"),
  path.resolve(process.cwd(), "indexer/fixtures/regulatory"),
].find((p) => fs.existsSync(p))!;
const journal = JSON.parse(
  fs.readFileSync(path.join(fixtureDir, "journal.json"), "utf8"),
) as ReportSourceEvent[];
const goldenReport = fs.readFileSync(path.join(fixtureDir, "golden-report.json"), "utf8");
const goldenManifest = fs.readFileSync(path.join(fixtureDir, "golden-manifest.json"), "utf8");

function fixtureInput(overrides: Partial<GenerateRegulatoryReportInput> = {}): GenerateRegulatoryReportInput {
  return {
    fromLedger: 90,
    toLedger: 200,
    generatedAt: "2027-01-01T00:00:00.000Z",
    events: journal,
    coverage: {
      journalFloorLedger: 95,
      completeHistoryStartLedger: 95,
      indexedThroughLedger: 180,
      governanceIngestionStartLedger: 95,
    },
    analyticsBuckets: [
      {
        token: "CASSETA", funded: 10000000n, claimed: 2500000n, settled: 0n, refunded: 0n,
        streams_created: 1n, cancellations: 0n, withdrawals: 1n,
      },
      {
        token: "CASSETB", funded: 5000000n, claimed: 0n, settled: 1000000n, refunded: 4000000n,
        streams_created: 1n, cancellations: 1n, withdrawals: 0n,
      },
    ],
    ...overrides,
  };
}

describe("regulatory activity report (#806)", () => {
  it("matches the golden bundle and regenerates byte-identically", () => {
    const first = generateRegulatoryReport(fixtureInput());
    const second = generateRegulatoryReport(fixtureInput({ events: [...journal].reverse() }));
    assert.equal(first.reportJson, goldenReport);
    assert.equal(first.manifestJson, goldenManifest);
    assert.equal(second.reportJson, first.reportJson);
    assert.equal(second.manifestJson, first.manifestJson);
  });

  it("never sums across assets and keeps a delisted asset historically", () => {
    const { report } = generateRegulatoryReport(fixtureInput());
    const volumes = report["asset_volumes"] as Array<Record<string, unknown>>;
    assert.deepEqual(volumes.map((v) => v["asset"]), ["CASSETA", "CASSETB"]);
    const b = volumes[1]!;
    assert.equal(b["funded"], "5000000");
    assert.equal(b["settled"], "1000000");
    assert.equal(b["policy_events_in_period"], 1);
    assert.equal(JSON.stringify(report).includes("15000000"), false);
  });

  it("records freeze/governance events and coverage gaps in the manifest", () => {
    const { report, manifest } = generateRegulatoryReport(fixtureInput());
    const incidents = report["incident_events"] as Array<Record<string, unknown>>;
    assert.deepEqual(incidents.map((i) => i["frozen"]), [true, false]);
    const governance = report["governance_changes"] as Array<Record<string, unknown>>;
    assert.ok(governance.some((g) => g["name"] === "governance_action_executed"));
    const gaps = (manifest["coverage"] as Record<string, unknown>)["gaps"] as string[];
    assert.ok(gaps.some((g) => g.includes("[90, 94]")), gaps.join("; "));
    assert.ok(gaps.some((g) => g.includes("[181, 200]")), gaps.join("; "));
  });

  it("reconciles to analytics buckets and reports mismatches", () => {
    const matched = generateRegulatoryReport(fixtureInput());
    assert.equal((matched.report["reconciliation"] as Record<string, unknown>)["status"], "matched");
    const mismatched = generateRegulatoryReport(
      fixtureInput({
        analyticsBuckets: [
          {
            token: "CASSETA", funded: 999n, claimed: 2500000n, settled: 0n, refunded: 0n,
            streams_created: 1n, cancellations: 0n, withdrawals: 1n,
          },
        ],
      }),
    );
    const reconciliation = mismatched.report["reconciliation"] as Record<string, unknown>;
    assert.equal(reconciliation["status"], "mismatched");
    assert.ok((reconciliation["differences"] as unknown[]).length > 0);
  });

  it("handles an empty period", () => {
    const { report, manifest } = generateRegulatoryReport(
      fixtureInput({ events: [], analyticsBuckets: [] }),
    );
    assert.deepEqual(report["asset_volumes"], []);
    assert.equal((report["stream_counts"] as Record<string, unknown>)["events_total"], 0);
    assert.equal((manifest["counts"] as Record<string, unknown>)["events_in_range"], 0);
  });

  it("is aggregate-only by default; address detail needs the explicit flag", () => {
    const aggregate = generateRegulatoryReport(fixtureInput());
    assert.equal(aggregate.reportJson.includes("GSENDER"), false);
    assert.equal("address_activity" in aggregate.report, false);
    const detailed = generateRegulatoryReport(fixtureInput({ includeAddresses: true }));
    assert.equal(detailed.reportJson.includes("GSENDER"), true);
    assert.ok(JSON.stringify(detailed.manifest).includes("--include-addresses"));
  });

  it("values only from operator-supplied rates, labelled", () => {
    const { report } = generateRegulatoryReport(
      fixtureInput({
        valuations: [
          {
            asset: "CASSETA", currency: "USD", unitValue: "0.12", decimals: 7,
            source: "operator spreadsheet", asOf: "2026-12-31T00:00:00.000Z",
          },
        ],
      }),
    );
    const volumes = report["asset_volumes"] as Array<Record<string, unknown>>;
    const valuation = volumes[0]!["valuation"] as Record<string, unknown>;
    assert.equal(valuation["basis"], "operator_supplied");
    assert.equal((valuation["valued_totals"] as Record<string, unknown>)["funded"], "0.12");
    assert.equal("valuation" in volumes[1]!, false);
  });

  it("dedupes redelivered journal rows", () => {
    const { manifest } = generateRegulatoryReport(
      fixtureInput({ events: [...journal, journal[0]!] }),
    );
    assert.equal((manifest["counts"] as Record<string, unknown>)["duplicates_dropped"], 1);
    assert.equal((manifest["counts"] as Record<string, unknown>)["events_in_range"], journal.length);
  });
});
