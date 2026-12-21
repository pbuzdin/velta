# DevTools switch — ARCHIVED

**Status: removed and archived (2026-12-20, PR #893).** Not built, not
shipped. Nothing imports or compiles the files here.

## What it was for

The Velta Diagnostics chat's action bar had a **DevTools** switch
(introduced in v1.4.27) for debugging a running build without a rebuild:

- **Desktop:** opened or closed the WebView inspector of the main window
  (`open_devtools()` / `close_devtools()`; the `devtools` cargo feature of
  Tauri is enabled in all builds).
- **Android:** flipped `WebView.setWebContentsDebuggingEnabled`, so the
  WebView shows up in `chrome://inspect` over USB. That static call must run
  on the Android UI thread; calling it from a Rust worker threw "Java
  exception was raised during method invocation" (issue #12), so Rust posted
  the flag through `org/velta/DevTools.kt`, which hops to the main looper.
- **PWA:** the switch was hidden (#458), since there is no shell behind it.

The switch was not persisted: it started unchecked on every launch and
nothing re-applied it at boot. PR #893 removed Copy, Copy link, Logging and
DevTools from the Diagnostics bar at Pavel's request, and the now-unreachable
DevTools code was archived here.

## What is here

| File | What |
|---|---|
| `DevTools.kt` | `org.velta.DevTools` (moved from `velta-app/src-tauri/gen/android/app/src/main/java/org/velta/`) |
| `set_devtools.rs` | The `set_devtools` Tauri command with its doc comment, verbatim from `velta-app/src-tauri/src/lib.rs` (it was also listed in `generate_handler!`) |
| `devtools-switch-ui.js.txt` | The switch markup and its change handler from `app/index.html` / `app/js/app.js` |

Full history: `git log -- velta-app/src-tauri/gen/android/app/src/main/java/org/velta/DevTools.kt`.

## What still works without it

- Desktop: **Alt+right-click** on a chat row still opens the WebView menu
  with Inspect. The `devtools` cargo feature stays in
  `velta-app/src-tauri/Cargo.toml`.
- Desktop CDP: start the app with
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223`
  (`docs/agents/android-shell.md`, "Desktop (Windows) shell debugging").
- Android: debug builds of the WebView are inspectable through
  `chrome://inspect` only if the WebView enables it by default for debuggable
  apps; release builds no longer have an in-app way to turn remote
  debugging on.

## Restoring

1. Copy `DevTools.kt` back to
   `velta-app/src-tauri/gen/android/app/src/main/java/org/velta/DevTools.kt`.
2. Paste `set_devtools.rs` back into `velta-app/src-tauri/src/lib.rs` (next
   to `read_log_file`) and add `set_devtools` to `tauri::generate_handler![…]`.
3. Put the switch and handler from `devtools-switch-ui.js.txt` back into
   `app/index.html` (`#diagnostic-actions`) and `openDiagnosticsChat()` in
   `app/js/app.js`, or wire them into another settings surface. Restore the
   `"DevTools"` locale entries if a label is needed.
4. `cargo check` the Tauri shell (desktop and Android target) and run
   `node --test tests/*.test.mjs`.
