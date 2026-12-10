#!/usr/bin/env bash
# Launch an AppImage the way the AppImage catalog test does
# (appimage.github.io: Ubuntu 22.04, Xvfb, no network) and require a
# visible "Velta" window within 30 s. Run it inside `unshare -rn` for the
# no-network part. Usage: tools/appimage-smoke.sh path/to/Velta.AppImage
set -u
app=$(readlink -f "$1")
work=$(mktemp -d)
cd "$work"
"$app" --appimage-extract >/dev/null
export DISPLAY=:99 HOME="$work/home" XDG_RUNTIME_DIR="$work/run"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
# Same as the catalog: WebKitGTK has no GPU under Xvfb.
export WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1
Xvfb :99 -screen 0 800x600x24 >/dev/null 2>&1 &
xvfb=$!
sleep 2
(command -v icewm >/dev/null && icewm >/dev/null 2>&1) &
APPIMAGE="$app" ./squashfs-root/AppRun >app.log 2>&1 &
pid=$!
ok=0
for _ in $(seq 1 30); do
  kill -0 "$pid" 2>/dev/null || break
  if xdotool search --onlyvisible --name '^Velta$' >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
cat app.log
if [ "$ok" = 1 ]; then
  echo "OK: Velta window is visible (offline, Xvfb)"
else
  kill -0 "$pid" 2>/dev/null && echo "ERROR: no Velta window within 30 s" \
    || echo "ERROR: Velta exited before showing a window"
fi
kill "$pid" "$xvfb" 2>/dev/null
pkill -P $$ 2>/dev/null
[ "$ok" = 1 ]
