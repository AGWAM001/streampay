# Ingest chaos fixtures (#893)

Data-driven proof that hostile delivery — duplicates, out-of-order events, ledger
gaps that later fill — ends in the same store state as a clean in-order ingest.

| File | Purpose |
|---|---|
| `lifecycles.json` | Baseline corpus: 14 synthetic events, 4 stream lifecycles, ledgers 100–158, tip 160. Placeholder addresses only. |
| `scenarios.json` | Adversarial orderings (kind, seed, window, batch size) and the gap definition. |
| `../../src/ingest/chaos-ingest.test.ts` | Generators, oracle and assertions. Runs in the normal indexer suite (~1s, in-memory SQLite, no network). |

## Orderings and seeds

All shuffles use mulberry32 with the seed in `scenarios.json`; nothing reads the
wall clock or `Math.random`. Event timestamps derive from the ledger number.

| id | kind | seed |
|---|---|---|
| `duplicate-all` | every event delivered twice, adjacent | – |
| `replay-all` | whole corpus delivered twice | – |
| `reversed-windows-4` | reversed inside each 4-event window | – |
| `reverse-all` | full reverse (cancel arrives before create) | – |
| `shuffle-seed-1/7/42/20260101` | seeded shuffle, batch sizes 3/2/5/1 | 1, 7, 42, 20260101 |
| `shuffle-duplicate-seed-9` | seeded shuffle of the corpus twice | 9 |

Pipeline-level cases (hostile source through the real `IngestPipeline`) use
in-window duplicate/reverse and shuffle seeds 11 and 23. The gap fill is
delivered in seeded order (`gap.fillSeed` = 3).

The gap is ledgers 111–134: stream 1's cancel and stream 2's whole early
lifecycle fall inside it, and stream 2 has a later event outside it.

## Oracle

`snapshot()` compares streams, the event journal, outbox intents and the
`ingest_ledger` watermark. Delivery-dependent columns (ledger cursor, trace ids,
ingest time) are excluded. Counts of streams/events/outbox rows are asserted
separately, so a duplicate row cannot hide behind equality of two bad states.

## Documented behaviour

* **Duplicates.** The journal is keyed by event id; `INSERT OR IGNORE` makes a
  redelivery a no-op (no second outbox intent, webhook or SSE notification).
* **Corrupt duplicate** (same id, mutated payload): first delivery wins. The
  mutant is rejected as a duplicate — not applied, journalled or enqueued — and
  appears only in the `duplicates` count; there is no separate "corrupt" flag.
* **Out of order.** A late event is journalled, then the stream's row is
  re-folded from its journal in `(ledger, id)` order, so any arrival order
  converges. Event ids must therefore sort in on-chain order within a ledger
  (the real `ledger-tx-op-event` ids do).
* **Cancel/withdraw before create.** Events for a stream with no journalled
  `stream_created` are journalled but project nothing — no partial row. The
  create landing triggers the fold.
* **Gaps.** While open, the gap is visible via `pipeline.metrics().activeGaps`
  and the sequencer's `activeGaps` (range and size); `gapLedgers` is cumulative
  and keeps the history after the fill. A gap that never fills leaves it open
  and no phantom streams.
* **Re-delivery behind the checkpoint** is ignored idempotently and does not move
  the watermark.

## Adding a fixture

1. New events: add a ledger entry to `lifecycles.json` with ids that sort in
   delivery order. Update the expected counts in the corpus-sanity test.
2. New ordering: add an object to `orderings` in `scenarios.json` using an
   existing `kind` (or add a case to `arrange()` for a new one). Give shuffles an
   explicit `seed` and record it in the table above. The convergence test picks
   it up with no code change.
3. Run `npm test` (or `node --test dist/ingest/chaos-ingest.test.js` after
   `npm run build`).

## Mutation check

Local mutations of the compiled store, each turning the suite red, restored after:

| Mutation | Result |
|---|---|
| dedupe disabled (`inserted.changes === 0` branch never taken) | 8 failures |
| late-event re-fold disabled | 7 failures |
| no-create guard removed (partial row projected) | 2 failures (cancel-before-create, gap-never-fills) |
