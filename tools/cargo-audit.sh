#!/usr/bin/env bash
# Runs cargo-audit on the shipped shell/CLI lockfiles, ignoring only the
# advisories listed in tools/audit-allowlist.txt (#55). Fails on anything new.
# tools/audit-allowlist.txt is kept in sync with core/deny.toml [advisories].ignore
# by tests/cargo-audit-allowlist.test.mjs (core/Cargo.lock is checked by
# cargo-deny on velta-core).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
args=()
while read -r id _; do
  [[ -z "$id" || "$id" == \#* ]] && continue
  args+=(--ignore "$id")
done < "$root/tools/audit-allowlist.txt"
rc=0
for d in velta-app/src-tauri velta-kmp/native/rpc-shim packages/velta-cli; do
  echo "== cargo audit: $d"
  cargo audit --file "$root/$d/Cargo.lock" "${args[@]}" || rc=1
done
exit $rc
