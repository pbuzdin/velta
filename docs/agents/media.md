# Media pipeline — agent notes

Extracted from AGENTS.md. Source: `app/js/media.js` +
the `[media]` server in lib.rs.

## URL resolution order (media.js)

1. **`blobfile://` custom protocol** — registered in `lib.rs`, serves
   account-dir-scoped blobs with real 206 ranges over a fixed origin, no
   TCP listener. Used once an `<img>` boot probe has proven this webview
   dispatches custom-protocol requests at all — the probe is an `<img>`,
   so a 200 vouches for the image pipeline exactly.
2. **Loopback media HTTP server** (`127.0.0.1`, ephemeral port, random
   per-launch token, account-directory-scoped, real ranges) — kept running even on the
   happy path: it is the probe-negative fallback AND the one-shot
   per-element fallback, because WebView2's media stack bypasses
   custom-protocol interception even when images through the same scheme
   load (Chromium issue). On Android this server is what `<video>`/`<audio>`
   can always rely on: the asset protocol there answers the first range
   read but fails mid-file ones, which kills demuxing of moov-at-end MP4s
   (most phone recordings).

   Hardening (do not regress): the port is ephemeral (never a fixed one —
   two Velta builds on one device raced for 20810 and the loser's media
   fell to its own CSP), so the CSP allows `http://127.0.0.1:*` in
   connect/frame/img/media-src. Any local process can reach a loopback
   port, so the 128-bit token is the access control: it is compared in
   constant time, stripped from logs (`redactMediaUrl` in media.js — the
   `media img error src=` / `media base:` lines), and concurrent
   connections are capped (`MEDIA_MAX_CONNECTIONS`). Pinned by
   tests/media-server-hardening.test.mjs and `media_token_compare_is_exact`.
3. **Asset protocol** — last resort.
4. **Wasm dist only** — if none of the above apply and
   `VELTA_PWA.wasmCore` or `localStorage velta-wasm===1`, an
   `/accounts/` path with no `..` becomes `{base}blob?p=<encoded path>`.
   The dist service worker reads the bytes from the page
   (`core.transport.readCoreFile`). A raw `/accounts/...` URL 404s at the
   site root. Same rule in `mediaFallbackUrl`. See AGENTS.md §4.2.1.

`<img>`/`<video>`/`<audio>` error handlers swap to the legacy chain once
(`mediaFallbackUrl`) before showing a failure placeholder — keep those
swaps when touching media rendering.

## Caching

Blob media is served `Cache-Control: immutable` — core blob names are
content-deduplicated, so the WebView can cache image bytes across chat
switches.

## Video posters (removed)

The WebP poster-extraction pipeline (`app/js/poster.js`,
`ensurePoster`, click-to-load) was removed post-1.4.31 — unstable and
unnecessary: `velta-video` renders a native
`<video preload="metadata" src="...#t=0.1">` with NO `controls` (Android
WebView stacks its own large centered native play button on controls
videos — double play button; controls return only in the no-lightbox
fallback via `v.controls = !videoLightboxOpener`) and WebView2/Chromium
paints frame 0 directly. The `#t` fragment forces the first-frame fetch.
`loadedmetadata` shapes the host box to the real aspect. The shell
commands `poster_cache_path`/`write_poster` were removed with it
(`read_media_bytes` stays: `attachmentBytes` in chat-view.js).

## Bubble image thumbnails

`fileUrl(path, {thumb: true})` appends `?w=720`; BOTH the blobfile
protocol and the loopback server answer with a cached 720px JPEG
thumbnail — key `sha1(path+mtime+size+w)` under `<app-data>/thumbs`,
generated in lib.rs via the `image` crate, EXIF orientation applied.
The blobfile scheme is asynchronous (`register_asynchronous_uri_scheme_protocol`);
the read, decode, and encode run in `spawn_blocking`, same as the
`rpc`, `p2p_send_file`, `resolve_content_uri`, and `read_media_bytes`
commands. Do not put that work back on the UI thread.
Animated gif/webp, non-static formats, Range requests and every failure
fall through to the original bytes, so the UI can never regress on a
failed thumbnail. Bubble images pass `thumb:true`; the lightbox never
does.

## PWA send and save

With no Tauri `invoke`, `ChatView._writeBlobForSend` writes the blob
through `transport.writeCoreFile` at `/uploads/<name>` (slashes stripped).
The core copies that path into the blobdir. Desktop and Android keep
`resolve_upload_path` plus `plugin:fs|write_file`. Several gallery images
each send as their own message. One image still stages. Voice, paste, and
crop use the same write.

