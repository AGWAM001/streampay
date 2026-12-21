# Sanctions-screening integration hooks (bring-your-own provider)

Terms used in this doc: [screening hook](./GLOSSARY.md#screening-hook),
[stream](./GLOSSARY.md#stream), [claim](./GLOSSARY.md#claim).

StreamPay performs **no KYC**, stores no identity documents, maintains no
sanctions list, and makes **no sanctions determination**. This is an
optional, operator-configured integration point (#804): an operator who
needs counterparty screening plugs in their own provider; everyone else
runs with it disabled and no screening call is ever made.

## How it works

At stream-creation time (and, via the same hook, at claim time) the
frontend sends the counterparty's **public address only** to an
operator-run proxy and surfaces the outcome:

| Outcome | UX in this app |
|---|---|
| `allow` | Proceed. |
| `review` | Warning shown; user may proceed; operator reviews out of band (see the screening review queue). |
| `block` | Proceeding is blocked **in this UI** under operator policy, with the operator's appeal/contact shown. |

The outcome **never alters onchain contract behaviour**. A block is
operator policy in this deployment's UI, not a StreamPay or protocol
determination; the contract remains usable through any other client.

Code: `frontend/lib/compliance/screening-hook.ts` (provider-agnostic
interface, payload, typed errors, gate decision),
`frontend/lib/compliance/use-screening-gate.ts` (React binding,
session-only state, stale-result discard),
`frontend/components/ScreeningGateNotice.tsx` (outcome UX). This builds on
the existing review-queue types in `frontend/lib/compliance/screening.ts`;
it does not duplicate them.

## Configuration

All settings are non-secret and public; the provider credential is not.

```bash
# Operator proxy URL. Empty/unset = screening disabled, no calls made.
NEXT_PUBLIC_SCREENING_PROXY_URL=https://operator.example/screening
# Failure mode: fail-closed (default) or warn-only. Chosen explicitly.
NEXT_PUBLIC_SCREENING_FAIL_MODE=fail-closed
# Appeal/contact shown on a block. Placeholder text is shown if unset.
NEXT_PUBLIC_SCREENING_APPEAL_CONTACT=compliance@operator.example
# WARNING: leave unset. Only set true if your provider contract requires
# the amount — amounts are financial data and are not sent by default.
# NEXT_PUBLIC_SCREENING_INCLUDE_AMOUNT=true
```

### Failure modes

- **fail-closed (default when enabled):** timeout, provider error, or a
  malformed response blocks proceeding in this UI. Rationale: an operator
  who turned screening on needs it to mean something; silently proceeding
  on error would make the control decorative.
- **warn-only:** the same failures warn and let the user proceed. The
  operator chooses this explicitly; it is never the silent default.

The active mode is shown in the UI whenever screening runs. A `block`
outcome blocks in both modes; `review` warns in both modes.

## The proxy contract (no API keys in the client bundle)

The browser only ever calls `NEXT_PUBLIC_SCREENING_PROXY_URL`. **Never put
a provider API key in a `NEXT_PUBLIC_*` variable** — it would ship in the
client bundle. Run the key behind a server route or operator service that
translates this contract to your provider's API:

Request (`POST`, JSON) — the complete payload, nothing else:

```json
{ "address": "G…", "addressType": "account", "context": "create" }
```

`addressType` is `account` (`G…`) or `contract` (`C…`); `context` is
`create` or `claim`. `amount` (smallest units, decimal string) is present
only when the operator explicitly enabled it above.

Response (`200`, JSON):

```json
{ "outcome": "allow", "reasonCodes": [], "providerReferenceId": "…" }
```

`outcome` is `allow` | `review` | `block` (the review-queue spellings
`clear` | `inconclusive`/`flagged` via `status` are also accepted).
Malformed or partial responses are treated as provider errors and follow
the configured fail mode — the frontend never guesses an outcome.
Requests time out after 5s by default.

## Data minimization & retention

- Only the public address, its type, and the context are sent. No names,
  emails, memos, or other PII — StreamPay does not collect them. Amounts
  only on explicit operator opt-in (see warning above).
- Results are held in component state for the session only and are not
  persisted by the hook. (Operator dispositions in the review queue are a
  separate, pre-existing local feature; see [PRIVACY.md](./PRIVACY.md).)
- If the address changes while a screening is in flight, the stale result
  is discarded; the gate only reflects the current counterparty.

## Out of scope

KYC/identity verification, maintaining sanctions lists, onchain
blocklists, and legal compliance advice. Whether screening is required,
which provider to use, and what a `review`/`block` means operationally are
the operator's decisions with their own counsel.
