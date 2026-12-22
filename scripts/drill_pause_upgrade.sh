#!/usr/bin/env bash
# Pause + upgrade-timelock drill for issue #1015.
#
# Default (CI-safe): runs the incident-drill contract tests against the
# real core + admin contracts in the Soroban test environment —
# propose -> early-execute fails -> cancel; pause -> blocked claim ->
# auto-expiry after MAX_FREEZE_SECONDS -> claim succeeds; second
# proposal replaces and restarts the timelock; governor rotation during
# containment. No live network is touched.
#
# Live testnet rehearsal (optional): set CORE_ID, ADMIN_ID and
# GOVERNOR_SOURCE (a stellar-cli identity) and pass --testnet to drive
# the same steps against deployed testnet contracts. Record the
# transaction hashes in docs/INCIDENT_RESULTS.md afterwards; this
# script prints them but does not edit docs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ "${1:-}" == "--testnet" ]]; then
  : "${CORE_ID:?set CORE_ID to the core contract id}"
  : "${ADMIN_ID:?set ADMIN_ID to the admin contract id}"
  : "${GOVERNOR_SOURCE:?set GOVERNOR_SOURCE to a stellar-cli identity}"
  GOVERNOR_ADDRESS="$(stellar keys address "$GOVERNOR_SOURCE")"
  invoke_admin() {
    stellar contract invoke --id "$ADMIN_ID" --source-account "$GOVERNOR_SOURCE" \
      --network testnet -- "$@"
  }
  invoke_core() {
    stellar contract invoke --id "$CORE_ID" --source-account "$GOVERNOR_SOURCE" \
      --network testnet -- "$@"
  }
  echo "== pending upgrade / freeze state before drill"
  invoke_core pending_upgrade
  invoke_core is_frozen
  invoke_core frozen_until
  echo "== pause (emergency freeze)"
  invoke_admin set_frozen --caller "$GOVERNOR_ADDRESS" --frozen true
  invoke_core is_frozen
  invoke_core frozen_until
  echo "== unpause (recovery)"
  invoke_admin set_frozen --caller "$GOVERNOR_ADDRESS" --frozen false
  invoke_core is_frozen
  echo "Record the transaction hashes above in docs/INCIDENT_RESULTS.md."
  exit 0
fi

echo "Running pause/upgrade incident drill tests (local, no network)..."
cargo test -p stream-admin --lib incident_drill --locked -- --nocapture
echo "Drill passed. For a live rehearsal: CORE_ID=.. ADMIN_ID=.. GOVERNOR_SOURCE=.. bash scripts/drill_pause_upgrade.sh --testnet"