Message menu **Download** (image, video, file) calls `_saveAttachment`.
A file still on the server is fetched first. Android opens the system
save dialog and `save_attachment` copies the account-scoped file to that
content URI. Desktop and the PWA save the bytes from the page.

## Outgoing photo compression (#81)

`app/js/image-compress.js` re-encodes big outgoing photos to lossy WebP in the
renderer (`createImageBitmap` -> canvas -> `image/webp`, quality 0.8) from
`ChatView._sendPendingMedia`, before the bytes are written to `uploads/`
(`resolve_upload_path`) and handed to the core. No dependency and no core
change; the core's own JPEG recode (`blob.rs`) still applies to whatever is
sent as is.

- Drawer: Image quality -> "Compress photos to save relay space" (localStorage
  `velta-compress-photos`, `"0"` = off, default on). Off is byte-exact as before.
- Format is sniffed from the bytes. Candidates: static JPEG, opaque static
  WebP, opaque PNG. Never touched: GIF, animated WebP/APNG, WebP/PNG with
  transparency, unknown formats, inputs over 64 MB, videos, files, stickers.
- Gate: size above min(256 KiB, core limit for the current Image quality;
  940 KB Standard / 130 KB Compact). Opaque PNG only when it exceeds the core
  limit (the core would turn it into a JPEG anyway).
- Over the core limit the image is scaled to the core's pixel budget (1760^2 /
  640^2) and the WebP is kept only if it fits the byte limit (quality ladder
  0.8 / 0.65 / 0.5); otherwise the original goes out and the core recodes it.
  Under the limit the WebP must be at least 10% smaller than the original.
- Any failure, or an engine whose canvas cannot encode WebP (it returns PNG),
  sends the original. EXIF is dropped only for photos that were transcoded.
- Tests: `tests/image-compress.test.mjs` (sniffing, decision function,
  keep-smaller, `compressImage` with fake decode/encode deps).

## AVIF photos

The core sends `.avif` as `Viewtype::File`, `image/avif` (`core/src/message.rs`;
its `image` crate has no AVIF decoder). Core stays unpatched; the UI does both
directions:

- Receive: `rpc-core._mapMessage` maps a File whose mime is `image/avif` or
  whose name ends in `.avif` (`format.js isAvifAttachment`) to `viewtype:
  "image"`, so the bubble, lightbox, Save image, Copy image and Forward all take
  the photo path. The core reports no dimensions for it, so the first render
  uses the unknown-size box and remembers the decoded shape. If the `<img>`
  fails to decode, the bubble swaps to the plain file chip (`fileChipHtml`).
  The shell serves `.avif` as `image/avif`; its thumbnailer cannot decode AVIF
  and falls through to the original. The chat media sheet still lists AVIF
  under Files (it queries the core by viewtype).
- Send: a still AVIF picked, pasted, dropped or shared as a photo always goes
  through `compressImage`, whatever the WebP/2k settings say, and leaves as
  WebP within the core's budget (quality ladder; if nothing fits, the smallest
  WebP, which the core can recode). Animated AVIF (`avis` brand), a WebView
  without an AVIF decoder or a WebP encoder: the original goes as a File, never
  as an Image. Sending as a file keeps the AVIF. Tests:
  `tests/avif-images.test.mjs`.

## Sender-side link previews (#88)

