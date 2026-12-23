# Core + Admin Migration Toolkit

StreamPay runs on two Soroban contracts: the **core** contract (streams and
funds) and the **admin** contract (governance, templates, disputes, schedules,
and other admin actions). Older integrations used one contract id. This
toolkit finds those integrations and helps move them to the split.

## The generated routing table

The method-to-contract routing table comes from the canonical spec. Do not
maintain it by hand. The generator writes it in one step:

```sh
python3 sdks/generator/generate.py
```

Generated outputs:

| File | Purpose |
| --- | --- |
| `sdks/spec/routing.json` | Language-neutral table (`streampay-routing/v1`) |
| `sdks/typescript/src/routing.ts` | `ROUTING`, `contractsForMethod`, `methodRoutesTo` |
| `sdks/python/streampay/_routing.py` | `ROUTING`, `contracts_for_method`, `method_routes_to` |
| `sdks/rust/src/routing.rs` | `contract_for_method`, `ROUTING_JSON` |

The table lists every method with its contracts (`core`, `admin`, or both),
its `mutating` flag, the two contract descriptors, and the spec fingerprint.

`contractsForMethod` returns an empty list for an unknown name. Treat an
empty list as an error, not as "core".

`python3 sdks/generator/generate.py --check` fails when a generated file is
stale, including the routing table and SDK helpers.

## Check a project

```sh
streampay migrate check --path ./my-app
streampay migrate check --path ./my-app --json
```

`--path` defaults to the current directory. The command prints a human report
by default and a JSON report with `--json`. The JSON schema is
`streampay-migrate-check/v1`.

The report has:

- `summary`: files scanned, files with findings, error and warning counts.
- `files`: one row per scanned file with `status` (`ok` or `needs_migration`).
- `findings`: file, line, severity, code, message, and suggestion.

The command exits `1` when it finds any issue, so CI can gate on it.

Finding codes:

| Code | Meaning |
| --- | --- |
| `legacy_single_contract_config` | A config or env file sets a core id but no admin id |
| `missing_admin_contract_option` | TS `StreamPayClient` or Python `Client` has no admin id |
| `admin_method_requires_admin_contract` | An admin-only method is called without admin routing |
| `admin_method_on_core_client` | Rust `ReadClient` (core) is used for an admin-only method |
| `admin_method_on_raw_call` | `.call("...")` or `.invoke("...")` targets an admin-only method |

The checker never prints config values or secrets. It reports only file names,
line numbers, key names, and method names.

Files inside `node_modules`, `.git`, `dist`, `build`, `.next`, `coverage`,
`target`, `vendor`, and `__pycache__` are skipped. Files above 512 KiB are
skipped.

## Codemod

Dry-run is the default. The command prints a unified diff and writes nothing.

```sh
streampay migrate codemod --path ./my-app
streampay migrate codemod --path ./my-app --language typescript
streampay migrate codemod --path ./my-app --write
```

Use `--write` to apply changes. Use `--language` to limit the run to
`typescript`, `python`, or `rust` (`all` is the default). The JSON schema is
`streampay-migrate-codemod/v1`.

Patterns the codemod rewrites:

- **TypeScript**: adds `adminContractId: process.env.ADMIN_CONTRACT_ID` to
  `new StreamPayClient({ ... })` and changes `client.adminMethod(...)` to
  `client.admin.adminMethod(...)`.
- **Python**: adds `admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID")` to
  `Client(...)`, adds `import os` when needed, and changes
  `client.adminMethod(...)` to `client.admin.adminMethod(...)`.
- **Rust**: changes `ReadClient::new(...)` to `AdminReadClient::new(...)` when
  that binding is used only for admin or shared methods. If the binding also
  calls core methods, the codemod skips it and prints a warning. Split that
  client by hand.
- **`.env` files**: adds `ADMIN_CONTRACT_ID=<admin-contract-id>` next to a core
  id when no admin id exists. Replace the placeholder before you deploy.

The codemod is idempotent. A second run finds no changes and prints no diff.
Review every diff before you use `--write`. Do not commit secrets.

Some rules are only warnings or are not auto-fixed:

- A dynamic call built from a variable string is not detected.
- Admin writes in the Python SDK are read-only; use the CLI or another SDK for
  admin writes.
- Set the real admin contract id from your deployment records.

## Pairing validator

Before you send traffic, check that the admin contract points at the core
contract you expect:

```sh
streampay migrate pair \
  --core-id C... \
  --admin-id C... \
  --governor G... \
  --rpc-url https://soroban-testnet.stellar.org
```

The command simulates two admin reads through RPC:

- `core_contract()` must equal `--core-id`.
- `governor()` must equal `--governor` when you pass `--governor`.

It prints `Result: PAIRED` or `Result: MISMATCH (do not send traffic)`. The
command exits `0` only when every check passes. The JSON schema is
`streampay-migrate-pair/v1`.

Use `--network mainnet` or `--passphrase` when the RPC endpoint is not testnet.
The validator only reads. It never signs or submits a transaction.

## Example migration flow

1. Run `streampay migrate check --path . --json` and review each finding.
2. Run `streampay migrate codemod --path .` and review the dry-run diff.
3. Run `streampay migrate codemod --path . --write`.
4. Set the real `ADMIN_CONTRACT_ID` in your deployment secrets.
5. Run `streampay migrate check --path .` again. It must exit `0`.
6. Run `streampay migrate pair --core-id ... --admin-id ... --governor ...`.
7. Run your integration tests against testnet.

## Fixtures and tests

- `tools/streampay-cli/test/fixtures/migrate/legacy`: single-contract TS,
  Python, Rust, and `.env` examples. `check` must fail on this folder.
- `tools/streampay-cli/test/fixtures/migrate/migrated`: the expected migrated
  shape. `check` must pass on this folder.
- `tools/streampay-cli/test/migrate.test.ts`: check, secret redaction, codemod
  dry-run/write/idempotence, and pairing RPC tests.
- `sdks/generator/test_routing.py`: routing table freshness and SDK exports.
