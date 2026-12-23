# Stream Health Scoring

Stream health is an operational score, not abuse detection. It answers one
question: will this stream run dry, or sit with unclaimed funds? Every score is
a deterministic function of the folded stream facts at a chain-time instant.
The same journal at the same `as_of` time always gives the same score, factors,
and input hash.

## Score and factors

The final score is 0-100:

`score = round(sum(factor.score * factor.weight) / 100)`

| Factor | Weight | What it measures |
| --- | --- | --- |
| `funding_coverage` | 30 | Remaining escrow against scheduled accrual through the stream end |
| `runway` | 20 | Time to scheduled end, frozen while paused; short only when underfunded |
| `claim_cadence` | 20 | Unclaimed accrued balance relative to deposit |
| `pause_history` | 10 | Cumulative paused time over the stream life; currently paused caps at 70 |
| `rate_stability` | 10 | Number of rate changes: 0 gives 100, 1 gives 90, then -10 each with a floor of 40 |
| `depletion_alignment` | 10 | At current rate, does escrow last through the scheduled end? |

Bands:

- `healthy`: score >= 75
- `watch`: 50 <= score < 75
- `at_risk`: score < 50

Each factor has:

- `name`, `weight`, `score` (0-100), `weighted_points`
- `explanation`: a plain-text sentence for operators
- `metrics`: the raw inputs used for that factor

Factor details:

- **funding_coverage**: terminal streams score 100. If escrow covers upcoming
  scheduled liability, the score is 100. Otherwise it is the coverage ratio in
  basis points divided by 100.
- **runway**: a fully funded stream scores 100 even when it ends soon. Ending
  is not a defect. If paused or underfunded, runway uses the funding coverage
  score. Paused streams freeze runway at `paused_at_ms`.
- **claim_cadence**: unclaimed share of deposit at or below 5% (500 bps) scores
  100. At or above 50% (5000 bps) scores 0. Between those limits it falls
  linearly.
- **pause_history**: paused time over stream life reduces the score. A paused
  stream scores at most 70 and never below 40.
- **rate_stability**: counts accepted rate changes up to `as_of`. Top-up count
  is reported in metrics but does not lower this factor.
- **depletion_alignment**: compares escrow divided by current rate against
  scheduled seconds left. Zero-rate and terminal streams score 100.

A stream that is fully funded and near its end can still be `healthy`. A short
runway alone does not lower health unless escrow cannot cover the remaining
schedule.

## Determinism and backfill

`StreamFactStore` folds the outbox journal into stream facts. It handles
create, top-up, withdraw, pause, resume, cancel, rate change, ownership, sender
transfer, and refund target events, plus retractions. `rebuild()` drops folded
facts and replays the journal from the start.

`HealthService.recompute({ rebuild, asOfMs })`:

- refreshes facts, or rebuilds them from the journal when `rebuild` is true;
- defaults `as_of_ms` to the chain time of the last journal event (not wall
  clock);
- uses `as_of_ledger` from the fact watermark;
- scores all known streams and stores each score with `input_hash`;
- runs alert evaluation and emits alerts through the outbox;

The indexer also runs a periodic recompute every 30 seconds
(`HEALTH_RECOMPUTE_INTERVAL_MS`, default `30000`). Backfills use the same code
path, so a recomputed historical score matches the original inputs.

`input_hash` is `sha256:` over the canonical JSON of the stream state, event
counts, `as_of_ms`, and scoring config. Keep `input_hash` with copies of a
score to prove which inputs produced it.

## Store and watermark

Tables:

- `health_scores`: latest score per stream (score, band, factors, input hash)
- `health_alert_rules`: per-sender alert rules
- `health_alert_state`: durable per-rule/per-stream state for dedupe and cooldown
- `health_meta`: store watermark

The watermark has `as_of_ms`, `as_of_ledger`, `computed_ms`, `last_seq`, and
`streams_scored`. `computed_ms` is wall clock when the recompute ran.

## Alert rules

Rules are sender-scoped and stored per tenant.

| Field | Values |
| --- | --- |
| `sender` | Stellar address that owns the streams |
| `name` | 1-120 characters |
| `metric` | `score`, `runway_days`, `unclaimed_ratio_bps`, `unclaimed_amount` |
| `operator` | `lt`, `lte`, `gt`, `gte` |
| `threshold` | Integer (non-negative for unsigned metrics; `score` 0-100) |
| `severity` | `info`, `warning`, `critical` (default `warning`) |
| `cooldown_ms` | Non-negative integer (default 6 hours) |
| `enabled` | Boolean (default `true`) |

