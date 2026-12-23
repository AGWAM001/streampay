# Contract split design (issue #441, PR #767)

The single streaming-payments contract outgrew Soroban's 131,072 B
contract-code limit (171,161 B optimized on `main` before the split), which
made it uninstallable. The contract is therefore split into two deployed
contracts plus a shared types crate:

| Crate | Deployed contract | Holds |
|---|---|---|
| `contracts/streaming-payments` (`streampay-contract`) | core | Stream lifecycle (create/withdraw/cancel/top-up), accrual, treasury ledger, reputation, emergency migration, storage migration, and the privileged `admin_apply` / `admin_consume_legacy_intent` entrypoints |
| `contracts/stream-admin` (`stream-admin`) | admin | Governance timelock, asset policy, treasury admin, ownership/sender transfer, rate renegotiation, sponsor, scheduled intents, disputes, oracle-admin, lineage, batch withdrawals (`withdraw_many`) |
| `contracts/stream-types` (`streampay-types`) | — (library) | Shared types, errors, and the `AdminAction` dispatch enum |

Measured optimized Wasm (stellar-cli 28.1.0, PR #767 with review fixes):
core **126,843 B**, admin **98,564 B**; budget 130,048 B each, protocol
limit 131,072 B. See `docs/WASM_SIZE.md`.

## Wiring and trust

- The admin contract is constructed with the core address and the governor
  (`__constructor(core, governor)`); both are immutable and readable via
  `core_contract()` / `governor()`.
- The governor wires core → admin exactly once with
  `set_admin_contract(caller, admin)`. The core cross-checks the admin's
  `core_contract()` and `governor()` views before storing the address, so a
  stale or mispaired admin cannot be wired by mistake. After wiring, the
  core's direct admin entrypoints are closed; privileged actions arrive
  only from the wired admin (invoker auth) via `admin_apply`.
- **One-shot wiring / recovery posture.** There is deliberately no rewire
  entrypoint: a rewire path would be a standing takeover primitive. If the
  admin contract itself must be replaced, the recovery path is the
  governance-gated core upgrade (`propose_upgrade` → timelock →
  `execute_upgrade`, which installs new core Wasm in place) or, for a
  broken admin, deploying a fresh core+admin pair and migrating state with
  the emergency migration entrypoints. The admin contract has no
  self-upgrade entrypoint in this release; treat the admin Wasm digest as
  part of the deployment's trust root and verify it before wiring
  (`scripts/deploy_testnet.sh` verifies pairing and refuses a mispaired
  cached admin).
- `policy_init(caller, admin)` is governor-gated: only the governor can
  initialise the asset policy, and the appointed policy admin must also
  authorize. There is no first-caller window. The deploy script calls it
  as part of deployment.

## Upgrading an existing (pre-split) instance

No live/mainnet instance is documented; pre-v1 deployments are
testnet-only and unsupported on mainnet (see `docs/RUNBOOK.md`). For a
bootstrapped testnet instance, the upgrade sequence is:

1. Upgrade the core Wasm in place via the timelocked governance upgrade
   (storage layout is unchanged; `storage_golden` replay covers record
   survival).
2. Deploy the admin contract constructed with `(core, governor)` and wire
   it once with `set_admin_contract` (pairing is verified on-chain).
3. **Import scheduled intents before scheduling new ones.** Pre-split
   intent records live in core storage while their escrow sits in the
   core balance. The governor calls `import_legacy_intent(caller,
   intent_id)` on the admin for each pending legacy intent; the admin
   consumes the record from the core (`admin_consume_legacy_intent`,
   wired-admin-only), verifies the params hash, indexes it under its
   sender, and bumps its id counter past the imported id. Escrow never
   moves — it was always in the core — so imported intents execute,
   cancel, and reclaim exactly like native ones. Terminal
   (executed/cancelled/expired) legacy records are not importable.
4. Re-bootstrap the rest of the admin state, which starts empty by
   design: governance signers (`governance_bootstrap`), asset policy
   (`policy_init`), and sponsor configuration. Sponsor signatures commit
   to the admin contract address, so pre-split sponsor authorizations do
   not carry over and must be re-issued. Pending governance proposals,
   policy queue entries, and pending ownership/rate proposals do not
   carry over; re-propose them.

`withdraw_all` was removed in the split (maintainer decision, PR #767):
claim-all is `recipient_streams` paging plus chunked `withdraw_many`
(≤20 streams per call) on the admin contract. See `docs/CLAIM_ALL.md`.

## Known follow-ups (test coverage)

The split deleted three core test suites that do not fit either crate
as-is; restoring them is tracked here rather than silently dropped:

- `error_surface_test.rs`: restored split-aware (issue #830) in
  `contracts/streaming-payments/src/error_surface_test.rs` and
  `contracts/stream-admin/src/error_surface_test.rs`. Every reachable branch
  in each registry fires through its real entrypoint in the owning crate with
  the exact `StreamError` asserted (admin cross-contract branches fire
  through the wired core call and assert the core trace). Both suites prove
  retired codes unreachable in either registry, reject duplicate
  `(entrypoint, condition)` pairs within a registry and cross-crate under a
  different branch name, pin the exact defensive sets (core 5, admin 6) and
  registry lengths (core 123, admin 119); a branch added without a firing
  probe fails the matrix. `docs/ERROR_SURFACE.md` is regenerated from the
  registries by the generator example.
- `schema_guard_test.rs` (1,469 lines, 1 test): restored as a
  source-derived gate, `scripts/schema_fingerprint.py`, rather than a
  cargo test in either crate — it derives the fingerprint over core +
  stream-admin + stream-types (storage keys, types, events, error codes,
  owner-labelled, variant order recorded) and compares it against
  `schema/fingerprint.json`, printing an entry-level diff on drift. It
  runs as the `schema` area of `scripts/check_generated.sh` (and rides
  the CI `events` area, the other wire-compatibility verdict over the
  same source); `npm run schema:bless` re-blesses and fails loudly if
  derivation matches zero entries, so the old silent no-op bless cannot
  recur. Seeded violations (renamed key variant, added event field,
  renumbered error, reordered variants) are proven by
  `python3 scripts/schema_fingerprint.py --self-test`. `storage_golden`
  remains complementary: committed XDR fixtures and upgrade replay.
- `migration_test.rs`: re-homed into `contracts/stream-admin/src/migration_test.rs`
  (issue #832) and driving the real core + admin pair through governance.
  It covers export/import round-trip and state replay, proof-depth boundaries
  (single, many and empty sets), tamper of amount/recipient/stream id/page
  proof, replay of a consumed proof and page, truncation/omission,
  target-not-fresh, out-of-order import, partial import retry, exact
  conservation totals, and governance timelock/unauthorized attempts. Core
  exposes `migration::{leaf_hash, merkle_root, node_hash, record_key,
  record_value}` and `StreamFeeRecord` only under `cfg(test)`/`feature =
  "testutils"`, so no production Wasm code or public API is added. An
  optimized Wasm size measurement could not be produced in the contributor
  environment (stellar-cli v30 unavailable); the PR states this limitation.
- Smaller losses: 3 schedule operation-ordering golden tests (goldens
  remain in core, orphaned), 2 lineage tests, and a handful of
  dust/reputation/differential tests. `governance_property_test.rs` was
  recovered inside the admin governance suite.
