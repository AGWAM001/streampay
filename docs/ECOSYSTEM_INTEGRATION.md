# Stellar ecosystem integration guide

How StreamPay connects to the wider Stellar ecosystem — wallets,
[anchors](./GLOSSARY.md#anchor), explorers, and SDKs — in one page, with
copy-paste quickstarts for creating a [stream](./GLOSSARY.md#stream) and
[claiming](./GLOSSARY.md#claim) from it on testnet.

> Terms used in this doc: [stream](./GLOSSARY.md#stream),
> [accrual](./GLOSSARY.md#accrual), [claim](./GLOSSARY.md#claim),
> [escrow](./GLOSSARY.md#escrow), [anchor](./GLOSSARY.md#anchor).
> Definitions live in [GLOSSARY.md](./GLOSSARY.md).

## Read this first: what is live, and what is not

Honest status, grounded in this repository (check the code, not this page,
if the two ever disagree):

- **Testnet-first.** The frontend defaults to testnet
  (`NEXT_PUBLIC_NETWORK=TESTNET` in `frontend/.env.example`; anything other
  than `PUBLIC` is treated as testnet in `frontend/lib/network.ts`), and
  the deployed-site config in [`netlify.toml`](../netlify.toml) points at
  testnet contract ids. **No mainnet deployment is claimed by this repo**:
  there is no mainnet contract id, promotion record, or live-anchor
  directory to point at. Treat any mainnet use as your own deployment and
  your own risk review (see [DEPLOYMENT.md](./DEPLOYMENT.md) and
  [CANARY_RUNBOOK.md](./CANARY_RUNBOOK.md)).
- **No anchor is configured by default.** The anchor registry
  (`frontend/lib/offramp/anchors.json`) ships empty and
  `NEXT_PUBLIC_ANCHOR_HOME_DOMAIN` ships unset, so a stock deployment makes
  no live anchor calls at all — panels show labelled user-entered fallback
  values instead of fabricated quotes or statuses. Anchor support below
  means *client code an operator can point at an anchor they chose and
  vetted*, not a partnership or an availability commitment.
- **The TypeScript SDK is not on npm.** `@streampay/sdk` is installed from
  a checkout (workspace path or `npm pack` tarball). The Python SDK is
  likewise pinned from the checkout in the quickstart below, so the code
  you run is the code in this repo at the stated version.
- **Quickstart output on this page is illustrative.** Stream ids are
  assigned by the contract you deploy to, and the claimed amount depends
  on the ledger timestamp when the claim lands. Nothing here is a recorded
  testnet run, and no example transaction hash is quoted, because testnet
  resets would invalidate it anyway — the
  [explorer section](#verify-it-on-an-explorer) shows how to produce and
  check your own.

## Architecture

StreamPay is two Soroban contracts (core + admin, see
[SPLIT_DESIGN.md](./SPLIT_DESIGN.md)) plus off-chain pieces that only ever
*read* chain state or *ask a wallet to sign*. No off-chain component can
move escrowed funds: every payout is a contract call signed by the sender,
the recipient, or a dual-signature sponsor intent.

```mermaid
flowchart LR
    subgraph Wallets["Wallets (signing only)"]
        FR[Freighter]
        AL[Albedo]
        SDK[TS / Python SDK signer]
    end
    subgraph Chain["Stellar network (testnet by default)"]
        CORE[StreamPay core contract<br/>create_stream / withdraw / cancel]
        ADMIN[StreamPay admin contract<br/>batch, schedule, sponsor, disputes]
        SAC[SEP-41 token / SAC<br/>e.g. native XLM, USDC]
        CORE --- SAC
        ADMIN --- CORE
    end
    FE[Frontend<br/>Next.js]
    IDX[Indexer<br/>events to SQLite + REST/SSE]
    EXP[Explorers<br/>Stellar Expert]
    ANC[Anchor - optional, operator-chosen<br/>SEP-1 / 10 / 24 / 38]
    FE --> FR
    FE --> AL
    FR --> CORE
    AL --> CORE
    SDK --> CORE
    CORE -->|contract events| IDX
    IDX --> FE
    CORE -.->|transactions and events| EXP
    FE -.->|discovery, quotes, status| ANC
    FE -.->|user-signed payment after a claim| ANC
```

The same picture as text, for terminals and diffs:

```text
  Freighter / Albedo / SDK signer          (signing only, holds no funds)
            |  signed Soroban transactions via RPC
            v
  StreamPay core  <---->  SEP-41 token / SAC      StreamPay admin
  (escrow, accrual,       (deposit pull,          (batch, schedule,
   claim, cancel)          claim payout)           sponsor, disputes)
            |
            | contract events (StreamCreated, Withdrawn, ...)
            v
  Indexer (SQLite + REST/SSE/webhooks)  --->  Frontend (Next.js)
            |
  Explorers read the same transactions/events directly from the network.
  Anchors are optional and off to the side: discovery/quotes/status over
  HTTPS, and a separate user-signed payment after a claim. The contract
  never calls an anchor.
```

Component notes:

- **Contracts** (`contracts/streaming-payments`, `contracts/stream-admin`):
  the only place money moves. Design deep-dive:
  [ARCHITECTURE.md](./ARCHITECTURE.md).
- **Frontend** (`frontend/`): builds transactions, simulates them, asks a
  wallet to sign, submits, and polls. Wallet adapters for Freighter and
  Albedo live in `frontend/lib/adapters/`; there is no other bundled
  wallet integration.
- **Indexer** (`indexer/`): polls Soroban RPC `getEvents`, decodes the
  typed events catalogued in [EVENTS.md](./EVENTS.md), and serves stream
  history (including each event's transaction hash) over REST/SSE. It is
  a read model — if it is down, streams and claims are unaffected.
  Operations: [INDEXER_OPERATIONS.md](./INDEXER_OPERATIONS.md).
- **SDKs** (`sdks/`): typed clients generated from one spec derived from
  the contract sources, so they cannot silently drift from the contract
  API. Overview and publishing status: [`sdks/README.md`](../sdks/README.md).

## How money flows

1. **Approve.** The sender approves the StreamPay contract as a spender on
   the stream's token (`token.approve(sender, contract, deposit + fee,
   expiration_ledger)`). The protocol fee is off by default
   (`fee_bps = 0`); when a deployment enables it, it is charged once, at
   this deposit boundary, never during accrual or payout.
2. **Create.** `create_stream(sender, recipient, token, deposit,
   start_time, end_time, cancelable)` pulls the deposit into
   [escrow](./GLOSSARY.md#escrow) in the same transaction and returns the
   new stream id (ids increase from 1 per deployment). Any SEP-41 asset
   can fund a stream: an issued asset through its Stellar Asset Contract
   (SAC), or native XLM through its own SAC — no wrapped asset needed.
3. **Accrue.** [Accrual](./GLOSSARY.md#accrual) is linear and computed
   from ledger time, not pushed per second:
   `streamed(t) = deposit * elapsed / duration`, floored to whole token
   units and capped at the deposit. `available(stream_id)` is the public
   read for "claimable right now".
4. **Claim.** The recipient calls `withdraw(stream_id, amount)` for a
   partial claim or `withdraw_max(stream_id)` for everything accrued.
   Tokens move contract → recipient in that transaction; a `Withdrawn`
   event records the amount. Accrued funds are the recipient's even if
   the sender later cancels or disputes.
5. **Cancel / top up.** `cancel_stream` splits atomically: accrued-but-
   unclaimed to the recipient, the unearned remainder back to the sender
   (or its routed refund target). `top_up` adds escrow mid-stream.
6. **Cash out (optional, separate).** Claimed tokens sit in the
   recipient's Stellar account. Turning them into fiat is a *separate*
   user-signed payment to an anchor under SEP-24 — see
   [Anchors: cash-in and cash-out](#anchors-cash-in-and-cash-out). The
   stream contract is not a party to it and cannot reverse it.

## Stellar standards: live vs planned

Labels below describe *this codebase*, verified against the modules named
in each row. "Implemented" means client code exists and is tested offline
against fixtures/mocks; it does not mean a live counterparty is configured
— per the status box above, none is by default.

| Standard | What it is | Status in StreamPay | Where |
| --- | --- | --- | --- |
| SEP-1 | `stellar.toml` discovery: an anchor publishes its endpoints and signing key at `https://<home-domain>/.well-known/stellar.toml` | **Implemented (client).** Parses and validates the TOML (HTTPS, domain and redirect guards), extracts `TRANSFER_SERVER_SEP0024`, `WEB_AUTH_ENDPOINT`, `ANCHOR_QUOTE_SERVER`, `SIGNING_KEY`, currencies. StreamPay does not publish its own `stellar.toml` — it is a client of anchors, not an anchor. | `frontend/lib/offramp/sep1.ts`, `frontend/lib/anchor-live.ts` |
| SEP-7 | `web+stellar:` URI scheme for payment/signing requests a wallet can open | **Not present.** No `web+stellar:` handler, URI builder, or parser exists in the frontend, SDKs, or CLI (verified by searching the tree). Wallet interaction is direct adapter calls (Freighter/Albedo) and SDK signer callbacks instead. Planned only in the sense that nothing blocks adding it; do not build against it today. | — |
| SEP-10 | Web authentication: prove account ownership to an anchor by signing a challenge transaction, receive a JWT | **Implemented (client library), not wired as a default UI flow.** Fail-closed challenge verification before signing (source is the SEP-1 signing key, sequence 0, bounded time window, `web_auth_domain` checks), memory-only JWT with single-flight refresh, no raw secret-key handling, contract (C…) accounts rejected with a typed error. The shipped panels instead accept a token the user obtained from their own anchor session (memory only); a wallet-signed SEP-10 flow remains an operator choice. | `frontend/lib/offramp/sep10.ts`, `sdks/typescript/src/offramp.ts` |
| SEP-24 | Hosted (interactive) deposit and withdrawal with an anchor | **Implemented for withdrawal (cash-out); deposit (cash-in) is not initiated by StreamPay.** `/info` capability probing, interactive withdraw initiation, hosted-flow popup session handling, status polling with stale-data fail-closed behaviour, and durable status tracking in the indexer. No code calls the SEP-24 deposit endpoint: cash-in happens in the anchor's/wallet's own flow and simply funds the user's account before a stream exists. SEP-6 (the non-interactive sibling) is likewise **not implemented** — it appears only as a parsed `TRANSFER_SERVER` field and a SEP-38 context value. | `frontend/lib/offramp/sep24.ts`, `frontend/lib/offramp-wiring.ts`, `frontend/lib/sep24-withdrawal.ts`, [OFFRAMP.md](./OFFRAMP.md) |
| SEP-38 | Anchor quotes for asset conversion (`/price` indicative, `/quote` firm) | **Implemented as display/planning only.** Indicative quotes are labelled with source and expiry, rejected when stale or when the asset/issuer does not match, and are *never* used for on-chain amounts, accrual, or settlement — signing payloads are byte-identical with FX display on or off. A firm-quote client (`POST /quote`) exists in the live anchor client, but any rate lock is the anchor's, not StreamPay's, and no quote is fetched until an operator configures an anchor. | `frontend/lib/sep38-fx.ts`, `frontend/lib/anchor-live.ts`, [FX_QUOTES.md](./FX_QUOTES.md), [FX_RATE_LOCK.md](./FX_RATE_LOCK.md) |
| SEP-41 | Soroban token interface (`transfer`, `transfer_from`, `approve`, `balance`, …) | **Implemented (the money rail).** Streams escrow and pay out any SEP-41 token, including SAC-wrapped classic assets and native XLM. Assumes standard 1:1 tokens: fee-on-transfer or rebasing tokens break the conservation invariant and are out of scope. | `contracts/streaming-payments`, [ARCHITECTURE.md](./ARCHITECTURE.md) |

Background on the standards themselves:
[Stellar Ecosystem Proposals](https://developers.stellar.org/docs/learn/fundamentals/stellar-ecosystem-proposals).

## Quickstarts: create a stream and claim on testnet

Both quickstarts do the same thing: the sender creates a one-hour stream
of 3,600,000 smallest token units (exactly 1,000 units/second), waits
~35 seconds, and the recipient claims everything accrued with
`withdraw_max`. They are checked in as runnable examples —
[`sdks/typescript/examples/ecosystem-quickstart.ts`](../sdks/typescript/examples/ecosystem-quickstart.ts)
(typechecked with the other SDK examples in CI) and
[`sdks/python/examples/ecosystem_quickstart.py`](../sdks/python/examples/ecosystem_quickstart.py)
— and reproduced here so this page stands alone.

**Versions are pinned.** TypeScript: `@streampay/sdk` **0.3.0** from this
checkout (not npm) with `@stellar/stellar-sdk` **17.2.1** (the version in
`sdks/typescript/package-lock.json`). Python: `streampay-sdk` **0.3.0**
from this checkout with `stellar-sdk>=12,<13` (the signer extra's floor in
`sdks/python/pyproject.toml`, capped below the next major). If you bump
either, re-run the quickstart before trusting this page again — that is
the SDK-drift guard.

### Shared setup (once, for either language)

You need a deployed StreamPay core contract on testnet and a token the
sender holds. The fastest path is the demo deploy, which also mints a
demo asset and prints both ids: [`scripts/deploy_testnet.sh`](../scripts/deploy_testnet.sh),
walked through in [DEMO.md](./DEMO.md). Or deploy your own and use native
XLM as the token — its SAC id is stable per network:

```bash
# Native XLM SAC on testnet (output of the command below):
stellar contract id asset --network testnet --asset native
```

Then create two throwaway testnet accounts, fund them with Friendbot, and
approve the contract to pull the deposit. Testnet keys only — never put a
mainnet secret in an environment variable for a quickstart.

```bash
stellar keys generate sender    --network testnet
stellar keys generate recipient --network testnet
for actor in sender recipient; do
  curl -s "https://friendbot.stellar.org?addr=$(stellar keys address $actor)" >/dev/null
done

export STREAM_CONTRACT_ID=C...        # your deployed core contract
export TOKEN_CONTRACT_ID=C...         # token SAC, e.g. native XLM above
export STELLAR_SECRET=S...            # sender secret (testnet throwaway)
export RECIPIENT_SECRET=S...          # recipient secret (testnet throwaway)
export RECIPIENT_ADDRESS=G...         # recipient public address

# Approve the deposit pull (add the protocol fee here too if your
# deployment charges one; the default fee is 0).
stellar contract invoke --id "$TOKEN_CONTRACT_ID" --source sender \
  --network testnet -- approve --spender "$STREAM_CONTRACT_ID" \
  --amount 3600000 --expiration_ledger +5000
```

Notes that save a debugging round:

- `start_time` must not be in the past, so both examples start the stream
  5 seconds in the future and claim after a 35-second wait. Claiming
  before anything accrues reverts with `NothingToWithdraw`.
- Amounts are smallest token units (`bigint` in TypeScript, `int` in
  Python) — never floats. At 7 decimals, 3,600,000 units is 0.36 tokens.
- The recipient needs a little testnet XLM for the claim transaction fee;
  Friendbot above covers it. (Gas-sponsored claims exist — see the
  sponsor section of the [README](../README.md) — but the quickstart
  keeps the plain path.)

### TypeScript

The SDK is not on npm, so build and pack it from a checkout, then run
the snippet from a scratch project with the pinned Stellar SDK. The
snippet has no type annotations, so it runs as plain ESM
(`quickstart.mjs`, Node 20+); the checked-in example is the same logic
with TypeScript types, typechecked in CI with the other SDK examples.

```bash
git clone https://github.com/Neziahtech/streampay && cd streampay
cd sdks/typescript && npm ci && npm run build && npm pack && cd ../../..
mkdir streampay-quickstart && cd streampay-quickstart
npm init -y
npm install ../streampay/sdks/typescript/streampay-sdk-0.3.0.tgz \
  @stellar/stellar-sdk@17.2.1
# save the snippet below as quickstart.mjs, with the shared-setup
# environment variables exported, then:
node quickstart.mjs
```

```ts
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { StreamPayClient, signerFromKeypair } from "@streampay/sdk";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running this example.`);
  return value;
}

const sender = Keypair.fromSecret(required("STELLAR_SECRET"));
const recipient = Keypair.fromSecret(required("RECIPIENT_SECRET"));
const contractId = required("STREAM_CONTRACT_ID");
const rpcUrl = "https://soroban-testnet.stellar.org";

const senderClient = new StreamPayClient({
  contractId,
  rpcUrl,
  networkPassphrase: Networks.TESTNET,
  signer: signerFromKeypair(sender),
});
const recipientClient = new StreamPayClient({
  contractId,
  rpcUrl,
  networkPassphrase: Networks.TESTNET,
  signer: signerFromKeypair(recipient),
});

// 3_600_000 smallest units over 3_600 seconds = exactly 1_000 units/second.
const now = Math.floor(Date.now() / 1000);
const streamId = await senderClient.createStream({
  sender: sender.publicKey(),
  recipient: required("RECIPIENT_ADDRESS"),
  token: required("TOKEN_CONTRACT_ID"),
  depositAmount: 3_600_000n,
  startTime: now + 5,
  endTime: now + 5 + 3_600,
  cancelable: true,
});
console.log(`stream_id=${streamId}`);

// Let roughly 30 seconds of accrual build up after the start time.
await new Promise((resolve) => setTimeout(resolve, 35_000));

const paid = await recipientClient.withdrawMax({ streamId });
console.log(`paid=${paid}`);
```

Full API and per-method examples: [`sdks/typescript/README.md`](../sdks/typescript/README.md).

### Python

```bash
git clone https://github.com/Neziahtech/streampay && cd streampay
python -m pip install ./sdks/python "stellar-sdk>=12,<13"
python sdks/python/examples/ecosystem_quickstart.py
```

```python
import os
import time

from stellar_sdk import Keypair
from streampay import (
    TESTNET_RPC_URL,
    Client,
    CreateStreamArgs,
    WithdrawMaxArgs,
    signer_from_stellar_sdk,
)

sender = Keypair.from_secret(os.environ["STELLAR_SECRET"])
recipient = Keypair.from_secret(os.environ["RECIPIENT_SECRET"])
contract_id = os.environ["STREAM_CONTRACT_ID"]

sender_client = Client(
    contract_id, rpc_url=TESTNET_RPC_URL,
    signer=signer_from_stellar_sdk(sender),
)
recipient_client = Client(
    contract_id, rpc_url=TESTNET_RPC_URL,
    signer=signer_from_stellar_sdk(recipient),
)

# 3_600_000 smallest units over 3_600 seconds = 1_000 units/second.
now = int(time.time())
stream_id = sender_client.create_stream(
    CreateStreamArgs(
        sender=sender.public_key,
        recipient=os.environ["RECIPIENT_ADDRESS"],
        token=os.environ["TOKEN_CONTRACT_ID"],
        deposit_amount=3_600_000,
        start_time=now + 5,
        end_time=now + 5 + 3_600,
        cancelable=True,
    )
)
print(f"stream_id={stream_id}")

time.sleep(35)

paid = recipient_client.withdraw_max(WithdrawMaxArgs(stream_id=stream_id))
print(f"paid={paid}")
```

The Python SDK never handles secret keys itself: `signer_from_stellar_sdk`
adapts a `stellar_sdk` keypair to the signer's `public_key()` / `sign()`
surface, and any object with that shape works. Full API:
[`sdks/python/README.md`](../sdks/python/README.md).

### Expected output (illustrative)

```text
stream_id=<next id on your deployment; 1 on a fresh contract>
paid=<about 30000>
```

`paid` is `floor(3_600_000 * elapsed / 3_600)` at the claim's ledger
timestamp — about 30,000 after the ~30 seconds of post-start accrual, a
few thousand either way depending on transaction inclusion time. It is
never 0 on success (that case reverts instead), and re-running the claim
immediately afterwards pays only the seconds accrued since. If your run
prints something wildly different, check the token's decimals and that
`start_time`/`end_time` are Unix seconds, not milliseconds.

## Verify it on an explorer

Every stream creation and claim is an ordinary Stellar transaction, so
any explorer can verify it without trusting StreamPay's frontend or
indexer. The frontend builds Stellar Expert links in
`frontend/lib/network.ts` (`explorerTxUrl` / `explorerContractUrl`); the
URL shapes are:

```text
Transaction:  https://stellar.expert/explorer/testnet/tx/<tx-hash>
Contract:     https://stellar.expert/explorer/testnet/contract/<contract-id>
Account:      https://stellar.expert/explorer/testnet/account/<G...-address>
```

(Use `public` instead of `testnet` only for a mainnet deployment you made
yourself — this repo claims none.)

To verify your quickstart run:

1. **Find the transaction hashes.** The SDK write calls return the stream
   id / paid amount, not the hash. Get the hashes from the indexer's
   stream history (`GET /streams/<id>/history` on your indexer — each
   event row carries `tx_hash`), from Soroban RPC `getEvents` for the
   contract, or from the sender/recipient account pages on the explorer
   (the two most recent contract invocations).
2. **Open the creation transaction.** Confirm it invoked `create_stream`
   on your contract id, that the token transfer pulled 3,600,000 units
   from the sender into the contract, and that a `StreamCreated` event
   carries your stream id, sender, recipient, and deposit.
3. **Open the claim transaction.** Confirm `withdraw_max` on the same
   contract, a token transfer of `paid` units from the contract to the
   recipient, and a `Withdrawn` event with the same amount. The two
   amounts plus the still-escrowed remainder must sum to the deposit.
4. **Cross-check state.** `get_stream(stream_id)` and
   `available(stream_id)` (SDK read, frontend, or
   `stellar contract invoke ... -- get_stream --stream_id <id>`) should
   show `withdrawn == paid` and accrual continuing from there.

**Regenerating the example after a testnet reset.** Testnet is reset
periodically, which wipes accounts, contracts, and transaction history —
any hash or contract id quoted from before a reset will 404, which is
why this page quotes none. To regenerate: re-fund the two accounts with
Friendbot, redeploy the contract (or re-run
[`scripts/deploy_testnet.sh`](../scripts/deploy_testnet.sh)), re-approve,
and re-run either quickstart. The fresh `stream_id` and the new
transaction hashes from step 1 are your new example; update any doc or
PR that cited the old ones in the same change.

## Anchors: cash-in and cash-out

An [anchor](./GLOSSARY.md#anchor) is where Stellar assets meet fiat.
StreamPay's contract is deliberately not involved: streams move tokens
between Stellar accounts, and the anchor legs happen before funding
(cash-in) or after claiming (cash-out), under the user's own signature.

### Cash-out (implemented client flow)

1. Recipient claims from the stream; tokens land in their Stellar
   account. This step is final and anchor-independent.
2. The client discovers the operator-chosen anchor via SEP-1
   (`stellar.toml`), checks the asset is listed and enabled in the
   SEP-24 `/info` response (fees, min/max), and optionally shows a
   SEP-38 indicative quote — labelled with its source and expiry, never
   presented as a guaranteed rate.
3. The user authenticates to the anchor (SEP-10) and completes the
   anchor's hosted SEP-24 interactive flow (KYC and bank details live
   there, never in StreamPay).
4. The client builds the payment the anchor asked for — exact asset,
   amount, destination account, and memo — and the user signs it. Memo
   or amount mistakes are the classic failure here, so the flow freezes
   those fields rather than letting them be hand-edited.
5. Status is polled from the anchor and tracked durably (normalised
   states, webhook fan-out, stale data never presented as live) per
   [OFFRAMP.md](./OFFRAMP.md). Recipe and failure taxonomy:
   [ANCHOR_OFFRAMP_RECIPE.md](./ANCHOR_OFFRAMP_RECIPE.md).

### Cash-in (anchor/wallet flow, then a normal stream)

StreamPay does not initiate SEP-24 deposits. Cash-in is: the sender
deposits fiat with an anchor through that anchor's own SEP-24 deposit
flow (or buys the asset any other way), the anchor pays the issued asset
to the sender's Stellar account, and from there funding a stream is the
ordinary approve + `create_stream` path above. The only StreamPay-side
requirements are that the sender holds the asset (trustline for issued
assets), holds enough XLM for fees/reserves, and approves the contract
for the deposit amount.

### What an anchor operator would need to integrate

Nothing StreamPay-specific — that is the point of building on SEPs. An
anchor that wants StreamPay users to cash out through it needs:

- A `stellar.toml` (SEP-1) over HTTPS publishing `TRANSFER_SERVER_SEP0024`,
  `WEB_AUTH_ENDPOINT`, and `SIGNING_KEY` (plus `ANCHOR_QUOTE_SERVER` if it
  offers SEP-38 quotes), with the signing key's ownership verifiable
  through the provider's documented process.
- SEP-10 web authentication for the accounts it serves, and a SEP-24
  transfer server: `/info` with honest per-asset fees/limits, interactive
  withdraw (and deposit, for cash-in), and transaction status endpoints
  that tolerate polling at a documented interval.
- Assets identified by code **and issuer** (never code alone), on the
  network the deployment actually uses, with corridors, KYC requirements,
  and settlement expectations documented for the operator review.
- Operationally: an escalation path for stuck `pending_anchor`
  transactions, refund behaviour for wrong-amount/wrong-memo payments,
  and rate limits that clients can respect (`Retry-After`).

The operator-side checklist — evaluation, smoke tests, go/no-go,
monitoring, rollback — is [ANCHOR_RUNBOOK.md](./ANCHOR_RUNBOOK.md). Note
its boundary: enabling an anchor in production is an operator decision
with security/compliance review, not a config flip this repo performs
for you. The registry file and `NEXT_PUBLIC_ANCHOR_HOME_DOMAIN` are how
an operator *points* a deployment at an anchor they have vetted; both
ship empty/unset.

### Honest limitations

- **No live anchor, no mainnet.** As stated up top: no configured anchor,
  no partnership, no mainnet deployment claimed. Testnet anchor behaviour
  (including any public reference anchor) proves nothing about mainnet
  liquidity, licensing, or settlement.
- **Cash-in is not a StreamPay flow.** Only the withdrawal leg has
  client code; deposits are the anchor's/wallet's business.
- **SEP-10 is a library, not a default login.** The verified-challenge
  client exists and is tested, but the shipped UI accepts a user-supplied
  token from their anchor session. Contract (C…) accounts cannot do
  SEP-10 through the current wallet adapters.
- **Quotes are indicative.** SEP-38 display quotes never set on-chain
  amounts; a firm quote or rate lock, when offered, is the anchor's
  promise with the anchor's expiry — StreamPay cannot honour it.
- **Once paid to the anchor, only the anchor can refund.** A settled
  Stellar payment cannot be reversed by StreamPay, the contract, or the
  sender. Wrong memo/amount recovery is the anchor's process.
- **KYC, jurisdiction, and fiat rails are the anchor's.** StreamPay
  performs no KYC/AML determination and holds no fiat, bank details, or
  customer data in this flow.
- **No SEP-7, no SEP-6.** Wallet URIs and the non-interactive transfer
  API are not implemented (see the standards table); integrators should
  use the wallet adapters / SDK signer callbacks and SEP-24 instead.

## Where to go next

- Contract design and invariants: [ARCHITECTURE.md](./ARCHITECTURE.md)
- Full testnet lifecycle walkthrough (CLI): [DEMO.md](./DEMO.md)
- SDKs, versions, and publishing status: [`sdks/README.md`](../sdks/README.md)
- Indexer API and operations: [`indexer/README.md`](../indexer/README.md),
  [INDEXER_OPERATIONS.md](./INDEXER_OPERATIONS.md)
- Anchor recipe, status tracking, operator runbook:
  [ANCHOR_OFFRAMP_RECIPE.md](./ANCHOR_OFFRAMP_RECIPE.md),
  [OFFRAMP.md](./OFFRAMP.md), [ANCHOR_RUNBOOK.md](./ANCHOR_RUNBOOK.md)
- Automation integrations (Zapier/Make/n8n — a different surface from this
  page): [INTEGRATIONS.md](./INTEGRATIONS.md)