Example rule: alert when a stream score drops below 50.

```json
{
  "sender": "G...",
  "name": "At-risk payroll stream",
  "metric": "score",
  "operator": "lt",
  "threshold": 50,
  "severity": "critical",
  "cooldown_ms": 21600000
}
```

Example rule: alert when runway is under 3 days.

```json
{
  "sender": "G...",
  "name": "Runway under 3 days",
  "metric": "runway_days",
  "operator": "lte",
  "threshold": 3,
  "severity": "warning"
}
```

Alert evaluation runs after every recompute:

- A rule fires for a stream when the metric comparison is true and the stream
  matches the rule sender.
- `health_alert_state` stores `active`, `last_fired_ms`,
  `last_as_of_ledger`, and `last_event_at_ms` per rule and stream.
- Alerts fire when a rule becomes active, or when the rule is still active and
  the cooldown has passed. Repeated recomputes inside the cooldown do not send
  a second alert. This gives durable dedupe and cooldown across restarts.
- Alerts go through the existing webhook/outbox path as event name
  `health_alert` with dedupe enabled. Delivery follows the normal outbox retry
  and webhook rules.
- A stream that no longer matches clears `active`, so a later match can fire
  again.

Alert state uses `computed_ms` wall clock for cooldown. Score values use chain
time. This is intentional: cooldown must survive recomputes that replay the
same chain time.

### False positives and interpretation

- A short runway on a fully funded stream is normal. It should not page.
- `claim_cadence` drops when a recipient simply waits to withdraw. Treat it as
  a prompt to check recipient behavior, not proof of a fault.
- Rate changes and top-ups are normal payroll operations. A few changes only
  lower `rate_stability`; they do not mark the stream unhealthy by themselves.
- Paused streams freeze runway. A long pause lowers `pause_history` and caps
  the score at 70, which may enter `watch`.
- Alerts are threshold rules, not fraud findings. Tune thresholds and cooldown
  for your payroll cycle.

## HTTP API

All health routes live under `/api/health`.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/streams` | read scope | List scores with filters |
| `GET` | `/streams/:id` | read scope + address owner | One stream score |
| `GET` | `/addresses/:address` | read scope + address owner | Sender or recipient roll-up |
| `GET` | `/alerts/rules?sender=G...` | read scope + sender owner | List alert rules |
| `POST` | `/alerts/rules` | operator scope + sender owner | Create alert rule |
| `POST` | `/alerts/rules/:id/enabled` | operator scope + sender owner | Enable or disable a rule |
| `DELETE` | `/alerts/rules/:id?sender=G...` | operator scope + sender owner | Delete a rule |
| `POST` | `/recompute` | operator scope | Recompute now; optional `{ "rebuild": true }` |

`GET /streams` query filters:

- `sender`, `recipient`, `token`
- `band`: `healthy`, `watch`, or `at_risk`
- `ending_within_days`: active or paused streams ending within N days from the
  watermark `as_of_ms`
- `unclaimed_above`: unsigned integer base units
- `limit`, `offset`: page size (max 200) and offset

Response shape (`streampay.health-score/v1`): `scores`, `total`, `limit`,
`offset`, filtered values, and `watermark`.

Address roll-up:

`GET /addresses/:address?role=sender|recipient&token=&limit=&offset=`

Returns per-token rows with `streams`, `avg_score`, `min_score`, `max_score`,
`healthy`, `watch`, and `at_risk` counts, plus the matching score list and
watermark. `avg_score` is a two-decimal string.

## Authentication and privacy

- API-key scopes: `analytics:read` (or `analytics:admin`) for reads;
  `operator:admin` for mutations. A legacy bearer token (`API_TOKEN`) works as
  an operator when no scoped key is used.
- Scoped keys can read only addresses their tenant owns through
  `addressOwners` (from `STATEMENT_ADDRESS_TENANTS`). Operators can read across
  senders.
- Mutations are operator-only.
- Error responses use `sanitizeError` so internal details do not leak.
- Scores contain public chain data (addresses, stream id, amounts). No private
  keys or user secrets are stored.

## Tests

`indexer/src/health/health.test.ts` covers:

- deterministic scoring and `input_hash` stability
- each factor's behavior (funding, runway, cadence, pause, rate changes,
  depletion)
- journal backfill and recompute with `rebuild`
- band and filter queries, address roll-ups, multi-token separation
- alert rule validation, durable dedupe/cooldown, webhook/outbox enqueue
- address/tenant auth and operator-only mutations

Run:

```sh
npm run build --prefix indexer
node --test indexer/dist/health/health.test.js
```
