# GraphQL subscriptions: stream lifecycle events

`GET /graphql/subscribe` streams a stream's lifecycle events to a client as they
are ingested, so a client no longer has to poll the GraphQL queries for changes
(#894). It is read-only and runs on the indexer's existing HTTP server.

## Persisted operations only

Like queries, subscriptions are an allowlist (`indexer/src/graphql/persisted.ts`).
The endpoint takes a `queryId` and `variables`, never subscription text:

| `queryId` | Variables | Delivers |
| --- | --- | --- |
| `StreamLifecycle` | `streamId: ID!`, `types: [String!]` (optional) | events of one stream |
| `AddressLifecycle` | `address: String!`, `types: [String!]` (optional) | events of every stream the address is sender or recipient of |

Ad-hoc text (`?query=subscription …`), unknown ids, and ids of persisted
*queries* are rejected with `400`, the same as on `POST /graphql`.

## Example

```
GET /graphql/subscribe?queryId=StreamLifecycle&variables={"streamId":"42","types":["WITHDRAWN","COMPLETED"]}
Accept: text/event-stream
```

```
: ok

id: 981:0
event: next
data: {"data":{"streamLifecycle":{"id":"981:0","seq":981,"eventId":"0000…","streamId":"42","type":"WITHDRAWN","ledger":53011,"ledgerClosedAt":"2026-01-01T00:00:00Z","payload":"{\"withdrawn_total\":\"1000\"}"}}}

id: 981:1
event: next
data: {"data":{"streamLifecycle":{"id":"981:1","seq":981,"eventId":"0000…","streamId":"42","type":"COMPLETED", …}}}

: ping
```

The browser `EventSource` cannot set request headers. When API keys are enabled
(`INDEXER_API_KEYS_ENABLED=1`) use a fetch-based SSE client so `X-API-Key` /
`Authorization: Bearer` can be sent; the route needs the `streams:read` scope,
and the tenant is bound to the key exactly as on `POST /graphql`.

### Lifecycle types

| Type | Source journal event |
| --- | --- |
| `CREATED` | `stream_created` |
| `WITHDRAWN` | `withdrawn` |
| `TOPPED_UP` | `stream_topped_up` |
| `CANCELLED` | `stream_cancelled` |
| `COMPLETED` | derived: the `withdrawn` whose `withdrawn_total` reaches the stream's deposit |

The contract emits no completion event and is unchanged by this feature, so
`COMPLETED` is computed by the indexer from journal data (deposit as of that
journal row, including top-ups). A settling withdrawal yields `WITHDRAWN` then
`COMPLETED`, with ids `N:0` and `N:1`.

## Delivery guarantees and deduplication

- **Source.** Events are read from the transactional outbox journal; the store's
  post-commit notification is only a wake-up. There is no second event bus.
- **Ordering.** Events are delivered in journal `seq` order, which is ledger
  order and therefore in order per stream. Address subscriptions interleave
  their streams in the same global order.
- **At-least-once.** After a reconnect a client may see an event it already
  processed. Every event carries a unique, totally ordered `id` (`<seq>:<n>`).
  **Deduplicate on `id`**, or drop anything `<=` the last id you processed
  (compare `seq`, then `n`, numerically). Exactly-once is out of scope.
- **Resume.** Send the last `id` you saw as `Last-Event-ID` (browsers and SSE
  libraries do this automatically on reconnect) or `&lastEventId=`. The server
  replays everything after it from the journal and then continues live with no
  gap. An id that is not one this endpoint issued is `400 invalid_resume_cursor`;
  so is an id *ahead of* the journal (e.g. after a database reset), because
  resuming from it would silently skip events. Without a cursor you get live
  events only.
- **Heartbeat.** A `: ping` comment is sent every 15 s (`subscriptions.heartbeatMs`).

## Backpressure and the slow-consumer policy

Each subscriber has a bounded buffer (`subscriptions.maxBufferedEvents`,
default 100). If the client stops reading and the buffer fills, that subscriber
alone is closed with

```
event: close
data: {"reason":"slow_consumer","reconnect":true}
```

and its buffer is dropped. Other subscribers and ingestion are unaffected. The
client reconnects with its last `id` and resumes without gaps. Replaying a large
backlog (resume, or a backfill burst) is paged from the journal and paced by the
client's own reads, so it never grows memory and never trips this policy.

On server shutdown every subscriber receives `{"reason":"server_shutdown","reconnect":true}`
and the stream is ended cleanly.

## Limits and cost

- **Per-tenant cap** (`subscriptions.maxSubscriptionsPerTenant`, default 10):
  the next subscribe gets `429` with `extensions.code = "subscription_cap_exceeded"`;
  existing subscriptions are untouched. One SSE connection carries exactly one
  subscription, so this is also the per-tenant connection cap.
- **Cost.** A subscription's static complexity (same measure as queries, see
  `queryComplexity`) is charged **once, at setup**, from the same per-tenant
  budget as `POST /graphql`; exhaustion is `429` with `Retry-After`. Delivered
  events are not charged. A request refused by the cap or by validation does not
  spend budget.

## Edge-case behaviour

| Case | Behaviour |
| --- | --- |
| Valid but unknown `streamId` / `address` | `200`, an open subscription with no events until that stream/address first appears. (A stream can legitimately be subscribed to before its `CREATED`.) |
| Malformed `streamId`, `address`, `types`, `variables` | `400` before the stream opens |
| `types` empty or containing an unknown type | `400` listing the valid types |

## Transport choice: SSE

Delivery is one-way, a persisted operation and its variables fit in the request
URL, and SSE's built-in reconnect sends `Last-Event-ID`, which is the resume
cursor. It reuses the existing Express server, auth middleware and the
`/events/stream` precedent with no new dependency and no upgrade path to harden.
A WebSocket would add a dependency (or hand-rolled framing) for client-to-server
messages these single-operation subscriptions never use.

## Known limits

- Only the four events above are mapped. Other stream-creating events
  (`streams_created`, `stream_scheduled`, `split_stream`, …) are not lifecycle
  events here.
- Address scope uses a stream's *current* sender/recipient.
- A reorg retraction of an event that was already delivered is not signalled;
  retracted events are simply excluded from later replays.
- No client SDK helpers, mutations, federation or exactly-once delivery
  (out of scope for #894).
