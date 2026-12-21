#!/usr/bin/env bash
# devnet-faucet.sh — fund a Stellar address on the local devnet via Friendbot.
# Usage: bash scripts/devnet-faucet.sh <G...>
set -euo pipefail
addr="${1:-}"
[ -n "$addr" ] || { echo "usage: $0 <G...>" >&2; exit 1; }
curl -sf "http://localhost:8000/friendbot?addr=${addr}" -o /dev/null \
  && echo "funded ${addr}" || { echo "friendbot request failed" >&2; exit 1; }
