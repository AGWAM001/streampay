/**
 * Operator CLI for periodic regulatory activity reports (issue #806).
 *
 * Usage:
 *   npm run report:regulatory -- --from-ledger 100 --to-ledger 200 --out-dir ./reports/2026-12
 *     [--db ./data/indexer.db] [--template template.json] [--valuation valuation.json]
 *     [--generated-at 2027-01-01T00:00:00.000Z] [--include-addresses]
 *
 * Writes report.json + manifest.json. Regenerating with the same inputs
 * is byte-identical: --generated-at defaults to the range-end ledger
 * close time from the journal, never the wall clock.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import Database from "better-sqlite3";

import {
  generateRegulatoryReport,
  type AnalyticsBucketTotals,
  type OperatorValuation,
  type ReportSourceEvent,
  type ReportTemplate,
} from "./report.js";

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--include-addresses") args["includeAddresses"] = true;
    else if (arg.startsWith("--") && argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
      args[arg.slice(2)] = argv[++i]!;
    } else throw new Error(`unknown or incomplete argument ${JSON.stringify(arg)}`);
  }
  const int = (name: string): number => {
    const value = Number(args[name]);
    if (!Number.isSafeInteger(value)) throw new Error(`--${name} is required and must be an integer`);
    return value;
  };
  return {
    dbPath: String(args["db"] ?? process.env.DATABASE_PATH ?? "./data/indexer.db"),
    fromLedger: int("from-ledger"),
    toLedger: int("to-ledger"),
    outDir: String(args["out-dir"] ?? ""),
    templatePath: args["template"] ? String(args["template"]) : undefined,
    valuationPath: args["valuation"] ? String(args["valuation"]) : undefined,
    generatedAt: args["generated-at"] ? String(args["generated-at"]) : undefined,
    includeAddresses: args["includeAddresses"] === true,
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.outDir) throw new Error("--out-dir is required");
  if (args.includeAddresses) {
    console.error(
      "WARNING: --include-addresses adds address-level detail to the report bundle. " +
        "Aggregates are the default per docs/PRIVACY.md; treat the output as sensitive financial data.",
    );
  }
  const db = new Database(args.dbPath, { readonly: true });
  try {
    const rows = db
      .prepare(
        `SELECT id, name, ledger, ledger_closed_at, tx_hash, contract_id, stream_id, payload
         FROM events WHERE ledger >= ? AND ledger <= ? ORDER BY ledger ASC, id ASC`,
      )
      .all(args.fromLedger, args.toLedger) as Array<Record<string, unknown>>;
    const events: ReportSourceEvent[] = rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      ledger: Number(row.ledger),
      ledgerClosedAt: String(row.ledger_closed_at),
      txHash: row.tx_hash === null ? null : String(row.tx_hash),
      contractId: row.contract_id === null ? null : String(row.contract_id),
      streamId: row.stream_id === null ? null : String(row.stream_id),
      data: JSON.parse(String(row.payload)) as Record<string, unknown>,
    }));
    const stateInt = (key: string): number | null => {
      const row = db.prepare("SELECT value FROM indexer_state WHERE key = ?").get(key) as
        | { value: string }
        | undefined;
      const value = row === undefined ? NaN : Number(row.value);
      return Number.isInteger(value) && value >= 0 ? value : null;
    };
    const floor = db.prepare("SELECT MIN(ledger) AS floor FROM events").get() as { floor: number | null };
    const knownStreamTokens: Record<string, string> = {};
    for (const row of db
      .prepare("SELECT stream_id, token FROM streams WHERE token IS NOT NULL")
      .all() as Array<{ stream_id: string; token: string }>) {
      knownStreamTokens[row.stream_id] = row.token;
    }
    // Analytics buckets are time-bucketed; reconcile over the journal
    // range's close-time span when the table exists.
    let analyticsBuckets: AnalyticsBucketTotals[] | undefined;
    const hasBuckets = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='analytics_accrual_buckets'")
      .get();
    if (hasBuckets && events.length > 0) {
      const fromMs = Date.parse(events[0]!.ledgerClosedAt);
      const toMs = Date.parse(events[events.length - 1]!.ledgerClosedAt);
      analyticsBuckets = (
        db
          .prepare(
            `SELECT token, funded, claimed, settled, refunded, streams_created, cancellations, withdrawals
             FROM analytics_accrual_buckets WHERE bucket_start_ms >= ? AND bucket_start_ms <= ?`,
          )
          .all(fromMs, toMs) as Array<Record<string, unknown>>
      ).map((row) => ({
        token: String(row.token),
        funded: BigInt(String(row.funded)),
        claimed: BigInt(String(row.claimed)),
        settled: BigInt(String(row.settled)),
        refunded: BigInt(String(row.refunded)),
        streams_created: BigInt(String(row.streams_created)),
        cancellations: BigInt(String(row.cancellations)),
        withdrawals: BigInt(String(row.withdrawals)),
      }));
    }
    const template = args.templatePath
      ? (JSON.parse(fs.readFileSync(args.templatePath, "utf8")) as ReportTemplate)
      : undefined;
    const valuations = args.valuationPath
      ? (JSON.parse(fs.readFileSync(args.valuationPath, "utf8")) as OperatorValuation[])
      : undefined;
    const generatedAt =
      args.generatedAt ?? events[events.length - 1]?.ledgerClosedAt ?? new Date(0).toISOString();
    const bundle = generateRegulatoryReport({
      fromLedger: args.fromLedger,
      toLedger: args.toLedger,
      generatedAt,
      events,
      coverage: {
        journalFloorLedger: floor.floor,
        completeHistoryStartLedger: stateInt("complete_event_history_start_ledger"),
        indexedThroughLedger: stateInt("lastLedger"),
        governanceIngestionStartLedger:
          stateInt("governance_coverage_through_ledger") === null
            ? null
            : stateInt("governance_ingestion_start_ledger"),
      },
      template,
      knownStreamTokens,
      valuations,
      includeAddresses: args.includeAddresses,
      analyticsBuckets,
    });
    fs.mkdirSync(args.outDir, { recursive: true });
    fs.writeFileSync(path.join(args.outDir, "report.json"), bundle.reportJson);
    fs.writeFileSync(path.join(args.outDir, "manifest.json"), bundle.manifestJson);
    console.log(bundle.manifestJson);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error("Regulatory report failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
