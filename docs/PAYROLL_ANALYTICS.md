# Payroll Analytics

The payroll analytics layer turns indexed stream facts into sender-scoped pay
runs, cost centres, run summaries, cost-centre breakdowns, and
forecast-vs-actual reports. It reads one deterministic fact fold over the
indexer outbox journal and always separates tokens.

## Data model

Every row is owned by a **sender** Stellar address.

- **Pay run** (`payroll_runs`): id, sender, name, optional description.
- **Cost centre** (`payroll_cost_centres`): id, sender, unique code per sender,
  name.
- **Assignment** (`payroll_assignments`): stream id, run id, optional cost
  centre id, and `effective_from_ms`.

An assignment is versioned by `effective_from_ms`. Adding a new row with a new
effective time keeps old rows. To correct history, insert the correct mapping
for the earlier effective time. The report then uses the corrected mapping for
periods that end on or after that time.

## Accounting definitions

The period is the closed range `[from_ms, to_ms]`. `from_ms` must not exceed
`to_ms`. All amounts are integer token base units and are returned as decimal
strings. Amounts are never summed across different tokens.

### Assignment rule

An assignment belongs to a period when it is the latest assignment for the
stream with `effective_from_ms <= to_ms`. This is the
`effective_at_period_end` rule. If a stream was reassigned during the period,
the mapping at period end applies to the whole period. This keeps restatements
explicit and avoids splitting one period across two runs.

Streams are included when they existed in the period:

- the stream was created at or before `to_ms`, and
- the stream was not terminal before `from_ms`.

### Lifetime amounts

These values cover the stream from creation through `to_ms`:

| Field | Meaning |
| --- | --- |
| `funded_lifetime` | `stream_created` deposit + `stream_topped_up` amounts + positive rate-change funding |
| `claimed_lifetime` | `withdrawn` amounts |
| `settled_lifetime` | Recipient amount on `stream_cancelled` |
| `refunded_lifetime` | Sender refund on `stream_cancelled` + negative rate-change refunds |
| `remaining_liability` | Unclaimed escrow still held for the stream at `to_ms` |
| `upcoming_liability` | Accrual still owed from the liability instant through the stream end |
| `unclaimed_at_end` | Accrued but unclaimed amount at `to_ms` |

### Period flows

These values cover only events in `[from_ms, to_ms]`:

| Field | Meaning |
| --- | --- |
| `funded_in_period` | New deposits and top-ups in the period, plus positive rate-change funding |
| `topped_up_in_period` | Top-up amounts only |
| `claimed_in_period` | Withdrawals in the period |
| `settled_in_period` | Cancel-payout recipient amounts in the period |
| `refunded_in_period` | Cancel refunds and negative rate-change refunds in the period |
| `scheduled_accrual_in_period` | Piecewise schedule accrual in the period, honoring pauses, cancels, and rate segments |
| `variance` | `scheduled_accrual_in_period - (claimed_in_period + settled_in_period)` |
| `pauses_ms_in_period` | Paused overlap with the period |
| `cancelled_in_period` | Cancellations in the period |
| `rate_changes_in_period` | Rate-change events in the period |

`avg_rate_per_second` and `median_rate_per_second` describe the stream rate at
period end across the streams in the bucket. `headcount` is the number of
streams in the bucket.

### Forecast vs actual

`forecast-actual` compares three figures per token:

- `scheduled_accrual`: time-aware piecewise accrual from the schedule. It
  honors pauses, cancellations, and rate segments.
- `nominal_naive_projection`: current rate multiplied by wall-clock seconds in
  the period. This is only a reference baseline. It ignores pauses, cancels,
  and mid-period rate segments.
- `claimed` and `settled`: actual period flows from events.

`variance = scheduled_accrual - claimed - settled`. The `explanation` object
lists the drivers: `pauses_ms`, `cancelled_streams`, `topped_up`,
`rate_changes`, and `paused_streams_at_end`. Use the explanation to tell why
actual differs from forecast. Do not use `nominal_naive_projection` as the
accounting figure.

## Freshness watermark

Every response includes `watermark` from the shared fact store:

- `last_seq`: last outbox journal sequence folded
- `last_ledger`: last indexed ledger
- `last_event_ms`: chain time of the last folded event
- `streams`, `events`: folded fact counts
- `retractions_seen`: journal retractions seen

Read the watermark with the data. A report is only as fresh as its watermark.

## HTTP API

All routes live under `/api/analytics/payroll`.

### Pay runs and cost centres

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/runs?sender=G...` | List pay runs for sender |
| `POST` | `/runs` | Create run: `{ sender, name, description?, id? }` |
| `GET` | `/cost-centres?sender=G...` | List cost centres |
| `POST` | `/cost-centres` | Create centre: `{ sender, code, name, id? }` |
| `GET` | `/assignments?sender=G...&stream_id=&run_id=&cost_centre_id=` | List assignments |
| `POST` | `/assignments` | Assign stream: `{ sender, stream_id, run_id, cost_centre_id?, effective_from_ms }` |

### Reports

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/runs/:id/summary?sender=G...&from_ms=&to_ms=&token=&format=json\|csv` | Per-token run summary |
| `GET` | `/runs/:id/forecast-actual?sender=G...&from_ms=&to_ms=` | Forecast vs actual by token |
| `GET` | `/centres?sender=G...&from_ms=&to_ms=&run_id=&cost_centre_id=&token=` | Cost-centre breakdown |

Paging uses `limit` and `offset`; the maximum page size is 200. `from_ms` and
`to_ms` are required non-negative safe integers on report routes. `token`
filters to one token contract id.

The summary JSON uses schema `streampay.payroll-analytics/v1`. JSON and CSV
exports both use schema `streampay.payroll-run-export/v1`. CSV responses set
`Content-Type: text/csv; charset=utf-8`, a `Content-Disposition` attachment
filename, and the `X-Analytics-Schema` header. CSV columns are fixed and ordered
by `PAYROLL_RUN_CSV_COLUMNS`. The export schema is stable: new columns can be
added only with a new schema version.

## Authentication and tenant scope

The existing indexer API-key middleware applies. Reads need analytics read
scope. Mutating payroll routes need operator/admin scope.

Sender scope is enforced separately. A scoped API key may read or write only a
sender address its tenant owns. The owner map comes from
`STATEMENT_ADDRESS_TENANTS` (`address=tenant,address=tenant`). An
operator key, the legacy bearer token, or a deployment with key enforcement off
can read across senders. An unauthorised sender gets `403`.

Errors use `{ code, error }`. Known payroll errors are `invalid_input`,
`run_not_found`, `centre_not_found`, `stream_not_found` (not in the journal),
`stream_not_owned` (stream belongs to another sender), and `duplicate`.

## Bounds and large runs

- Assignments are looked up by indexed `(stream_id, effective_from_ms)`.
- One query collects at most 10,000 streams (`MAX_PAYROLL_STREAMS_PER_QUERY`).
- Assignments are sender-scoped, so one tenant never scans another tenant's
  rows.
- A stream is counted once per report. Tokens are grouped separately.

## Tests

`indexer/src/analytics/payroll-runs.test.ts` covers:

- lifetime and period totals against stream events
- reassignment uses the mapping effective at `to_ms`
- historical restatement with a new earlier assignment
- multi-token separation (no cross-token sum)
- forecast honors pauses, cancels, top-ups, and rate changes
- CSV/JSON export schema and column order
- large-run collection bounds and sender ownership checks
- tenant/address authorisation at the API layer

Run:

```sh
npm run build --prefix indexer
node --test indexer/dist/analytics/payroll-runs.test.js
```
