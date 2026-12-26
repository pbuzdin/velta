#!/usr/bin/env bash
# Build package-manager artifacts from built binaries:
#   build-packages.sh VERSION LINUX_BIN MAC_BIN WIN_EXE ANDROID_BIN OUT_DIR
# Produces (next to SHA256SUMS-packages.txt):
#   velta-V-linux-x86_64.tar.gz, velta-V-macos-arm64.tar.gz (contain `velta`)
#   velta-V-windows-x86_64.zip (contains velta.exe)
#   velta-cli_V_amd64.deb (Debian/Ubuntu x86_64) and velta-cli_V_aarch64.deb (Termux arm64)
set -euo pipefail

if [ "$#" -ne 6 ]; then
  echo "usage: $0 VERSION LINUX_BIN MAC_BIN WIN_EXE ANDROID_BIN OUT_DIR" >&2
  exit 2
fi

VER="$1"
LINUX_BIN="$2"
MAC_BIN="$3"
WIN_EXE="$4"
ANDROID_BIN="$5"
OUT_DIR="$6"

for f in "$LINUX_BIN" "$MAC_BIN" "$WIN_EXE" "$ANDROID_BIN"; do
  [ -s "$f" ] || { echo "missing binary: $f" >&2; exit 1; }
done

mkdir -p "$OUT_DIR"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/linux" "$STAGE/macos"
install -m 0755 "$LINUX_BIN" "$STAGE/linux/velta"
install -m 0755 "$MAC_BIN" "$STAGE/macos/velta"
tar -czf "$OUT_DIR/velta-$VER-linux-x86_64.tar.gz" -C "$STAGE/linux" velta
tar -czf "$OUT_DIR/velta-$VER-macos-arm64.tar.gz" -C "$STAGE/macos" velta

python3 - "$WIN_EXE" "$OUT_DIR/velta-$VER-windows-x86_64.zip" <<'PY'
import sys
import zipfile

src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.write(src, arcname="velta.exe")
PY

build_deb() {
  local arch="$1" bin="$2" prefix="$3" out="$4"
  local root="$STAGE/deb-$arch"
  mkdir -p "$root/DEBIAN" "$root$prefix/bin"
  install -m 0755 "$bin" "$root$prefix/bin/velta"
  {
    echo "Package: velta-cli"
    echo "Version: $VER"
    echo "Section: utils"
    echo "Priority: optional"
    echo "Architecture: $arch"
    if [ "$arch" = "amd64" ]; then
      echo "Depends: libdbus-1-3"
    fi
    echo "Maintainer: pbuzdin <pbuzdin@users.noreply.github.com>"
    echo "Homepage: https://github.com/pbuzdin/velta"
    echo "Description: Velta CLI and TUI"
    echo " Minimal, secure command-line and terminal UI for Velta."
  } > "$root/DEBIAN/control"
  chmod 0644 "$root/DEBIAN/control"
  find "$root" -type d -exec chmod 0755 {} +
  dpkg-deb -Zxz --root-owner-group --build "$root" "$out"
}

# Android has no writable /usr: Termux packages install under the app prefix.
build_deb amd64 "$LINUX_BIN" /usr "$OUT_DIR/velta-cli_${VER}_amd64.deb"
build_deb aarch64 "$ANDROID_BIN" /data/data/com.termux/files/usr "$OUT_DIR/velta-cli_${VER}_aarch64.deb"

(
  cd "$OUT_DIR"
  sha256sum \
    "velta-$VER-linux-x86_64.tar.gz" \
    "velta-$VER-macos-arm64.tar.gz" \
    "velta-$VER-windows-x86_64.zip" \
    "velta-cli_${VER}_amd64.deb" \
    "velta-cli_${VER}_aarch64.deb" > SHA256SUMS-packages.txt
  sha256sum -c SHA256SUMS-packages.txt
)
