# Auditable historical accrual statements

Issue #829. An auditor-grade, point-in-time accrual statement for one
address (sender or recipient) over a period, with every figure traceable to
journal rows and a signed, tamper-evident export bundle (`statement.json`,
`detail.csv`, and a manifest with SHA-256 per file) that a third party can
verify offline against a pinned operator public key — no indexer, no UI, no
network.

## 1. API

```
GET /api/analytics/statements/:address?from_ms=<ms>&to_ms=<ms>&token=<optional>&stream_id=<optional>&format=json
```

| Parameter | Required | Meaning |
|---|---|---|
| `address` (path) | yes | Stellar address (`G...`, `C...` or `B...`), the statement subject |
| `from_ms` | yes | Period opening boundary in Unix milliseconds (inclusive) |
| `to_ms` | yes | Period closing boundary in Unix milliseconds; `from_ms <= to_ms` |
| `token` | no | Restrict to one token contract id |
| `stream_id` | no | Restrict to one stream; must be associated with `address` |
| `format` | no | `json` (default: signed bundle), `statement` (statement JSON), `csv` (detail CSV), `manifest` (signed manifest only) |

The route sits under `/api/analytics/*` and therefore requires the analytics
credential: `Authorization: Bearer <ANALYTICS_API_TOKEN>` when configured, or
a scoped API key with `analytics:read`. When scoped API keys are enabled
(#811), a tenant key may read only addresses its tenant owns
(`STATEMENT_ADDRESS_TENANTS=address=tenant,...` or the `addressOwners` map);
operator:admin keys may read any address. A stream filter that names a stream
the address is not a party to answers `403` (`stream_not_authorised`), so the
route cannot be used to probe another tenant's stream.

The bundle is not stored server-side. Signing uses `STATEMENT_SIGNER_SECRET`
(Stellar secret key `S...`), falling back to `AUDIT_SIGNER_SECRET` and then
`CHECKPOINT_SIGNER_SECRET`; with none set the route answers `503`. Publish the
public key where verifiers already look and have them pin it out of band.

## 2. Accounting definitions

Statements are computed from the transactional outbox journal — the same
event-ordered source the materialized analytics fold reads
([`ANALYTICS.md`](./ANALYTICS.md)) — using the fold's stream state machine and
`accruedAt` schedule math. Per stream and per token:

- `accrued` — cumulative accrual earned by the stream's recipient up to a
  wall-clock boundary. Pause/resume and accepted rate-change schedules are
  replayed as piecewise segments and honoured at the exact boundary second.
  A top-up that reprices the window, or a retroactive schedule edit, is
  corrected at the journal row where it took effect.
- `claimed` — cumulative recipient withdrawals (`withdrawn`).
- `settled` — cumulative recipient payout on cancellation
  (`stream_cancelled.recipient_amount`).
- `refunded` — cumulative return to the sender / refund target: cancellation
  remainder (`stream_cancelled.sender_amount`) plus negative
  `rate_change_accepted` adjustments.
- `remaining` — `accrued - claimed - settled` (earned but not yet paid).

Balance boundaries: `opening` is the state at `from_ms` after all journal
rows with `ledger_closed_at <= from_ms`; `closing` is the state at `to_ms`
after all rows with `ledger_closed_at <= to_ms`. `movement` covers
`(from_ms, to_ms]`. For every figure and every stream, token total and grand
total, the code asserts:

```
opening + movement == closing
remaining movement == accrued movement - claimed movement - settled movement
```

The same assertions run again in the offline verifier, so a bundle whose
figures do not reconcile fails even if re-signed.

Scope and provenance:

- Only streams where the subject address appears as sender, recipient,
  previous owner, new owner, sender transfer party, refund target or
  withdrawal recipient are included. Counterparty addresses and unrelated
  streams are never included in the bundle.
- Every included stream lists `event_refs` with journal `seq`, `ledger`,
  `event_id`, event `name`, `ledger_closed_at`, whether the event falls in
  the movement period, and the flow effects (`claimed` / `settled` /
  `refunded`) that the event contributed. Accrual is derived from the
  schedule events in that same list using the fold rules.
- Retracted/reorg journal rows are excluded by the journal feed (the fold
  never sees them). The statement and signed manifest carry an explicit
  `retractions` note and the list of excluded rows (`seq`, `ledger`,
  `event_id`, `retracted_at`, `retract_reason`), so exclusion is stated, never
  silent.
- `batch_summary` events (`batch_withdraw_summary`, `streams_created`) carry
  no per-stream money and are never priced, matching the fold rules.

## 3. Export bundle and determinism

`format=json` returns:

```json
{
  "manifest": {
    "schema": "streampay.accrual-statement/v1",
    "schema_version": 1,
    "subject": { "address": "G..." },
    "period": { "from_ms": 0, "to_ms": 0 },
    "filters": { "token": null, "stream_id": null },
    "as_of": { "seq": 0, "ledger": 0, "ledger_closed_at": "..." },
    "counts": { "streams": 0, "tokens": 0, "events_referenced": 0, "retracted_events_excluded": 0 },
    "retraction_note": "...",
    "files": [
      { "path": "statement.json", "sha256": "...", "bytes": 0 },
      { "path": "detail.csv", "sha256": "...", "bytes": 0 }
    ],
    "signer_public_key": "G...",
    "signature": "base64..."
  },
  "files": {
    "statement.json": "<canonical JSON text>",
    "detail.csv": "<CSV text>"
  }
}
```

- `statement.json` is canonical JSON (recursively sorted keys) of the full
  statement: subject, period, filters, as-of seq/ledger, per-stream
  opening/movement/closing, event references, token totals, grand totals
  and retraction note.
- `detail.csv` has one row per stream with all opening/movement/closing
  figures, roles, and semicolon-joined event references. Cells that start
  with spreadsheet formula characters are prefixed with `'`.
- The manifest records the SHA-256 and byte length of each file, the schema
  version, the as-of journal seq/ledger, counts, and the retraction note. The
  Ed25519 signature covers the domain-separated SHA-256 digest of the whole
  manifest (all fields except `signature`).
- Generation is deterministic: journal `seq` is the only ordering key, the
  as-of tip is captured before reading, no wall-clock field is emitted,
  streams sort by `(token, numeric stream_id)`, events by `seq`, and
  serialization is canonical JSON. The same journal and period produce a
  byte-identical bundle, including the signature.

Very long periods and many streams are streamed: the journal is read in
bounded batches twice (first pass finds the subject's stream ids, second pass
folds only those streams and clears the fold's aggregate maps after every
row), so memory is bounded by the subject's streams and one batch, not by
period length or unrelated traffic.

## 4. Verify offline

```sh
cd indexer
npm run statement:verify -- bundle.json --pubkey G...OPERATOR_KEY
npm run statement:verify -- --dir /path/to/export --pubkey G...OPERATOR_KEY
```

A directory export contains `manifest.json` plus the files the manifest names
(`statement.json`, `detail.csv`). `--pubkey` is required: without the key
pinned out of band, a forged bundle verifies against the key named in its own
manifest. The only escape is an explicit `--allow-unpinned`, which checks
internal consistency only, prints a loud warning, never prints `OK`, and exits
`3`. Malformed input fails with a named error and non-zero exit, never a stack
trace.

Exit status `0` means:

1. the manifest signature verifies against the pinned key (and the manifest's
   signer key equals the pinned key);
2. every file listed in the manifest is present, its SHA-256 and byte length
   match the manifest, and no file rides along outside the manifest;
3. `statement.json` is valid, matches the manifest's subject, period,
   filters, as-of ledger and retraction note, and every per-stream, per-token
   and grand-total reconciliation holds;
4. the detail CSV has the statement detail header.

Tampering any file, figure, count, retraction note or manifest field names its
failure and exits `1`: a modified file changes its hash, a modified manifest
breaks the signature, a re-signed inconsistent statement fails reconciliation,
and a bundle signed by another key fails the pinned-key check.

What verification does not prove: that the indexer observed every onchain
event. The journal references (`seq`, `ledger`, `event_id`, event name) are
the auditor's tie-back to Soroban RPC `getEvents`; an auditor can re-derive
any referenced event from the chain independently.

## 5. How this differs from tax-lot export (#600), time-travel (#577), and accrual curves (#114)

- **Tax-lot export** ([`TAX_LOT_EXPORT.md`](./TAX_LOT_EXPORT.md)) runs in the
  browser, reconstructs acquisition lots per withdrawal for FIFO/average cost
  basis with user-supplied fiat valuation, and blocks on segmented schedules
  or top-ups. It produces versioned CSV/JSON tax-lot components; it is not
  signed, not period-statement based, and makes no provenance claims. This
  feature is an indexer-side, period-based accrual statement with per-stream
  opening/movement/closing reconciliation, full journal provenance, and a
  signed bundle verifiable offline. It does not replace tax-lot export and
  offers no tax advice, filing formats or fiat valuation.
- **Time-travel (#577)** reconstructs the mutable `streams` projection at a
  ledger with Merkle inclusion proofs. Statements are about accrual and cash
  movements over a time period, use the analytics fold schedule rules, and
  export an offline-verifiable signed bundle; #829 does not change #577.
- **Accrual time-series API (#114)** samples one stream's accrual curve on
  the fly. Statements aggregate an address's streams/tokens over a period
  with opening/closing balances, claims, refunds and retractions, and adds
  tamper evidence.
