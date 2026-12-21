/**
 * Periodic regulatory activity reports (issue #806).
 *
 * A reproducible, operator-configured bundle over the indexer's event
 * journal: stream counts, per-asset volumes, governance changes and
 * incident/freeze events for a ledger range. Streampay does not determine
 * which regulator or filing applies; contents are templates over public
 * onchain data.
 *
 * Determinism design: the bundle is a pure function of its inputs —
 * the journal events in range, coverage facts, template, valuation and
 * the operator-pinned `generatedAt`. Wall-clock time is never read here,
 * so regenerating with the same inputs is byte-identical. `generatedAt`
 * is therefore an input (the CLI defaults it to the range-end ledger
 * close time, not "now"), and the manifest records it as the pinned
 * generation/as-of time. An operator who wants a wall-clock stamp pins
 * it explicitly; that stamp then becomes part of the bundle identity.
 *
 * Privacy (docs/PRIVACY.md): aggregates by default. Address-level detail
 * is included only when the operator explicitly sets `includeAddresses`,
 * and the bundle then carries a warning in both report and manifest.
 *
 * Amounts are smallest token base units as decimal strings, summed with
 * BigInt, and never summed across assets. Valuation is computed only
 * from operator-supplied rates and is labelled as such.
 */

import { createHash } from "node:crypto";

import { auditCategory } from "../audit/audit-export.js";
import { canonicalizeJson } from "../webhooks/hmac.js";

export const REGULATORY_REPORT_SCHEMA = "streampay.regulatory-activity-report/v1" as const;
export const REGULATORY_MANIFEST_SCHEMA = "streampay.regulatory-activity-manifest/v1" as const;

export const REPORT_SECTIONS = [
  "stream_counts",
  "asset_volumes",
  "governance_changes",
  "incident_events",
  "address_activity",
] as const;
export type ReportSection = (typeof REPORT_SECTIONS)[number];

export interface ReportTemplate {
  id: string;
  version: string;
  sections: ReportSection[];
}

export const DEFAULT_TEMPLATE: ReportTemplate = {
  id: "streampay.periodic-activity",
  version: "1.0.0",
  sections: ["stream_counts", "asset_volumes", "governance_changes", "incident_events"],
};

/** One journal row, as read from the event store. */
export interface ReportSourceEvent {
  id: string;
  name: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string | null;
  contractId: string | null;
  streamId: string | null;
  data: Record<string, unknown>;
}

export interface ReportCoverage {
  journalFloorLedger: number | null;
  completeHistoryStartLedger: number | null;
  indexedThroughLedger: number | null;
  governanceIngestionStartLedger: number | null;
}

/** Operator-supplied valuation for one asset. Never fetched or inferred. */
export interface OperatorValuation {
  asset: string;
  currency: string;
  /** Value of one whole token, decimal string, e.g. "0.12". */
  unitValue: string;
  /** Token decimals; required to compute valued totals. */
  decimals?: number;
  source: string;
  asOf: string;
}

/** Analytics accrual-bucket totals for the same range, for reconciliation. */
export interface AnalyticsBucketTotals {
  token: string;
  funded: bigint;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
  streams_created: bigint;
  cancellations: bigint;
  withdrawals: bigint;
}

export interface GenerateRegulatoryReportInput {
  fromLedger: number;
  toLedger: number;
  /** Operator-pinned generation/as-of time (ISO). Part of bundle identity. */
  generatedAt: string;
  events: ReportSourceEvent[];
  coverage: ReportCoverage;
  template?: ReportTemplate;
  /** Stream id -> token, for streams created before the range. */
  knownStreamTokens?: Record<string, string>;
  valuations?: OperatorValuation[];
  includeAddresses?: boolean;
  analyticsBuckets?: AnalyticsBucketTotals[];
  dataSources?: string[];
}

interface AssetAgg {
  asset: string;
  streamsCreated: bigint;
  cancellations: bigint;
  withdrawals: bigint;
  pauses: bigint;
  resumes: bigint;
  funded: bigint;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
  policyEvents: number;
}

