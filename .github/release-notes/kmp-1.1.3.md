# Velta KMP 1.1.3

Preview build of the Kotlin Multiplatform + Compose client at the same commit as Velta 1.5.18. Pre-release — for testing beside the main Velta app (`org.velta.kmp` installs beside `org.velta`, never over it). Prerelease flag keeps GitHub's `/releases/latest` slot on the Tauri release.

Android `versionName` is **1.1.3**; desktop `packageVersion` is **1.1.3** (previous preview was `1.1.2-preview` / `1.1.2`).

### Highlights since 1.1.2-preview

- **Saved files, video and voice playback decrypt properly on Android.** Saving attachments to Downloads, opening them and playing in-app video or voice messages now unseal VLTA-encrypted blobs instead of handing you ciphertext (#1087).
- **Push wake-ups are reliable and race-free.** UnifiedPush wake-ups run in a JobScheduler job that survives connector unbind and run even with background connection off (#998), with the push-fetch rerun race closed (#1000).
- **Correct message chronology and paging.** Live backfill messages stay in canonical `(timestamp, id)` order instead of jumping below newer messages (#1081); stale core-death reports are ignored and overlapping older pages are kept (#1023); fewer RPC round trips on paging, search and session resume paths (#1017).
- **Channels and group management.** Subscriber counts on owned channels (#1051).
- **Relays.** Smart relay pool with two active relays plus standby, karma failover and keepalive (#1058); relay probes also check `/.well-known/velta-relay-health` (#1059). Pool no longer force-promotes an unhealthy send pin or lets re-enabling a standby evict a healthy active relay, and sending attribution skips paused relays (#1110). Pool karma now rates time in each health state, blends in core's SMTP score, rewards `send_ok` on KMP too, respects OS offline/network-transition state and requires 2 clean observations before auto-swap (#1122); graduated cold standbys keep their streak while parked and swap back in on hard-down failovers, with paused/resumed transports applied to running IMAP loops via debounced IO apply (#1128).
- **App lock on Privacy & security.** Biometric lock, PIN and auto-lock controls moved from Profiles to Privacy & security beside storage and encryption state, matching web (#1113). Fast lock → unlock and lock during startup no longer drop the unlock connection or stop a live core (#1138).
- **Unseal and lock plaintext fixes.** Saving, opening and playing attachments unseal with the in-memory session key again (a regression read the removed `VELTA_DB_KEY` env, #1118), and plaintext open-docs names are capped in UTF-8 bytes so long non-Latin filenames work. Locking or stopping core wipes plaintext unseal, opened-document and edit scratch directories after core stop and discards unseals still finishing (#1120); process start also wipes leftovers from a crash or OS kill. Decrypted attachment copies are also removed when the message is deleted (#1148), and `.html` attachment previews read unsealed bytes (#1136).
- **Webxdc on Android.** Archive reads and `.xdc` downloads moved off JSON-RPC (#1018, #1012). App bubbles and open screens show the app's icon and name, screens have a header with Back and Close buttons, and closing an app returns to the same chat scroll position (#1154).
- **Look and language.** Canonical icon set (104 → 90 glyphs, shared Biticon QR) applied across KMP screens (#1027, #1032, #1035, #1039); light-theme accent/selection harmonized (#1065); missed video-send and KMP download/storage strings translated into French and Russian (#1063).

### Core and hardening

- Shared core quilt is **416 operations across 56 files** on core **2.73.0**, including full-text fields and untruncated plain-text edit support (#1095, #1097), chat message-index endpoints (#1011, #1017), reaction-note cleanup (#1048), relay retry/pin/karma fixes (#1122) and debounced apply of paused-transport toggles to running IO (#1128).
- Shim DB-key/storage handling tightened: in-memory DEK handoff, db-key rollback/use-key guards and store read errors propagated (#1086); Dash `xfer_offer` validates offer paths and Dash identity/offer loads fail closed on read/decode errors (#1104). `velta-xfer` also bounds provider slots/handshakes (#1094), caps and immediately rejects excess queued connections per peer (#1119) and gates storage on the session lock flag where set (#1101, #1104).

### Assets (when published from tag `kmp-1.1.3`)

- Minified arm64 release APK (`Velta-KMP-1.1.3-arm64.apk` on the release; CI artifact `velta-kmp-arm64-release-apk`), fallback-signed with the shared `debug.keystore` so it installs over older KMP previews.
- Desktop app zips from the same `build-kmp.yml` manual run: `velta-kmp-windows-x64.zip`, `velta-kmp-linux-x64.zip`, `velta-kmp-macos-arm64.zip` and `SHA256SUMS.txt` (desktop builds remain experimental and unsigned/not notarized).