Drawer **Link previews** is `off` | `picture` | `fetch` (`linkPreviewMode`).
Unset and `"0"` are off; the old `"1"` is `fetch`. Only `picture` bakes.
The composer fetches the OG card (`fetch_link_preview`) and
`renderPreviewImage` paints a 480px card in Velta's dark colors (`#1c1c26`)
to WebP (JPEG if this webview's `toBlob` does not return `image/webp`).
A "Sent with Velta" chip sits in the top-right corner, with a dim fill and
a hairline border. A landscape page image is drawn at the card width and
its own height; a portrait image stays in the 220px cover band. The live
card has no chip, and its image uses `max-width: 100%` plus a max-height
so the sides are not clipped. `_sendPreviewImage` writes
`uploads/lp-<ts>.webp` (or `.jpg`) and sends it as `viewtype: image` with
the draft as the caption. The recipient does not fetch the URL. Plain-text
messages still fetch on receive only when that side is `fetch`;
image, file and video captions do not (`receiveFetchesPreview`). Invite
links, `deltachat.id`, and hosts with no dot are not fetched. Tests:
`tests/link-preview-setting.test.mjs`.

**KMP client** (`LinkPreviewFetch.kt`, shared by desktop and Android): the
same caps and redirect limit, fetched with raw sockets on the IO pool.
Three things the page does not have to deal with:

- A fetch belongs to the URL, not to the composable that asked for it
  (`LinkPreviewCache`). A caller cancelled mid-fetch — bubble scrolled out,
  link replaced while typing — only stops waiting; the fetch finishes and
  its result is cached. It used to swallow the cancellation and cache the
  abandoned fetch as "no preview", which hid that link for the session and
  sent it without its picture. A genuine failure is still a cached miss.
- One 10 s budget per request (`DeadlineInputStream`): `soTimeout` bounds a
  single read, so a server trickling bytes could hold the thread for as
  long as it liked.
- The baked card is written under `previewTempDir()`: the user's temp dir
  on desktop, `cacheDir/link-preview` on Android. `java.io.tmpdir` is not
  a place an app can write, so no card was ever saved there.

Tests: `LinkPreviewCacheTest`, `DeadlineInputStreamTest` (desktopTest).

## Voice messages

Attach → Voice message starts `MediaRecorder` (`getUserMedia({audio:true})`).
`#voice-rec` is the timer plus Cancel and Send. The blob is written to
`uploads/voice-<ts>.<ext>` and sent as `viewtype: voice` with that file.
Extension is the first recorder type the webview supports: `audio/mp4` →
`.m4a`, opus ogg → `.ogg`, else `.webm` (`voiceFileExt`). The core rejects
a Voice message with no attachment. Local groups hide the menu item (their
core rejects voice). `MessageData` has no duration; the `<audio>` element
reads it from the file. Tests: `tests/chat-account-isolation.test.mjs`.

## Several gallery images (#120)

The image picker sets `multiple`. Two or more paths each go out as
`viewtype: image` (`_sendSeparateImages` in chat-view.js). Content URIs
are copied with a distinct filename (`<ms>-<index>`) so two picks do not
overwrite one file. The pending reply is consumed once and attached to
the first image. One path still uses the caption strip, including when
the dialog returns a one-element array. The browser input can select
several images; more than one toasts that sending needs the Velta app,
because that path cannot write the files into core storage. Tests:
`tests/chat-account-isolation.test.mjs`.

## Tracking params on links (#89)

Not a media transform. `app/js/trackers.js` drops known tracker query
params when a link is pasted or opened (drawer **Strip tracking from
links**, default on). The baked preview and the voice file are separate.
Tests: `tests/trackers.test.mjs` (click ids, `hsa_` params, Spotify `si`,
X `ref_src` / `ref_url`, Amazon `linkCode`, and a clean URL left as-is).

## Path scoping

`scoped_accounts_path` and `canonical_user_path` (lib.rs) apply ONE component
rule — `media_rel_allowed` via `media_serve_allowed` — inside AppLocalData:
`uploads/`, `xfer/out/`, `accounts/xfer-in/` and `*-blobs/` dirs under
`accounts/` only, never all of `accounts/` (`dbkey.wrap`, `accounts.toml`,
`dc.db`, `p2p/identity.key` refused even when `is_pick` is true). Outside
AppLocalData, `scoped_accounts_path` refuses; `canonical_user_path` and
`stage_upload` admit only real user picks outside Velta's own dirs
(`media_pick_evidence`, never `picked::check`'s blanket AppLocalData pass).
`uploads/` is a SIBLING of `accounts/` and legitimately
holds picked attachments pre-send. Desktop picker files are copied into
`uploads/` at pick time (`resolveAttachmentPath`, chat-view.js; Android
content-URIs always were). Clipboard paste writes the bytes there on
send (`_writeBlobForSend`). Paths returned to the frontend have the
`\\?\` canonical prefix stripped (convertFileSrc percent-encodes it into
asset.localhost URLs that 404). `encrypt_upload` strips the same prefix
off the canonical `uploads/` directory before `starts_with`
(`upload_contains`). Comparing a stripped file to a `\\?\` directory
returns "path outside uploads" and the send fails. The picker used to
swallow that error and send the original file without encrypting it.

## Related

- Cleartext is permitted app-wide (network security config) so user-opened
  http links render in the in-app browser; the SPA itself never navigates
  top-level and its CSP blocks plain-http subresources, so the shell's own
  cleartext traffic stays the loopback media server.
- Composer video compression reads that server with a cross-origin Range
  fetch (`tauri.localhost` → `127.0.0.1`). The response has to expose
  `Content-Range` and send `Access-Control-Allow-Private-Network`. The
  worker asks for a software H.264 codec, except on Android, where camera-roll
  HEVC needs the hardware codec. A closed stderr pipe must not
  panic the server (`media_note`). Otherwise the original video is sent.
- Attachment size limits and large-message download flow: README
  "Downloading large messages" / "Attachment size limit".