const ADDRESS_WARNING =
  "address-level detail included at explicit operator request (--include-addresses); " +
  "treat this bundle as sensitive financial data";

function bigintOf(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Stable pretty JSON: sorted keys, 2-space indent, trailing newline. */
export function stableStringify(value: unknown): string {
  const sort = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sort);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(node as Record<string, unknown>).sort()) {
        out[key] = sort((node as Record<string, unknown>)[key]);
      }
      return out;
    }
    return node;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Exact decimal multiplication: baseUnits / 10^decimals * unitValue. */
function valuedAmount(baseUnits: bigint, decimals: number, unitValue: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(unitValue.trim());
  if (!match) throw new Error(`invalid operator unit value ${JSON.stringify(unitValue)}`);
  const frac = match[2] ?? "";
  const scaled = BigInt(match[1] + frac);
  const numerator = baseUnits * scaled;
  const denominator = 10n ** BigInt(decimals + frac.length);
  const whole = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return whole.toString();
  const digits = denominator.toString().length - 1;
  const fracOut = remainder.toString().padStart(digits, "0").replace(/0+$/, "");
  return `${whole}.${fracOut}`;
}

function coverageGaps(input: GenerateRegulatoryReportInput): string[] {
  const gaps: string[] = [];
  const { fromLedger, toLedger, coverage } = input;
  const certifiedFrom = coverage.completeHistoryStartLedger ?? coverage.journalFloorLedger;
  if (certifiedFrom === null) {
    gaps.push("journal is empty: no coverage can be certified for this range");
  } else if (fromLedger < certifiedFrom) {
    gaps.push(
      `coverage gap: range starts at ledger ${fromLedger}, before certified history start ` +
        `${certifiedFrom}; events in [${fromLedger}, ${certifiedFrom - 1}] may be missing`,
    );
  }
  if (coverage.indexedThroughLedger === null) {
    gaps.push("coverage unverified: no indexed-through ledger is recorded for the range end");
  } else if (toLedger > coverage.indexedThroughLedger) {
    gaps.push(
      `coverage gap: range ends at ledger ${toLedger}, past indexed-through ledger ` +
        `${coverage.indexedThroughLedger}; events in [${coverage.indexedThroughLedger + 1}, ${toLedger}] are not yet indexed`,
    );
  }
  if (coverage.governanceIngestionStartLedger === null) {
    gaps.push(
      "governance coverage unverified: no governance-ingestion start ledger is recorded; " +
        "governance/policy/template/oracle events may be missing from this range",
    );
  } else if (fromLedger < coverage.governanceIngestionStartLedger) {
    gaps.push(
      `governance coverage gap: range starts at ledger ${fromLedger}, before governance ingestion ` +
        `began at ledger ${coverage.governanceIngestionStartLedger}; governance events in ` +
        `[${fromLedger}, ${coverage.governanceIngestionStartLedger - 1}] may be missing`,
    );
  }
  return gaps;
}

export interface RegulatoryBundle {
  report: Record<string, unknown>;
  manifest: Record<string, unknown>;
  reportJson: string;
  manifestJson: string;
}

