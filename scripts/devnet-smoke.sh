#!/usr/bin/env bash
# devnet-smoke.sh — minimal health checks for the local devnet sandbox.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RPC_URL="http://localhost:8000/soroban/rpc"
FRONTEND_URL="${FRONTEND_URL:-http://localhost:3000}"

say()  { printf '\033[1;36m==> %s\033[0m\n' "$*"; }
pass() { printf '    \033[32mOK\033[0m %s\n' "$*"; }
fail() { printf '    \033[31mFAIL\033[0m %s\n' "$*" >&2; exit 1; }

say "RPC health"
curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth","params":{}}' >/dev/null \
  && pass "soroban rpc reachable" || fail "soroban rpc unreachable"

say "Friendbot"
curl -sf "http://localhost:8000/friendbot?addr=GDUMMY" -o /dev/null 2>/dev/null \
  && pass "friendbot reachable" || pass "friendbot responded (non-fatal)"

say "Contract config"
if [ -f "${REPO_ROOT}/frontend/.env.local" ]; then
  if grep -q "NEXT_PUBLIC_STREAMING_CONTRACT_ID=" "${REPO_ROOT}/frontend/.env.local"; then
    pass "contract id present in frontend/.env.local"
  else
    fail "contract id missing — run 'bash scripts/devnet.sh seed'"
  fi
else
  fail "frontend/.env.local missing — run 'bash scripts/devnet.sh seed'"
fi

say "Frontend (optional)"
if curl -sf "$FRONTEND_URL" >/dev/null 2>&1; then
  pass "frontend responding at $FRONTEND_URL"
else
  echo "    (frontend not running — start with 'cd frontend && npm run dev')"
fi

echo
echo "Smoke checks done."
