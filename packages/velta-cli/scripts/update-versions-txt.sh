#!/usr/bin/env bash
# Update the rolling versions.txt that velta update reads (called by
# velta-cli.yml after a cli-v* release is published). Rewrites the channel of
# TAG and keeps the other channel; a channel missing from the current file is
# seeded from the published cli-v* releases.
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${TAG:?}"
dir="$(mktemp -d)"
stable=""
preview=""

# Keep the other channel: only start empty when there is no versions.txt yet;
# a failed download of an existing one aborts.
if gh release view cli-latest --repo "$GITHUB_REPOSITORY" \
    --json assets --jq '.assets[].name' 2>/dev/null | grep -qx versions.txt; then
  gh release download cli-latest --repo "$GITHUB_REPOSITORY" \
    --pattern versions.txt --dir "$dir"
  read_key() {
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$dir/versions.txt" \
      | tail -n1 | tr -d '[:space:]'
  }
  stable="$(read_key stable)"
  preview="$(read_key preview)"
fi

if [ -z "$stable" ] || [ -z "$preview" ]; then
  seeded="$(gh release list --repo "$GITHUB_REPOSITORY" --limit 1000 \
    --json tagName,isDraft --jq '.[] | select(.isDraft | not) | .tagName' \
    | python3 -c '
import re, sys
best = {"stable": None, "preview": None}
def key(v):
    core, _, pre = v.partition("-")
    nums = tuple(int(x) for x in core.split("."))
    if not pre:
        return (nums, 1, [])
    ids = [(0, int(i), "") if i.isdigit() else (1, 0, i) for i in pre.split(".")]
    return (nums, 0, ids)
for tag in sys.stdin.read().split():
    if not tag.startswith("cli-v"):
        continue
    v = tag[5:]
    if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?", v):
        continue
    ch = "preview" if "-" in v else "stable"
    if best[ch] is None or key(v) > key(best[ch][5:]):
        best[ch] = tag
print(best["stable"] or "-", best["preview"] or "-")
')"
  read -r seed_stable seed_preview <<< "$seeded"
  if [ -z "$stable" ] && [ "$seed_stable" != "-" ]; then stable="$seed_stable"; fi
  if [ -z "$preview" ] && [ "$seed_preview" != "-" ]; then preview="$seed_preview"; fi
fi

case "$TAG" in
  cli-v*-*) preview="$TAG" ;;
  cli-v*) stable="$TAG" ;;
  *) echo "::error::unexpected tag $TAG"; exit 1 ;;
esac

{
  echo "# Velta CLI update channels, written by velta-cli.yml."
  if [ -n "$stable" ]; then echo "stable=$stable"; fi
  if [ -n "$preview" ]; then echo "preview=$preview"; fi
} > "$dir/versions.txt"
cat "$dir/versions.txt"

if gh release view cli-latest --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
  # --clobber replaces the asset: retry transient failures so a failed
  # attempt after deletion does not leave cli-latest without versions.txt.
  uploaded=""
  for attempt in 1 2 3; do
    if gh release upload cli-latest "$dir/versions.txt" --repo "$GITHUB_REPOSITORY" --clobber; then
      uploaded=1
      break
    fi
    if [ "$attempt" -lt 3 ]; then sleep 3; fi
  done
  if [ -z "$uploaded" ]; then
    echo "::error::could not upload versions.txt to cli-latest after 3 attempts"
    exit 1
  fi
else
  gh release create cli-latest "$dir/versions.txt" --repo "$GITHUB_REPOSITORY" \
    --target "${GITHUB_SHA:-master}" --title "Velta CLI versions" \
    --notes "Rolling versions.txt for velta update. Not a CLI release." \
    --prerelease --latest=false
fi