export function generateRegulatoryReport(input: GenerateRegulatoryReportInput): RegulatoryBundle {
  const { fromLedger, toLedger, generatedAt } = input;
  if (!Number.isSafeInteger(fromLedger) || !Number.isSafeInteger(toLedger) || toLedger < fromLedger) {
    throw new Error("toLedger must be >= fromLedger");
  }
  if (Number.isNaN(Date.parse(generatedAt))) throw new Error("generatedAt must be an ISO timestamp");
  const template = input.template ?? DEFAULT_TEMPLATE;
  for (const section of template.sections) {
    if (!REPORT_SECTIONS.includes(section)) throw new Error(`unknown report section ${JSON.stringify(section)}`);
  }
  const includeAddresses = input.includeAddresses === true;
  const sections = new Set(template.sections);
  if (includeAddresses) sections.add("address_activity");

  // Deterministic order; dedupe redelivered journal rows by id.
  const sorted = [...input.events]
    .filter((e) => e.ledger >= fromLedger && e.ledger <= toLedger)
    .sort((a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seen = new Set<string>();
  const events: ReportSourceEvent[] = [];
  let duplicatesDropped = 0;
  for (const event of sorted) {
    if (seen.has(event.id)) {
      duplicatesDropped += 1;
      continue;
    }
    seen.add(event.id);
    events.push(event);
  }

  const streamTokens = new Map<string, string>(Object.entries(input.knownStreamTokens ?? {}));
  for (const event of events) {
    if (event.name === "stream_created") {
      const token = textOf(event.data["token"]) ?? textOf(event.data["asset"]);
      const streamId = event.streamId ?? textOf(event.data["stream_id"]);
      if (token && streamId) streamTokens.set(streamId, token);
    }
  }

  const assets = new Map<string, AssetAgg>();
  const assetAgg = (asset: string): AssetAgg => {
    let agg = assets.get(asset);
    if (!agg) {
      agg = {
        asset, streamsCreated: 0n, cancellations: 0n, withdrawals: 0n, pauses: 0n,
        resumes: 0n, funded: 0n, claimed: 0n, settled: 0n, refunded: 0n, policyEvents: 0,
      };
      assets.set(asset, agg);
    }
    return agg;
  };
  const counts = {
    events_total: events.length,
    streams_created: 0, streams_cancelled: 0, withdrawals: 0,
    streams_paused: 0, streams_resumed: 0, governance_events: 0, incident_events: 0,
  };
  const governance: Array<Record<string, unknown>> = [];
  const incidents: Array<Record<string, unknown>> = [];
  const addressActivity = new Map<string, { address: string; asset: string; role: string; funded: bigint; claimed: bigint; settled: bigint; refunded: bigint; events: number }>();
  let unknownAssetEvents = 0;

  const tokenFor = (event: ReportSourceEvent): string => {
    const direct = textOf(event.data["token"]) ?? textOf(event.data["asset"]);
    if (direct) return direct;
    const streamId = event.streamId ?? textOf(event.data["stream_id"]);
    const known = streamId ? streamTokens.get(streamId) : undefined;
    if (known) return known;
    unknownAssetEvents += 1;
    return "unknown";
  };
  const recordAddress = (address: string | null, asset: string, role: string, field: "funded" | "claimed" | "settled" | "refunded", amount: bigint) => {
    if (!includeAddresses || !address) return;
    const key = `${address}|${asset}|${role}`;
    let row = addressActivity.get(key);
    if (!row) {
      row = { address, asset, role, funded: 0n, claimed: 0n, settled: 0n, refunded: 0n, events: 0 };
      addressActivity.set(key, row);
    }
    row[field] += amount;
    row.events += 1;
  };

  for (const event of events) {
    const category = auditCategory(event.name);
    if (event.name === "contract_frozen_state_changed") {
      counts.incident_events += 1;
      incidents.push({
        name: event.name, ledger: event.ledger, ledger_closed_at: event.ledgerClosedAt,
        tx_hash: event.txHash, contract_id: event.contractId,
        frozen: event.data["frozen"] === true,
      });
    }
    if (category !== "stream" && category !== "other") {
      counts.governance_events += 1;
      const entry: Record<string, unknown> = {
        name: event.name, category, ledger: event.ledger,
        ledger_closed_at: event.ledgerClosedAt, tx_hash: event.txHash,
        contract_id: event.contractId,
      };
      // Asset referenced by a policy event stays reported historically even
      // if delisted mid-period; mark it rather than dropping the asset.
      const referenced = textOf(event.data["token"]) ?? textOf(event.data["asset"]);
      if (referenced) {
        entry["asset"] = referenced;
        assetAgg(referenced).policyEvents += 1;
      }
      governance.push(entry);
      continue;
    }
    switch (event.name) {
      case "stream_created": {
        const asset = tokenFor(event);
        const deposit = bigintOf(event.data["deposit"]) ?? 0n;
        const agg = assetAgg(asset);
        agg.streamsCreated += 1n;
        agg.funded += deposit;
        counts.streams_created += 1;
        recordAddress(textOf(event.data["sender"]), asset, "sender", "funded", deposit);
        break;
      }
      case "stream_topped_up": {
        const asset = tokenFor(event);
        const amount = bigintOf(event.data["amount"]) ?? 0n;
        assetAgg(asset).funded += amount;
        recordAddress(textOf(event.data["sender"]), asset, "sender", "funded", amount);
        break;
      }
      case "withdrawn": {
        const asset = tokenFor(event);
        const amount = bigintOf(event.data["amount"]) ?? 0n;
        const agg = assetAgg(asset);
        agg.withdrawals += 1n;
        agg.claimed += amount;
        counts.withdrawals += 1;
        recordAddress(textOf(event.data["recipient"]), asset, "recipient", "claimed", amount);
        break;
      }
      case "stream_cancelled": {
        const asset = tokenFor(event);
        const recipientAmount = bigintOf(event.data["recipient_amount"]) ?? 0n;
        const senderAmount = bigintOf(event.data["sender_amount"]) ?? 0n;
        const agg = assetAgg(asset);
        agg.cancellations += 1n;
        agg.settled += recipientAmount;
        agg.refunded += senderAmount;
        counts.streams_cancelled += 1;
        recordAddress(textOf(event.data["recipient"]), asset, "recipient", "settled", recipientAmount);
        recordAddress(textOf(event.data["sender"]), asset, "sender", "refunded", senderAmount);
        break;
      }
      case "stream_paused":
        counts.streams_paused += 1;
        assetAgg(tokenFor(event)).pauses += 1n;
        break;
      case "stream_resumed":
        counts.streams_resumed += 1;
        assetAgg(tokenFor(event)).resumes += 1n;
        break;
      default:
        break;
    }
  }

  const valuations = new Map((input.valuations ?? []).map((v) => [v.asset, v]));
  const assetVolumes = [...assets.values()]
    .sort((a, b) => (a.asset < b.asset ? -1 : 1))
    .map((agg) => {
      const row: Record<string, unknown> = {
        asset: agg.asset,
        streams_created: agg.streamsCreated.toString(),
        cancellations: agg.cancellations.toString(),
        withdrawals: agg.withdrawals.toString(),
        pauses: agg.pauses.toString(),
        resumes: agg.resumes.toString(),
        funded: agg.funded.toString(),
        claimed: agg.claimed.toString(),
        settled: agg.settled.toString(),
        refunded: agg.refunded.toString(),
        policy_events_in_period: agg.policyEvents,
      };
      const valuation = valuations.get(agg.asset);
      if (valuation) {
        row["valuation"] = {
          basis: "operator_supplied",
          currency: valuation.currency,
          unit_value: valuation.unitValue,
          source: valuation.source,
          as_of: valuation.asOf,
          ...(valuation.decimals === undefined
            ? { valued_totals: null, note: "decimals not supplied; valued totals not computed" }
            : {
                valued_totals: {
                  funded: valuedAmount(agg.funded, valuation.decimals, valuation.unitValue),
                  claimed: valuedAmount(agg.claimed, valuation.decimals, valuation.unitValue),
                  settled: valuedAmount(agg.settled, valuation.decimals, valuation.unitValue),
                  refunded: valuedAmount(agg.refunded, valuation.decimals, valuation.unitValue),
                },
              }),
        };
      }
      return row;
    });

  // Reconciliation against analytics accrual buckets for the same range.
  // Bucket boundaries are time-based, so a ledger range that cuts a bucket
  // can legitimately differ; differences are reported, never hidden.
  let reconciliation: Record<string, unknown>;
  if (!input.analyticsBuckets) {
    reconciliation = { status: "not_provided", note: "no analytics bucket totals supplied for this range" };
  } else {
    const bucketByAsset = new Map<string, AnalyticsBucketTotals>();
    for (const row of input.analyticsBuckets) {
      const existing = bucketByAsset.get(row.token);
      if (!existing) bucketByAsset.set(row.token, { ...row });
      else {
        existing.funded += row.funded; existing.claimed += row.claimed;
        existing.settled += row.settled; existing.refunded += row.refunded;
        existing.streams_created += row.streams_created;
        existing.cancellations += row.cancellations; existing.withdrawals += row.withdrawals;
      }
    }
    const differences: Array<Record<string, string>> = [];
    const fields = ["funded", "claimed", "settled", "refunded"] as const;
    for (const agg of assets.values()) {
      if (agg.asset === "unknown") continue;
      const bucket = bucketByAsset.get(agg.asset);
      for (const field of fields) {
        const analyticsValue = bucket ? bucket[field] : 0n;
        if (agg[field] !== analyticsValue) {
          differences.push({ asset: agg.asset, field, report: agg[field].toString(), analytics: analyticsValue.toString() });
        }
      }
    }
    reconciliation = {
      status: differences.length === 0 ? "matched" : "mismatched",
      source: "analytics_accrual_buckets",
      differences,
    };
  }

  const gaps = coverageGaps(input);
  if (unknownAssetEvents > 0) {
    gaps.push(`${unknownAssetEvents} stream event(s) could not be attributed to an asset and are reported under asset "unknown"`);
  }
  const periodStart = events[0]?.ledgerClosedAt ?? null;
  const periodEnd = events[events.length - 1]?.ledgerClosedAt ?? null;

  const report: Record<string, unknown> = {
    schema: REGULATORY_REPORT_SCHEMA,
    template: { id: template.id, version: template.version, sections: [...sections].sort() },
    ledger_range: { from_ledger: fromLedger, to_ledger: toLedger },
    period: { first_event_closed_at: periodStart, last_event_closed_at: periodEnd },
    generated_at: generatedAt,
    generated_at_basis: "operator_pinned_input",
    data_sources: input.dataSources ?? ["indexer event journal (events table)"],
    known_gaps: gaps,
    ...(includeAddresses ? { warnings: [ADDRESS_WARNING] } : {}),
    ...(sections.has("stream_counts") ? { stream_counts: counts } : {}),
    ...(sections.has("asset_volumes") ? { asset_volumes: assetVolumes } : {}),
    ...(sections.has("governance_changes") ? { governance_changes: governance } : {}),
    ...(sections.has("incident_events") ? { incident_events: incidents } : {}),
    ...(sections.has("address_activity")
      ? {
          address_activity: [...addressActivity.values()]
            .sort((a, b) => `${a.address}|${a.asset}|${a.role}`.localeCompare(`${b.address}|${b.asset}|${b.role}`))
            .map((row) => ({
              address: row.address, asset: row.asset, role: row.role, events: row.events,
              funded: row.funded.toString(), claimed: row.claimed.toString(),
              settled: row.settled.toString(), refunded: row.refunded.toString(),
            })),
        }
      : {}),
    reconciliation,
  };

  const reportJson = stableStringify(report);
  const manifest: Record<string, unknown> = {
    schema: REGULATORY_MANIFEST_SCHEMA,
    template: { id: template.id, version: template.version },
    ledger_range: { from_ledger: fromLedger, to_ledger: toLedger },
    generated_at: generatedAt,
    generated_at_basis: "operator_pinned_input",
    data_sources: report["data_sources"],
    coverage: {
      journal_floor_ledger: input.coverage.journalFloorLedger,
      complete_history_start_ledger: input.coverage.completeHistoryStartLedger,
      indexed_through_ledger: input.coverage.indexedThroughLedger,
      governance_ingestion_start_ledger: input.coverage.governanceIngestionStartLedger,
      gaps,
    },
    counts: { events_in_range: events.length, duplicates_dropped: duplicatesDropped },
    include_addresses: includeAddresses,
    ...(includeAddresses ? { warnings: [ADDRESS_WARNING] } : {}),
    input_fingerprint_sha256: sha256(canonicalizeJson(events.map((e) => [e.id, e.name, e.ledger, e.data]))),
    report_sha256: sha256(reportJson),
    reconciliation_status: reconciliation["status"],
  };
  return { report, manifest, reportJson, manifestJson: stableStringify(manifest) };
}
