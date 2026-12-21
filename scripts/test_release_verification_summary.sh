#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
command -v jq >/dev/null || { echo "jq required"; exit 1; }
printf 'fixture wasm bytes\n' > "$tmp/contract.wasm"
digest="$(sha256sum "$tmp/contract.wasm" | awk '{print $1}')"
printf '%s  streampay_contract.wasm\n' "$digest" > "$tmp/SHA256SUMS"
cat > "$tmp/metadata.json" <<EOF
{"stellar_cli_version":"28.1.0","rustc_version":"1.99.1","rust_toolchain":"1.99.1","build_date":"2026-12-20T00:00:00Z","wasm_sha256":"$digest"}
EOF
bash "$ROOT/scripts/release_verification_summary.sh" --tag v-test --commit abc123 --wasm "$tmp/contract.wasm" --metadata "$tmp/metadata.json" --sums "$tmp/SHA256SUMS" --output "$tmp/summary.md"
grep -q "$digest" "$tmp/summary.md"
grep -q 'stream-admin Wasm' "$tmp/summary.md"
printf 'tampered wasm\n' > "$tmp/tampered.wasm"
if bash "$ROOT/scripts/release_verification_summary.sh" --tag v-test --commit abc123 --wasm "$tmp/tampered.wasm" --metadata "$tmp/metadata.json" --sums "$tmp/SHA256SUMS" --output "$tmp/bad.md" 2>/dev/null; then echo "digest mismatch was accepted" >&2; exit 1; fi
if bash "$ROOT/scripts/release_verification_summary.sh" --tag v-test --commit abc123 --wasm "$tmp/missing.wasm" --metadata "$tmp/metadata.json" --sums "$tmp/SHA256SUMS" --output "$tmp/missing.md" 2>/dev/null; then echo "missing artifact was accepted" >&2; exit 1; fi
echo "release verification summary fixtures: PASS"
