#!/usr/bin/env bash
# devnet.sh — control the local StreamPay devnet sandbox.
#
# Wraps the Docker Compose file in infra/docker/docker-compose.devnet.yml plus
# the existing seed-local.sh flow. Requires Docker and (for seed/smoke) stellar-cli.
#
# Usage:
#   bash scripts/devnet.sh up       # start the Stellar sandbox
#   bash scripts/devnet.sh down     # stop it
#   bash scripts/devnet.sh status   # show health
#   bash scripts/devnet.sh seed     # deploy contract + seed 10 demo streams
#   bash scripts/devnet.sh smoke    # run smoke checks
#   bash scripts/devnet.sh faucet <G...>   # fund an address via Friendbot
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/infra/docker/docker-compose.devnet.yml"
RPC_URL="http://localhost:8000/soroban/rpc"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

cmd="${1:-status}"
case "$cmd" in
  up)
    command -v docker >/dev/null 2>&1 || die "docker not found — install Docker Desktop / engine first"
    say "Starting devnet sandbox"
    compose up -d
    say "Waiting for RPC health"
    for i in $(seq 1 30); do
      if curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getHealth","params":{}}' >/dev/null 2>&1; then
        info "RPC is up"; break
      fi
      [ "$i" -lt 30 ] || die "RPC did not become ready"
      sleep 2
    done
    info "Run 'bash scripts/devnet.sh seed' next."
    ;;
  down)
    compose down
    ;;
  status)
    compose ps
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth","params":{}}' && echo || echo "RPC unreachable"
    ;;
  seed)
    command -v stellar >/dev/null 2>&1 || die "stellar-cli not found — see .devcontainer/postCreate.sh"
    bash "${REPO_ROOT}/scripts/seed-local.sh"
    ;;
  smoke)
    bash "${REPO_ROOT}/scripts/devnet-smoke.sh"
    ;;
  faucet)
    addr="${2:-}"
    [ -n "$addr" ] || die "usage: devnet.sh faucet <G...>"
    curl -sf "http://localhost:8000/friendbot?addr=${addr}" -o /dev/null \
      && info "funded $addr" || die "friendbot request failed"
    ;;
  *)
    die "unknown command: $cmd (up|down|status|seed|smoke|faucet)"
    ;;
esac
