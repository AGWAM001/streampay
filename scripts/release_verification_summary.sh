#!/usr/bin/env bash
set -euo pipefail
usage(){ echo "usage: $0 --tag TAG --commit SHA --wasm FILE --metadata FILE --sums FILE --output FILE [--previous-tag TAG] [--previous-digest SHA]"; }
tag="" commit="" wasm="" metadata="" sums="" output="" previous_tag="" previous_digest=""
while [ "$#" -gt 0 ]; do
 case "$1" in
  --tag) tag="$2"; shift 2;; --commit) commit="$2"; shift 2;; --wasm) wasm="$2"; shift 2;;
  --metadata) metadata="$2"; shift 2;; --sums) sums="$2"; shift 2;; --output) output="$2"; shift 2;;
  --previous-tag) previous_tag="$2"; shift 2;; --previous-digest) previous_digest="$2"; shift 2;;
  -h|--help) usage; exit 0;; *) usage >&2; exit 2;;
 esac
done
[ -n "$tag" ] && [ -n "$commit" ] && [ -n "$wasm" ] && [ -n "$metadata" ] && [ -n "$sums" ] && [ -n "$output" ] || { usage >&2; exit 2; }
for file in "$wasm" "$metadata" "$sums"; do [ -s "$file" ] || { echo "missing or empty release input: $file" >&2; exit 1; }; done
command -v sha256sum >/dev/null || { echo "sha256sum is required" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
actual="$(sha256sum "$wasm" | awk '{print $1}')"
expected="$(awk 'NF {print $1; exit}' "$sums")"
metadata_digest="$(jq -r '.wasm_sha256 // empty' "$metadata")"
[ "$actual" = "$expected" ] || { echo "SHA256SUMS mismatch: artifact=$actual sums=$expected" >&2; exit 1; }
[ "$actual" = "$metadata_digest" ] || { echo "release metadata digest mismatch: artifact=$actual metadata=$metadata_digest" >&2; exit 1; }
size="$(wc -c < "$wasm" | tr -d ' ')"
stellar="$(jq -r '.stellar_cli_version // "not recorded"' "$metadata")"
rustc="$(jq -r '.rustc_version // "not recorded"' "$metadata")"
toolchain="$(jq -r '.rust_toolchain // "not recorded"' "$metadata")"
built="$(jq -r '.build_date // "not recorded"' "$metadata")"
{
 echo "## Reproducible-build verification"
 echo
 echo "| Field | Verified value |"
 echo "|---|---|"
 echo "| Release tag | $tag |"
 echo "| Source commit | $commit |"
 echo "| Build timestamp (UTC) | $built |"
 echo "| Rust toolchain | $toolchain (rustc $rustc) |"
 echo "| stellar-cli | $stellar |"
 echo "| Contract Wasm | streampay_contract.wasm ($size bytes) |"
 echo "| SHA-256 | $actual |"
 if [ -n "$previous_tag" ] && [ -n "$previous_digest" ]; then echo "| Previous release | $previous_tag — $previous_digest |"; else echo "| Previous release | Not available (first release or no prior tag) |"; fi
 echo
 echo "### Reproduce and compare"
 echo
 echo "    git clone https://github.com/Neziahtech/streampay.git"
 echo "    cd streampay && git checkout $tag"
 echo "    scripts/reproducible_build.sh --ref $tag"
 echo "    scripts/verify_reproducible_build.sh $tag $actual"
 echo
 echo "The release workflow double-builds the contract in independent clean build trees. The reproducibility report compares Wasm bytes and extracted interface JSON. This summary is generated only after the digest matches both SHA256SUMS and release-metadata.json."
 echo
 echo "### Artifact coverage"
 echo
 echo "- Included and verified: streampay_contract.wasm."
 echo "- Not included in this release: stream-admin Wasm. It is not represented by this digest. To build it separately, run: (cd contracts/stream-admin && stellar contract build), then verify its output independently."
 echo
 echo "### Provenance and supporting evidence"
 echo
 echo "- [Release assets and signed attestation](https://github.com/Neziahtech/streampay/releases/tag/$tag)"
 echo "- [Build provenance attestations](https://github.com/Neziahtech/streampay/attestations)"
 echo "- [SBOM and VEX workflow](https://github.com/Neziahtech/streampay/actions/workflows/sbom-vex.yml)"
 echo "- [Reproduction guide](https://github.com/Neziahtech/streampay/blob/$tag/docs/REPRODUCING.md)"
 echo
 echo "A matching digest proves byte-for-byte identity with the release artifact; it does not prove the contract source is free of logical or economic defects."
} > "$output"
echo "Verification summary generated: $output ($size bytes, sha256:$actual)"
