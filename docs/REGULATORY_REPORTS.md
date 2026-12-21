# Periodic regulatory activity reports

Terms used in this doc: [indexer](./GLOSSARY.md), [stream](./GLOSSARY.md),
[ledger](./GLOSSARY.md). See also [PRIVACY.md](./PRIVACY.md),
[TAX_LOT_EXPORT.md](./TAX_LOT_EXPORT.md), and
[AUDIT_EXPORT.md](./AUDIT_EXPORT.md).

Operators can generate a periodic (monthly/quarterly) activity report from
indexed onchain events: stream counts, per-asset volumes, governance
changes, and incident/freeze events, as a versioned, reproducible bundle
(`report.json` + `manifest.json`). Report contents are operator-configured
templates over public onchain data; streampay does not determine which
regulator or filing applies, and filing/submitting is out of scope.

This is distinct from the scheduled operator period-summary reports (#872,
materialized analytics aggregates with signed download links) and from the
signed audit export (#803, record-level journal pages). The regulatory
report reads the event journal directly for a ledger range, never sums
amounts across assets, and carries coverage gaps and an analytics
reconciliation result in its manifest.

## Generate

```bash
cd indexer
npm run report:regulatory -- \
  --from-ledger 100000 --to-ledger 200000 \
  --out-dir ./reports/2026-12 \
  [--db ./data/indexer.db] \
  [--template template.json] \
  [--valuation valuation.json] \
  [--generated-at 2027-01-01T00:00:00.000Z] \
  [--include-addresses]
```

## Determinism and generation time

The bundle is a pure function of its inputs: journal events in range,
coverage facts, template, valuation, and the pinned generation time.
Wall-clock time is never embedded, so regenerating with the same inputs
is byte-identical (verified against golden files in
`indexer/fixtures/regulatory/`). `--generated-at` defaults to the
range-end ledger close time from the journal; an operator who wants a
wall-clock stamp pins it explicitly, and that stamp becomes part of the
bundle identity (`generated_at_basis: "operator_pinned_input"`). The
manifest also records the ledger range, data sources, template id/version,
coverage gaps, an input fingerprint, and the report SHA-256.

## Contents and rules

- **Per-asset volumes** in smallest token base units (decimal strings,
  BigInt sums): funded (deposits + top-ups), claimed (withdrawals),
  settled and refunded (cancellation payouts), plus created/cancelled/
  withdrawal/pause/resume counts. Amounts are **never summed across
  assets**. An asset delisted mid-period (policy event) is still reported
  historically, with `policy_events_in_period` marking the change.
- **Governance changes**: governance/policy/template/oracle events in
  range, with ledger, transaction hash, and contract id.
- **Incident events**: `contract_frozen_state_changed` freeze/unfreeze
  transitions in range.
- **Templates are versioned** (`id`, `version`, `sections`); the built-in
  template is `streampay.periodic-activity` `1.0.0`. Unknown sections are
  rejected rather than silently dropped.
- **Valuation** is computed only from an operator-supplied valuation file
  (asset, currency, unit value per whole token, decimals, source, as-of)
  and labelled `basis: "operator_supplied"`, mirroring
  [TAX_LOT_EXPORT.md](./TAX_LOT_EXPORT.md). Nothing is fetched or inferred.
- **Coverage gaps** (range before certified history, past the
  indexed-through ledger, before governance ingestion began, or stream
  events that cannot be attributed to an asset) appear in both the report
  `known_gaps` and the manifest `coverage.gaps`.
- **Reconciliation**: per-asset totals are compared with
  `analytics_accrual_buckets` over the range's close-time span. Bucket
  boundaries are time-based, so a ledger range cutting a bucket can
  legitimately differ; the result (`matched` / `mismatched` with
  differences / `not_provided`) is recorded, never hidden.
- An **empty period** produces a valid bundle with zero counts.

## Privacy

Aggregates by default, per [PRIVACY.md](./PRIVACY.md): no sender or
recipient addresses appear in the report or manifest. Address-level
activity is included only behind the explicit `--include-addresses`
operator flag, which prints a warning and records the same warning in
both files. Treat such a bundle as sensitive financial data.
