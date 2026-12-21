# FX Rate-Lock Windows for Claim Planning (Issue #798)

Terms used in this doc: [rate-lock window](./GLOSSARY.md#rate-lock-window),
[claim](./GLOSSARY.md#claim),
[ledger time vs wall clock](./GLOSSARY.md#ledger-time-vs-wall-clock).

A recipient planning a claim can hold a time-boxed quote window from a
user-selected SEP-38 anchor: the UI shows the anchor-expiry countdown,
warns before expiry, and requires an explicit re-quote — with the rate
diff shown and confirmed — after expiry before any conversion step.

## Trust model

- **streampay never guarantees a rate.** A firm lock, if any, is the
  anchor's; an indicative window (see
  [FX_QUOTES.md](./FX_QUOTES.md)) locks nothing. The panel says which
  kind of window is open and names the anchor.
- **No core contract change, no hedging, no holding funds.** The window
  is claim-planning UX in `frontend/lib/fx-rate-lock.ts`; accrual and
  the claim amount in the stream asset are untouched by quote state.
  Only the conversion *estimate* moves, and only on an explicit
  re-quote the user confirms.
- **Anchor interaction follows the documented SEP-38 auth flow:**
  SEP-1 discovery of `ANCHOR_QUOTE_SERVER`, then the SEP-10
  authenticated `POST /quote` in `frontend/lib/anchor-live.ts`. The
  token stays in memory only.

## State machine

`idle -> quoted -> expiring -> expired -> requoted (pending
confirmation) -> quoted/expiring ...`

- Expiry is anchor-provided (`expires_at`), never locally invented.
  `expiring` starts 30s before the safety-margined expiry.
- An expired window cannot proceed to conversion/signing; the only way
  out is re-quote plus diff confirmation. A staged re-quote also blocks
  conversion until confirmed or rejected, so the estimate on screen is
  never silently in flux.
- The re-quote diff shows old vs new price (signed bps, bigint
  fixed-point), old vs new receive amount, and flags when the anchor
  shortened the new window. A shortened window may land straight in
  `expiring` after confirmation.
- Abandoning mid-window resets to a fresh idle plan; no quote, diff, or
  confirmation leaks into the next claim.

## Clock discipline

Countdowns never use the naive local wall clock. They anchor to a
server-time sample (the anchor response `Date` header, when present)
plus monotonic elapsed time, per the skew vocabulary in
`frontend/lib/clock-skew.ts`. Near the boundary the window counts as
expired one epsilon (1 ledger-second) early with a trusted sample, and
by the full bounded skew (`MAX_SKEW_SECONDS`) without one — erring
toward re-quote, never toward converting on a stale rate.

## Wiring

`FxSlippageGuardPanel` opens the window when a live SEP-38 firm quote
is fetched, stages later fetches as re-quotes behind the diff
confirmation in `FxRateLockPanel`, and gates the signing check on
`evaluateRateLock(...).canProceed` for the SEP-38 flow. The slippage
guard (#801) still derives and re-checks the on-chain `minReceived`
bound; the rate-lock window governs *when* a quote may be acted on,
not the bound itself.
