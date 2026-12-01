#!/usr/bin/env bash
# Rewrite `version` and `sha256` in the pbuzdin/homebrew-velta cask
# (Casks/velta.rb) for a published release. Used by homebrew-tap.yml.
#   tools/bump-homebrew-cask.sh <cask.rb> <version> <sha256>
# Refuses a downgrade; prints "unchanged" when the cask already matches.
set -euo pipefail
CASK=$1 VER=$2 SHA=$3
echo "$VER" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "bad version: $VER" >&2; exit 1; }
echo "$SHA" | grep -Eq '^[0-9a-f]{64}$' || { echo "bad sha256: $SHA" >&2; exit 1; }
CUR=$(sed -nE 's/^  version "([^"]+)"$/\1/p' "$CASK")
test -n "$CUR" || { echo "no version line in $CASK" >&2; exit 1; }
if [ "$CUR" != "$VER" ] && [ "$(printf '%s\n%s\n' "$CUR" "$VER" | sort -V | tail -1)" = "$CUR" ]; then
  echo "refusing downgrade: cask has $CUR, asked for $VER" >&2; exit 1
fi
sed -i -E "s/^  version \"[^\"]+\"$/  version \"$VER\"/; s/^  sha256 \"[0-9a-f]{64}\"$/  sha256 \"$SHA\"/" "$CASK"
grep -q "^  version \"$VER\"$" "$CASK" && grep -q "^  sha256 \"$SHA\"$" "$CASK" || { echo "rewrite failed" >&2; exit 1; }
ruby -c "$CASK" >/dev/null
if git -C "$(dirname "$CASK")" diff --quiet -- "$(basename "$CASK")"; then echo unchanged; else echo "bumped $CUR -> $VER"; fi
