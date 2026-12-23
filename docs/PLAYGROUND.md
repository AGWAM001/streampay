# Interactive Docs Playground

The playground at `/playground` is a live Testnet console for every StreamPay
contract method. It reads the canonical spec, so the method list and argument
forms stay in step with the contracts.

## What it does

- **Method explorer**: tabs for the **core** and **admin** contracts. Search by
  method name or description. Shared methods appear under both tabs and carry a
  `shared` badge. Write methods carry a `write` badge.
- **Typed forms**: each argument renders from the spec, including nested
  structs, vectors, options, enums, and unions. Validation runs the same ScVal
  encoder as the transaction builder before any RPC call.
- **Simulate then submit**: simulation shows the transaction XDR, minimum
  resource fee, footprint, return value, and emitted events. Submit asks for a
  signature, sends the transaction, waits for inclusion, and shows the result
  plus a Stellar Expert Testnet link.
- **Signers**: use the connected wallet or generate an ephemeral Testnet
  keypair. The ephemeral keypair lives only in a React ref in browser memory.
  Use **Fund with Friendbot** to top up its public account on Testnet.
- **Copyable snippets**: TypeScript, Python, Rust, and curl for the current
  method, arguments, contract ids, and (after simulation) the unsigned
  transaction XDR.
- **Shareable URL**: the page reads initial state from the query string and
  shows a share link that carries the method, sanitized arguments, and public
  contract/source addresses. It never carries keys or seeds.

## Testnet safety gate

The page evaluates the safety gate before it renders the form. The playground
refuses to render when any of these is true:

- `NEXT_PUBLIC_NETWORK` is `PUBLIC`.
- The RPC URL is a mainnet/unknown host instead of an explicit Testnet or local
  host.
- The configured passphrase is not the Testnet passphrase or the local
  standalone passphrase.

`assertTestnetPassphrase` throws for the Stellar public-network passphrase and
for unknown passphrases. The submit and simulate paths call it before they
build or sign a transaction. Mainnet is never accepted.

## Ephemeral key handling

- `Keypair.random()` creates the keypair in the browser.
- The secret stays in `ephemeralKeypairRef`. React state holds only the public
  `G...` address.
- The secret is not written to `localStorage`, `sessionStorage`, IndexedDB, the
  URL, or any server request.
- **Clear key** drops the ref. Leaving the page also clears the ref.
- The funding proxy receives only the public address. It rejects request bodies
  that contain secret-like field names and never logs request data.

## Funding proxy

`POST /api/playground/fund` funds one ephemeral Testnet account through the
fixed Stellar Testnet Friendbot URL: `https://friendbot.stellar.org`.

Request body:

```json
{ "address": "G..." }
```

Success response (`200`):

```json
{
  "ok": true,
  "funded": true,
  "address": "G...",
  "network": "testnet",
  "friendbot": "https://friendbot.stellar.org",
  "hash": "optional-friendbot-tx-hash"
}
```

Responses carry `Cache-Control: no-store`. Failures:

| Status | Meaning |
| --- | --- |
| `400` | Bad JSON, secret-like field present, or invalid `G...` address |
| `403` | Network config is PUBLIC, passphrase is not Testnet, or RPC URL is not Testnet/local |
| `429` | Rate limit reached; `Retry-After` gives seconds to wait |
| `502` | Friendbot request failed |

Rate limiting is a fixed window per client IP and address. The defaults are 5
requests per 60 seconds. Set these server environment variables to change it:

- `PLAYGROUND_FUND_RATE_LIMIT` (default `5`)
- `PLAYGROUND_FUND_WINDOW_MS` (default `60000`)

The proxy calls only the fixed Friendbot URL. It does not accept a target URL
from the request.

## Shared URL state

The URL query carries:

- `contract`: `core` or `admin`
- `method`: method name
- `args`: base64url JSON of sanitized argument values
- `contract_id` (optional): public contract id
- `source` (optional): public source account

Before encoding, the state codec removes fields whose names contain `secret`,
`seed`, `private`, `mnemonic`, `password`, `passphrase`, `signing_key`, or
`spending_key`. It also strips Stellar secret-seed strings (`S...`) from all
string values and drops secret-shaped contract/source values. A malformed URL
is ignored and the page falls back to defaults.

`window.location.search` is the only persistence. The page uses no browser
storage, so a shared link cannot leave a key behind.

## Configuration

The playground uses the existing frontend environment:

- `NEXT_PUBLIC_NETWORK=TESTNET`
- `NEXT_PUBLIC_SOROBAN_RPC_URL=https://soroban-testnet.stellar.org`
- `NEXT_PUBLIC_STREAMING_CONTRACT_ID` (core contract id)
- `NEXT_PUBLIC_ADMIN_CONTRACT_ID` (admin contract id)

Both contract ids are editable in the form. Set them from your deployment
records. Do not hardcode mainnet ids.

## Tests and checks

```sh
cd frontend
node --experimental-strip-types --test test/playground.test.ts
npm run typecheck
node scripts/check-theme-colors.mjs
node scripts/check-signing-scope.mjs
node scripts/check-i18n-strings.mjs
```

`frontend/test/playground.test.ts` covers:

- core/admin method catalog and search
- URL round-trip and secret/seed stripping
- no browser storage and no secret in page state
- typed argument validation
- four snippet languages
- mainnet passphrase and RPC hard rejection
- fixed-window funding rate limit
- funding proxy success, errors, rate limit, and secret-field rejection
- accessibility hooks (`label`, `aria-label`, `aria-pressed`, `role="alert"`,
  `role="status"`, `aria-live="polite"`)

## Manual Testnet checklist

1. Start the frontend with Testnet env values.
2. Open `/playground` and confirm the method explorer shows core and admin
   methods.
3. Choose `core.get_stream`, enter a stream id, and press **Simulate**. Confirm
   the fee, return value, and events appear.
4. Open **Ephemeral Testnet key**, press **Generate ephemeral key**, then
   **Fund with Friendbot**. Confirm the public address is funded on Testnet.
5. Pick a simple write method, simulate, then **Sign and submit with ephemeral
   key**. Confirm the explorer link opens the Testnet transaction.
6. Connect a wallet and repeat step 5 with the wallet signer.
7. Copy the share link and open it in a new tab. Confirm the method and
   arguments restore, and the URL has no secret or seed.
8. Set `NEXT_PUBLIC_NETWORK=PUBLIC` and reload. Confirm the page refuses to
   render the form.
