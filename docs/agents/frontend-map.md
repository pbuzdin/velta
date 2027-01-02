# Frontend file map (app/) — agent notes

Extracted from AGENTS.md §5.1: the per-file map of `app/` (every `app/js/*` module annotated).

### 5.1 Frontend (`app/`)

- `app/js/transport.js` is the central adapter. It probes, in order:
  1. Android WebView native bridge (`window.VeltaBridge`)
  2. Tauri IPC (`window.__TAURI__`)
  3. opt-in worker-wasm core (PWA only; the retired `ws://127.0.0.1:20808`
     service probe was removed — unauthenticated listener)
  4. `MockCore` fallback
- `app/js/rpc-core.js` wraps any transport with a JSON-RPC client, maps core
  events to UI events, and exposes the same API surface as `mock-core.js`:
  multi-account (`getAllAccounts`/`switchAccount`/`addAccountWithQr` — a
  failed configure there re-selects the previous account so no stray is
  left selected, #99; `deleteAccount` wraps `remove_account` with
  switchAccount's epoch boundaries, #100; the `syncOnlyActive` flag funnels
  all IO through `_startIo`, #101), the
  relay surface (see docs/agents/relays.md), second-device backup transfer
  (`provideBackup`/`getBackupQrSvg`/`addAccountWithBackup`/`importBackup`;
  `get_backup` does not start IO — `addAccountWithBackup` calls `start_io`
  only after the import resolves, then emits `account-changed` without
  bumping the epoch, #118),
  backup export (`exportBackup` -> core `export_backup`, directory +
  optional passphrase, progress on `imex-progress`), autorelay onboarding
  (`initTransports` -> core `init_transports`; the core probes its built-in
  relay pool and configures the fastest, then grows the profile to ~3
  transports from IMAP idle hooks — wired into the splash "Autopick the
  fastest relay" button),
  vCard (`parseVcard`/`importVcard`/`makeVcard`), `getMessageHtml` (original
  body behind "Show Full Message…"), `createQrSvg`. Chat fulltext
  search (`searchMessages` -> core `search_messages`; wired into the Search-in-chat modal), pinned messages (`pinMessage`/`getPinnedMessages`, core 2.59+ API). Wire types are
  normalized here (drawer ids are always strings; `switchAccount` coerces to
  u32). KEEP the **account-isolation contract**: `account-changing` fires
  synchronously at the start of every account transition (the app tears down
  chat/popups/drawer/search), `account-changed` fires in a `finally` after
  selection succeeds or fails; every multi-step RPC captures its entry
  accountId and drops cache writes/UI events/async decoration when the epoch
  no longer matches; foreign or unattributed events (`contextId`) never
  mutate state; ChatView sessions are invalidated by `close()` and the
  epoch; unsent text/replies are drafts keyed by (account, chat);
  `closeAllPopups()` settles confirmations (dismissal = cancel). Pinned by
  the tests in §7.2.
- **Event long-poll contract** (rpc-core): the backend parks `get_next_event`
  until an event exists and hands each event to exactly one waiter; polls
  use a dedicated 240 s backstop (`eventPollTimeoutMs`), and an expired
  poll's entry stays registered so its late response is dispatched, not
  dropped. Don't replace it with a normal `_call`. (Pinned by
  `tests/rpc-event-poll.test.mjs`.)
- **Mid-session auto-reconnect** (1.4.11, app.js `velta-core-disconnected`):
  retry `core.reconnect()` forever with 1 s doubling backoff capped at 15 s,
  then re-fire `velta-core-status` connected — `transport.reconnect()` alone
  does NOT set the status pill — and refresh the chat list. While down, the
  rpc-core poll loop ramps delay 250 ms per consecutive failure (cap 5 s)
  and logs the failure on the first and every 20th attempt only.
- **Connectivity gate on core IO** (#28): the webview's `online`/`offline`
  events (plus `navigator.onLine` at boot) drive `RpcCore.setNetworkIo` —
  offline pauses the core's IMAP/SMTP loops (`stop_io_for_all_accounts`)
  instead of letting them hammer a dead network, online resumes with a
  `maybe_network` nudge; `reconnect()` re-pauses when the device is still
  offline. Both transitions announce in the Diagnostics chat. No-op on
  mock cores. An interface-up-router-dead state still reads online — the
  core's own retry handling covers that. (Pinned by
  `tests/network-io-gate.test.mjs`.)
- `app.js` owns the chat list, navigation, modals, the diagnostics chat and
  the PWA shell, plus a DOM-budget watchdog. KEEP: boot is stage-isolated —
  drawer + menu bind first and set `uiLive`; later-stage failures log and
  boot continues; `openChat` returns early when the ChatView stage failed;
  the outer catch shows the splash when `!uiLive`; `js/boot-net.js` loads
  before every other script (CSP forbids inline scripts) routing
  errors/unhandledrejection into the Diagnostics sink once app.js is alive,
  into the static `#boot-error` banner before that. Startup RPC chain
  (#46): boot's retrying `getAccount` is THE account fetch — `refreshAccounts`
  takes it as `knownAccount` instead of issuing a second one; chat-list
  paint never awaits fingerprints (avatars render initials/plain color and
  re-render when `fingerprintFor` resolves). Subsystem notes:
  docs/agents/relays.md (relay line/detail/manager), onboarding (splash,
  second device). Chat-list **Delete chat** calls `deleteChat` → core
  `delete_chat` and the chat leaves the list (#34). A group or an in/out
  broadcast leaves first (`leaveGroup` → `leave_group`, error swallowed)
  so the member-removed notice goes out; mailing lists and 1:1 chats do
  not (#145). `deleteMessages` only
  clears rows; the in-chat **Clear history** action feeds it `getMessageIds`
  (ids only, #47 — it never loads the full messages). A
  `p2p:` chat is forgotten with `removePeer` — do not send that string id
  to `delete_chat`. Pinned by `tests/rpc-account-isolation.test.mjs`.
- **Chat-list categories bar** (1.4.52, #57): `#chat-categories` chip row in
  `index.html` between the relay zone and `#chat-list` — All / People /
  Groups / Channels / Bots / System. `chatCategoryOf` and the swipe axis
  lock `swipeCategoryStep` are exported from `rpc-core.js` (NOT
  `components.js` — it extends `HTMLElement` and is not node-importable for
  tests); filtering runs via `visibleChats()` inside `renderChatList`
  (`state.chats` stays the unfiltered source). The People/Bots split reads
  contact bot flags from a LAZY `state.contactBots` map — one `getContacts`
  call fetched the first time a People/Bots view needs them (#46 budget;
  since #77 that includes a boot-RESTORED People/Bots category, which
  `visibleChats()` kicks itself — otherwise restored views classify bots
  as people); unknown contacts count as people. Since 1.4.84 the map is
  per account (`state.contactBotsAcct`; contact ids are account-local) and
  `setChatCategory` re-fetches it (`ensureContactBots(true)`) every time
  People/Bots is chosen, so a profile switch or a contact newly flagged bot
  is picked up. Active chip persists in
  `localStorage["velta-chat-category"]`; `syncChatCategoryBar` hides the bar
  for every side view — and entirely (#80) when every special category is
  disabled (a lone "all" chip is noise). Category VISIBILITY is
  user-configurable (#75):
  drawer → "Chat categories" (same details-checkboxes pattern as Bottom bar
  buttons) stores disabled cats in `localStorage["velta-cats-hidden"]`;
  "all" is always on, hidden cats drop their chips (`b.hidden`),
  a persisted active cat that gets disabled falls back to "all"
  (self-healing guard inside `syncChatCategoryBar`), and the swipe walks
  visible chips only (`!b.hidden` filter). Mobile-only swipe (left/right = next/previous chip)
  attaches only under `matchMedia("(pointer: coarse)")`, is axis-locked
  (48px + 1.4× horizontal dominance), swallows the gesture's follow-up click
  and no-ops past either end. KEEP: the bar code must live INSIDE the
  app.js slice that contains `renderChatList` — `tests/app-account-isolation`
  runs app.js as slices between marker comments, and module-level code in
  the relay-pull region (~line 620) is invisible to the harness. Pinned by
  `tests/categories-bar.test.mjs`.
- `app/js/chat-view.js` owns the conversation history (virtualized via
  virtual-scroller), composer, selection mode and the delete dialog, plus the pinned-message tray under the chat head (`_refreshPinnedBar`, fed by `pinned-changed` events AND — #69 — debounced re-checks on `msgs-changed`/`msgs-deleted`: the core's tombstone REPLACE clears a pin WITHOUT a `MessageUnpinned` event, and core `MsgDeleted` (explicit/remote/ephemeral deletions) maps to `msgs-deleted`+`msgs-changed` in rpc-core — unmapped, remote deletions never reached the UI at all). #157: a chat you cannot post in (`can_send` false — someone else's channel) still shows the tray, without the ✕ unpin buttons and without a Pin/Unpin menu chip. Composer send keys (1.4.52, #56): Enter sends while the `velta-send-enter` drawer setting is on (default); with it OFF, Ctrl/Cmd+Enter sends instead and plain Enter inserts a newline; Shift+Enter is always a newline and IME composition never sends. KEEP:
  rows must NOT get `content-visibility` (the scroller measures mounted rows
  itself; collapsing desyncs its height cache — scroll jumps on remount);
  a near-bottom send calls `_scrollBottomSettling` (one smooth scroll can
  stop in the bottom spacer while the scroller relayouts — VENDORISSUES #18);
  `onItemHeightDidChange` runs after `replaceWith` in `onMsgUpdated` (the
  scroller measures the mounted child; an earlier notify keeps the old height);
  day chips render inside the first message row of each day (`dayFirst`) —
  separator items broke the scroller's prepend diff; `_loadOlder` prepends
  stay pure message prefixes. Bubbles use `contain: layout style` (not
  paint — the reply pill overflows). Media blocks (.msg-image/.msg-video/
  .msg-audio) deliberately bleed −5px left/right past the bubble padding (edge-to-edge
  official-client look); it works only because the bubble has no paint
  containment — keep bubble padding (7px 10px 6px) and the −5px bleed in sync.
  Media box geometry is WIDTH-first (#27): `width:min(naturalpx, 480px,
  calc(min(cap, 45vh) × W/H))` + `aspect-ratio` — px terms ONLY, never a %
  inside min(): percentages inside the shrink-to-fit bubble participate in
  intrinsic sizing and collapse the box in Safari/WebKit (the macOS sliver
  bug; the probe showed Chromium collapsing too when the meta line doesn't
  rescue the bubble width). `max-width:100%` handles the narrow-bubble
  clamp; the reserve box equals the decoded box, so the decode never jumps.
  Chromium exception (`html[data-engine="chromium"]`, set from `chat-view.js`;
  iOS WebKit shells are excluded): once a landscape wrap is `.ready`, that
  bubble gets `width: min(480px, 100%)` and the wrap
  `min(var(--img-w), 100%, calc(min(var(--img-cap), 45vh) * var(--img-r)))`.
  The definite bubble width is what makes the percentage safe. Safari keeps
  the px-only inline width. Do not put `%` inside `min()` on that inline width.
  `.chat-item` cards use full
  `contain: layout paint style`. The rendered-row LRU (`_rowCache`) survives
  `close()`; `open()` clears it when the account changed. A row that is
  off screen releases its video and audio decoder and restores the same
  source when it is shown again — live players left in the cache stalled
  Windows WebView2 until chat-list clicks stopped landing.
- **Bubble contrast (main.css)**: the outgoing bubble is blue
  (`--bg-bubble-out`) in BOTH themes, so links/inline elements inside
  `.msg-row.out .bubble` must never ride `var(--accent)` — blue-on-blue,
  ~3:1 dark / ~2.9:1 light (both below the 4.5:1 AA text bar). Out-bubble
  elements use the light-on-blue palette instead: `#dfeaf6` in dark,
  `#14507e` in light (6.7:1 / 7.3:1) —
  the same tones `.msg-row.out` blockquote and quote text already use
  (brutal theme overrides to `--nb-main-ink` on its yellow bubble).
  `.msg-row.out .msg-text a` carries the rule as the precedent; put new
  inline elements (links, mentions, code) on that palette, not the accent.
- **Read tracking** (1.4.40, PR #17): opening a chat no longer marks it read.
  `open()` lands at the manual read marker (while unread remain), else the
  core's `get_first_unread_message_of_chat`, else the bottom — loading a
  window via `getMessages({aroundId})`; a window short of the tail sets
  `hasNewer` and pages down (`_loadNewer`), while `onIncoming`/
  `onMsgsChanged` skip appends and `appendOutgoing` jumps to the tail.
  KEEP (#43): the `msgs-changed` listener passes `fresh` only for an
  unknown scope (`chatId === 0` — live ticks, scope-less local-chat
  events); a known chat's event refetches the tail from the id cache the
  core layer already invalidated, never forcing a full id-list reload.
  Messages become seen only once on screen: `_checkSeen` takes the lowest
  visible row as a watermark and batches `markSeen` (core
  `markseen_msgs` for exactly those ids). KEEP: no seen-marking while
  `_settling` (open/jump positioning) or `document.hidden`; rows in the
  pending batch are flushed on `close()` only while the session is still
  current (never into another account); go-down = catch up (`markRead`).
  `markRead` is one `marknoticed_chat` call (#47) — core marks every fresh
  message noticed, clearing the badge without shipping the chat's id list
  (receipts for rows shown still go out via the per-visible-row `markSeen`). The "Unread messages" line and the marker ride inside
  their rows (`unreadFirst`/`readMarker` item flags, like `dayFirst`), and
  `_renderItem` rejects cached rows whose `_veltaFlags` differ. Local
  (P2P) chats keep open = read. The message menu does not set or clear
  markers (#38). A stored marker still wins at open, and the line's X still
  calls `clearReadMarker`. Pinned by `tests/read-tracking.test.mjs`.
- **Remembered scroll position** (issue #18, drawer setting "Remember
  scroll position in chats", localStorage `velta-remember-scroll`,
  default ON since #70 — unset or "1" = on, "0" = off): `close()` saves
  `{anchorId, dy}` (topmost visible row + its
  viewport offset) in the in-memory `_scrollAnchors` map, keyed like drafts
  by (account, chat), only when the chat is fully read AND the user
  genuinely scrolled off the bottom (`_userAway`: a scroll outside
  `_settling` within 1.5 s of wheel/touch/key/scrollbar input — settles and
  programmatic seeks never count); anything else deletes the chat's anchor.
  `open()` priority: marker > first unread > saved anchor > bottom; unread
  messages retire the anchor, a deleted anchor falls back to the tail, and
  the restore is a `getMessages({aroundId})` window + `_restoreScrollSettling`
  (relative dy correction on the settle timer). Tracked chats only. Setting
  off = old behaviour. Shared landing fix (both modes): the scroll handler
  holds `_loadOlder` while `_settling` (close() leaves scrollTop 0, and the
  prepend under the pin made reopen landings non-deterministic — the settle
  end pages instead), and the bottom settle's final re-assert is instant,
  not smooth. Pinned by `tests/scroll-restore.test.mjs` (default-ON since
  #70; also covers the appendOutgoing follow-only-when-near-bottom rule
  from #71).
- **Saved copies jump back to the original message** (issue #19): core
  `originalMsgId` is mapped in `rpc-core.js`. A copy in Saved Messages gets
  a round chevron (`data-act="show-original"`, title “Show in chat”) hanging
  off the bubble. `_showOriginal` loads that message and either jumps inside
  the open chat or `onOpenChat`s the source chat and then jumps. Notes typed
  in Saved Messages have no `originalMsgId` and no button. Pinned by
  `tests/chat-msg-update-hardening.test.mjs`.
- **Read-only chats hide every reply affordance** (1.4.26): device chats and
  channels the member cannot post in get no hover-reply pill, no
  context-menu/selection Reply — `app.js` derives
  `chatView.readOnly` from the chat kind plus the core's `can_send` check
  (the same check that hides the composer), ChatView applies a
  `chat-read-only` body class for DOM-rendered buttons and guards
  `_setReply`/`_setReplyFragment` as the backstop. Never gate these on
  `chat.kind === "channel"` alone — the rights check is the source of truth. The hidden composer also removes the
  bottom breathing room; restored by `body.chat-read-only .history-scroll` padding
  (NOT on `.history` itself — the virtual scroller inline-writes its own
  padding-bottom there every layout pass and would clobber the rule).
- **Attachments carry the pending reply** (1.4.26): `_takeQuote()` is the
  single consumer of the pending reply (`replyTo`/`replyFragment`) — full
  replies ride the core's `quotedMessageId`, fragment replies ride native
  `quotedText` (`m.quote` `JustText`) — and `_send`,
  `_sendPendingMedia`, `_sendVoiceFile`, `_sendAttachment`'s file/video
  paths, and `_sendSeparateImages` (the first image only) all use it.
  Adding a new send path MUST call `_takeQuote()` too, or replies get
  silently dropped (the image path did, pre-1.4.26).
- **Attach picker diagnostics**: `_sendAttachment` passes `pickerMode`
  `image`/`video` to `plugin:dialog|open` (Android then asks for plain
  `image/*`/`video/*`; desktop ignores it). tauri-plugin-dialog turns every
  Android picker failure into "nothing picked" and drops the reason, so the
  call logs `picker open kind=` and, on an empty result, a warning with the
  elapsed ms; under 1 s it also toasts "Couldn't open the … picker".
- **Pending attachment strip** (post-1.4.31, #5): no send-preview modal.
  Picked/pasted media shows in `#media-preview` (strip above the composer,
  official-client pattern); the caption IS the composer input, focused on
  attach; Send sends media+caption via `_sendPendingMedia`, X clears.
  Videos preview from `fileUrl` (bytes never enter RAM); images read into
  a Blob (paste/crop need it). `_setPendingMedia(kind, src, corePath,
  name)` — src is a Blob (object URL owned by us) or a URL string.
  Desktop picker files are COPIED into the accounts `uploads/` dir at
  pick time (`resolveAttachmentPath` — same as Android content-URIs):
  shell media commands scope paths to AppLocalData, and out-of-tree
  picked files broke the poster/send reads. Media does NOT ride drafts —
  `close()` drops it (official client does the same).
  Several gallery images (#120) skip the strip. The image picker opens
  with `multiple`. Two or more paths each send immediately as their own
  `viewtype: image` (`_sendSeparateImages`). Content URIs are copied with
  a distinct filename (`<ms>-<i>`) so two picks do not share one file.
  The pending reply rides the first image only. One image — a string, or
  the one-element array the dialog returns for a single pick — still
  stages for a caption. The browser file input has no Tauri path.
  `_writeBlobForSend` writes the bytes with `transport.writeCoreFile` at
  `/uploads/<name>` (slashes stripped) and the core copies that into the
  blobdir. Several images each send (`_sendLocalImages`). One image still
  stages. Voice, paste, and crop use the same write. Desktop and Android
  keep `resolve_upload_path` plus `plugin:fs|write_file`. Pinned by
  `tests/chat-account-isolation.test.mjs`.
- **Save attachment.** Message menu **Download** (image, video, or file;
  stickers stay **Save sticker**) calls `_saveAttachment`. A file still
  on the server is fetched first. Android opens the system save dialog
  and `save_attachment` copies the account-scoped path to that content
  URI. Desktop and the PWA save the bytes from the page (the desktop
  command only returns an error). Pinned by
  `tests/chat-msg-update-hardening.test.mjs`.
- **Voice messages** record in the composer (attach menu → Voice message;
  hidden in local chats — that core rejects `viewtype: voice`).
  `MediaRecorder` + `getUserMedia({audio:true})`; `#voice-rec` shows the
  timer, Cancel, and Send (`#btn-voice-send` is `aria-pressed`). The blob
  is written under `uploads/` as `voice-<ts>.m4a`, `.ogg`, or `.webm`
  (`voiceFileExt`: first of `audio/mp4`, opus ogg, opus webm that
  `isTypeSupported` accepts) and sent as `viewtype: voice` WITH that file.
  A voice message with no file is what the core rejects ("attachment
  missing for message of type #Voice") — the old demo placeholder did
  exactly that. `MessageData` has no duration field; `<audio controls>`
  reads the length from the file. `close()` stops the mic and does not
  send. A send whose upload outlives the chat checks `_isCurrent` before
  `sendMessage`, so it cannot land in the next account.
- **Message editing** (1.4.20): own text messages edit via core
  `send_edit_request` (rpc-core `editMessage` → refetch → `msg-updated`).
  KEEP: `onMsgsChanged`'s in-place compare must include
  `item.msg.text !== m.text` — without it, edits arriving from the other
  device never re-render (only downloadState/viewtype/state were compared).
  Menu guards live in `app/js/msg-edit.js` `canEditMsg` and mirror the
  core's `send_edit_request` (own, not info, not `mime_modified` HTML mail, not call, non-empty
  original text; not P2P — `local-chat`'s proxy would fall through to the
  wrong id space). Display-truncated plain text (`hasHtml` true via
  `truncated_text`, #1095) IS editable: core `mime_modified` guard lets it
  through, `MessageObject.textTruncated` marks truncated plain text and `_setEdit`
  awaits `core.getMessageFullText(id)` (`get_message_full_text` RPC) before
  prefilling `editPrefillText(m, full)` — never the `[...]` preview.
  HTML-modified mail (`mime_modified`) stays uneditable. Caption edits: own image/gif/video/audio/voice/file/vcard
  messages WITH a caption are editable (text only; the attachment is kept,
  "edited" marker + in-place re-render as for text). Core refuses
  "Cannot add text", so media sent without a caption cannot gain one — no
  Edit item then. webxdc/sticker excluded (no user caption). Core has no
  edit time window. `_setEdit` bails if an attachment is staged
  (`pendingMedia`), else `_send()` would post new media instead of the edit.
- **Long-press guard** (1.4.20): the row's 500 ms context-menu timer cancels
  on `touchcancel` AND on multi-touch (`touches.length > 1`) — the WebView
  claims two-finger gestures and answers with `touchcancel`, not `touchmove`,
  which previously left the timer alive (menu opened mid-swipe). Any
  `touchmove` still cancels the timer.
- **Mobile swipes (#35)** — only when `(max-width: 720px)` and the pointer
  is not `(hover: hover) and (pointer: fine)`. Swipe right on a `.bubble`
  translates it up to 64px and, past 48px, calls `_setReply` (skipped when
  read-only, selecting, or in text-selection). Swipe left on `#history-scroll`
  translates `#main` with the finger; past 72px (or 28% of the width) it
  calls `onBack` (`closeChat`). `.swipe-back` on `.app` shows the sidebar
  while `.chat-open` would keep it `visibility: hidden`. A vertical move
  wins and stays a scroll. A video poster (no `controls`) starts both
  swipes (#139); the click that follows does not open the lightbox.
  A `<video controls>` still opts out so its scrubber keeps the finger.
  An invite card starts both swipes (#87); the click that follows does
  not join, copy, or open the card. A Velta Dash card starts both swipes
  too (the poster and Open / Show in folder / Retry / Ask are buttons);
  the click that follows does not open or act. Other buttons still opt out.
  Reply-right and back-left do not run together
  (`_replySwipe` / `_backSwipe`). `close()` cancels a back drag so the
  column is not left translated. A committed swipe parks `#main` at
  `translateX(100%)` with no transition before `.chat-open` drops, then
  clears that inline transform on the next frame — otherwise the .22s
  close slide runs from `-100%` to `100%` across the list. The close path
  must never leave that parked column behind (#86: a local chat's teardown
  threw and the screen stayed blank): the swipe handler wraps `onBack` in
  try/catch and clears the inline transform when it failed, `closeChatUI`
  (app.js) wraps `chatView.close()` in try/catch so the `.chat-open` drop
  always runs, and `_typingStop` swallows a `TypingSender.stop()` error.
  The commit check is `_isCurrent() || externalSurface` (#98): the
  Diagnostics chat releases the view and writes `#history` itself, so
  `openDiagnosticsChat` sets `chatView.externalSurface = true` after
  `close()` — without it no session exists and the swipe could never close
  the diagnostics chat. `open()`/`close()` clear the flag.
  List clicks go through `openChat` and skip `closeChatUI`, so `openChat`
  also clears `diagnosticsOpen`, hides `#diagnostic-actions`, and sets
  `externalSurface` false (1.4.86). Left set, the diagnostics bar stays on
  the next chat and its writer can replace `#history`. Pinned by
  `tests/app-account-isolation.test.mjs`.
  Pinned by `tests/chat-msg-update-hardening.test.mjs`. Detail:
  docs/agents/android-shell.md.
- **Select text (#36, #121)** — bubble text stays unselectable on touch
  (long-press belongs to the context menu). `user-select: none` inside
  `(hover: none) and (pointer: coarse)` is not enough: some WebViews
  still start a native selection on long-press. The row's `selectstart`
  listener calls `preventDefault` while `_offerSelectText()` is true and
  this row is not already in Select text. `-webkit-touch-callout: none`
  is on `.bubble` in that same query, and `default` on `.text-selecting`.
  Do not put `user-select` on `.msg-text a` (that rule is drag-only).
  **Select text** is on the touch message menu only
  (`_offerSelectText` hides it when `(hover: hover) and (pointer: fine)`
  matches). It calls
  `_enterBubbleTextSelection`: `.text-selecting` on that bubble's `.msg-text`,
  select-all so the native handles can shrink the span, and a
  `.msg-select-bar` (Reply, Copy, Close) inserted at the top of `.bubble`.
  Reply quotes the current span via `_setReplyFragment` (the existing `"> "`
  fragment, no core change; omitted when `readOnly`). Copy writes that span,
  not the whole message. Close, or a pointerdown outside the text and the
  bar, leaves the mode and notifies the virtual scroller — the bar changes
  row height. `_leaveTextSelection` calls `removeAllRanges` WHILE
  `.text-selecting` is still on, then sets `user-select: none` and clears
  again. Removing the class first leaves Android's selection handles on
  screen. Close does not `preventDefault` its pointerdown; Reply and Copy
  do, and they snapshot the span first. While the mode is open, long-press
  and `contextmenu` do not open the bubble menu (`_msgContextMenu` returns;
  the long-press timer is not armed). The floating `#sel-quote-chip` is
  gone: desktop mouse selections are tracked by `_bindQuoteSelection`
  (selectionchange → `this._quoteSel = { msgId, fragment } | null`, forced
  null while this bar is up), and the bubble's hover Reply pill relabels to
  "Reply with quote" and calls `_setReplyFragment` while its row holds the
  selection. Touch selects through this
  Select-text flow instead, pinned by
  `tests/selection-quote.test.mjs`. Fragment sends (`_takeQuote` → `quotedText`)
  ride native `MessageData.quoted_text` via `rpc-core.sendMessage` `quotedText`
  (`send_msg` → `set_quote_text` → `m.quote` `JustText`, `id: 0` — quote taps
  ignore `qid <= 0`), never `"> "` lines in the body: `mimefactory` prepends a
  blank line before body text starting with `>` so `remove_top_quote` skips
  it — `m.quote` stays null and the fragment stays in `m.text` instead of
  native quote metadata. Native
  send paths covered: text, preview caption, media/Dash caption, voice,
  multi-image and attachment sends. Legacy `"> "` strings remain for
  Send later (`scheduled` store has no `quotedText` field), local P2P
  `content://` captions, and Loop / local group chats (`local-chat.js`
  `withLocalChat` converts `quotedText` to `"> "` lines there, forwards
  native `quotedText` on email chats — #1132). Pinned by
  `tests/fragment-reply-send.test.mjs` and `tests/fragment-reply-local-chat.test.mjs`. The desktop menu does not offer Select text.
  A coarse pointer gets a bottom sheet (`showMessageSheet`) instead of the
  menu: two rows of reactions, the last cell opening a searchable emoji
  tray, then actions in two columns of related pairs (Reply/Forward,
  Pin/Save, Edit/Resend, Copy/Select text, Select/Info), Delete as a
  full-width row, plus a "Show links" details listing every link in the
  message as real anchors so the WebView's own long-press menu works per
  link (#161, 1.4.80). Desktop replaced the vertical menu with the bubble
  action bar (`showActionBar`, 1.4.80): a chip row anchored above the
  bubble (right-aligned over own `.out` bubbles, left-aligned over
  received ones, flipped below at the viewport top, closed by chat
  scroll/outside tap) — quick-reaction emoji + smiley→tray over
  short-label chips, opened by right-click or the ⋮ hover chip beside the
  Reply pill (the track is a flex row; the ⋮ mounts in read-only chats
  too). Link gestures pass the pressed anchor's href in: Copy link
  (tracker-stripped, same URL as open) + Open link; Share link is
  touch-only. The bar keeps the `ctx-menu` class and item icon+span shape,
  so the fake-DOM menu tests keep working.
  Multi-touch still cancels the long-press timer (the guard above); it does
  not enter selection.
- **Send/receive ticks** (1.4.20, semantics updated post-1.4.36): the tick
  icons follow the core's MessageState — `OutPending` renders the spinning
  ring, `OutDelivered` (the RELAY accepted the message) renders the SINGLE
  stroke check (`TICK1`), `OutMdnRcvd` (the recipient's client confirmed
  seen) the double-check (`TICK2`, Delta Chat desktop's fill-based SVG in a
  3:2 viewBox; `.ci-last .ci-ticks` is retuned to 17×12 for the aspect), and
  `OutFailed` a bold red exclamation (squash-tolerant in the tick box — a
  circled icon would render as an ellipse there; the bubble additionally
  carries the reason badge + retry/remove). Chatmail is store-and-forward:
  pipeline visibility ENDS at the own relay's acceptance — "seen" comes only
  from the recipient's MDN. Never promise per-recipient-relay delivery. The
  message-info sheet (`_showInfo`) shows Sent, Received (em dash when unset),
  State as Seen/Not seen plus Encrypted/Not encrypted (Seen is the MDN for
  outgoing, and not-unread for incoming), Database ID (`#id`), the RFC 724
  Message-ID, and each server URL as `addr UID=n` (folder kept when it is
  not INBOX). Message-ID and server URLs come from `get_message_info_object`.
  Reactions (#122) sit under State: one open `<details>` per emoji
  (`messageInfoReactions` in format.js). The summary chip is a `<button>`,
  so a tap toggles our reaction (see below) and does not toggle the details. The body
  names who sent it. `getMessageReactions` reads `get_message_reactions`
  and `get_contacts_by_ids`; contact 1 with no name is "You". A local chat
  skips that RPC and shows the chips already on the message, with no
  per-person list. A null RPC result clears the box. Pinned by
  `tests/message-info.test.mjs`.
  The selection checkbox (`ICO.check`) is separate.
  KEEP (read-receipt lifecycle, verified live 2026-10-02 against real
  accounts — full narrative in `docs/agents/read-receipts.md`): the ONLY
  MDN trigger is the peer's client running `markseen_msgs`, and Velta fires
  that only from the open-chat watermark — notification direct-replies and
  replies typed without an on-screen chat NEVER produce an MDN, so the
  sender's tick legitimately stays single. Both sides must open each other's
  chat; the flip then lands in ~20 s (relay round-trip). Self-talk/Saved
  messages never reach `OutMdnRcvd` (markseen ignores own messages). The
  CHAT-LIST row tick is `summaryStatus` of the LAST message only — older
  read messages in the chat never light the row up, and a single tick on the
  newest message is correct until the peer reads exactly that one. When a
  user reports "stuck ticks", check the raw core state first
  (`get_message`), then the PEER side (`state 10`/InFresh = never viewed).
- **Bot chip (post-1.4.36)** — incoming messages whose sender contact carries
  the core's `isBot` (`fromContact.bot`, mapped by rpc-core and the mock)
  render a small bordered "bot" tag in the meta row beside the timestamp.
  The desktop hover-reply pill sticks along the bubble's right edge for the
  whole bubble (issue #26), so the chip stays in the meta row.
  Sticker bubbles carry no meta row and go unmarked.
- **Context-menu Resend (post-1.4.36)** — own messages (non-P2P) offer
  Resend: core `resend_messages` flips the message back to OutPending and
  retransmits (recipients get a duplicate); the core rejects info/drafts/
  pending with an error, which toasts. `rpc-core.resendMessage` re-tracks
  the id in `_sendingIds` so the relay line spins during the re-send.
  P2P local chats keep their own retry paths (`_lcRetryTransfer`,
  the proxy's resendMessage).
- **Viewtype mapping is load-bearing** (rpc-core `_mapViewtype`): the
  renderer branches on the mapped string ("image", "sticker", …), so a
  collapse like `case "Sticker": return "image"` silently dead-branches the
  whole sticker UI (it did — stickers rendered as bubble-wrapped photos,
  fixed 1.4.20+). Same class of bug in `_mapChatListItem`'s summary emoji:
  Video was grouped under the File 📎 icon until split out (🎬). Audit mappings against `MessageViewtype` /
  `MessageState` in `core/deltachat-jsonrpc/src/api/types/message.rs` when
  touching them. Sticker rows: `bubble.sticker` drops the chrome
  (transparent bg must out-specificity `.msg-row.out .bubble` AND the
  brutal override — two rules); wrap bg `none` so transparent
  PNGs don't sit on the shimmer (cap + object-fit rules live in the
  Stickers bullet below).
- **Stickers** (1.4.20+): picker = ui.js `showStickerPicker` fed by core
  `misc_get_stickers` (rpc-core `getStickers`); received stickers are added
  by TAPPING the sticker in the chat (official-client behavior) — a
  confirm asks "Add this sticker to your sticker collection?" then rides
  `misc_save_sticker` — and the context menu's "Save sticker" remains as
  the direct path; sending rides `sendMessage {viewtype:"sticker", file}`.
  Collections are LOCAL per-account folders
  (`<account>/stickers/<collection>/`, core `misc_save_sticker` just
  copies the blob) — no device sync; they move only via backup/restore.
  Render rules: `bubble.sticker` drops the chrome (transparent bg must
  out-specificity `.msg-row.out .bubble` AND the brutal override — two
  rules); 175px cap (matches official Android DC's
  `media_bubble_sticker_dimens` 175dp square) on both bubble and reserved
  image box. Missing dimensions use a stable 175px square; decoded dimensions
  are remembered for the next render instead of resizing a mounted scroller
  row. Known landscape dimensions no longer trigger the photo rule that
  widened the transparent bubble to 480px. Sticker images use
  `object-fit: contain` (photo img uses `cover` to
  fill the reserved box — cover CROPS transparent PNGs). Sticker bubbles load
  the ORIGINAL file (no 720px thumbnail): animated stickers play in-chat like
  official Android, and stickers are small enough that the static-JPEG
  thumbnail buys nothing. Tap behavior: received sticker = add-to-collection
  prompt THEN lightbox; own sticker = lightbox UNCONDITIONALLY (no
  naturalWidth gate — the static thumbnail may still be decoding when tapped,
  which silently killed taps on Android). Composer trigger is the attach
  menu's "Stickers" row (non-local groups only; the old `#btn-sticker`
  inside `.composer-input-wrap` and its `velta-stickers-in-attach` pref are
  gone — the icon was the hand-drawn square-with-fold smiley, e888008; an
  svgrepo circle variant was tried and rejected by the user). P2P chats: no save/picker
  interplay. MockCore ships `mock:<emoji>` tile paths the picker renders
  as text — never feed those to fileUrl.
- **JSON-RPC `MessageData` casing (post-1.4.31, silent-kill class)**: the
  deployed sidecar binary deserializes `send_msg`'s MessageData in
  SNAKE_CASE (`viewtype`, `quoted_message_id`) while the vendored 2.61
  source carries `rename_all = "camelCase"` — serde IGNORES unknown
  fields, so camelCase forms vanish without an error: a sticker sent as
  `viewType: "Sticker"` became `None`+file → `Viewtype::File` → Image at
  prepare ("stickers send as images"; proven by probe: snakeCase and the
  deprecated `send_sticker` keep Sticker). rpc-core `sendMessage` now
  sends BOTH casings (`viewType`+`viewtype`, `quotedMessageId`+
  `quoted_message_id`) — each build reads its own, the other is ignored;
  works on either core. On the next core rebuild, re-probe with
  `send_msg` `{viewType:"Sticker"}` + `{viewtype:"Sticker"}` on a real
  binary and delete the snake twins if camelCase wins (probe script:
  temp `sticker-probe.mjs` pattern — real rpc-server, throwaway account
  on `mail.example.org`, `send_msg`/`send_sticker` to a probe group chat).
- `app/js/components.js` defines the custom elements
  (`<velta-avatar>`, `<velta-chat-item>`, `<velta-chat-head>`,
  `<velta-video>`) on the local `VeltaElement` base class. KEEP: the chat-head subtitle (`cht-status`, `statusLine()`) renders
  `bot` for bot contacts and `online` / `last seen X ago` for users — the
  contact is the real source; chat-list rows never hydrate contacts (one RPC
  per row); presence maps core `lastSeen: 0` to `null` = unknown (no
  subtitle, no "last seen just now" — never a `Date.now()` fallback, fixed
  1.4.5). There is no verified rosette any more: core 2.61.0 stopped
  tracking contact verification.
- `app/js/icons.js` — canonical inline SVG set `P` / `ICON` (**93** glyphs on
  master; mirrors KMP `VeltaIcons.kt`, regenerated by
  `node tools/gen-kmp-icons.mjs`). Pruned aliases are test-banned
  (`tests/icons.test.mjs`): `dash`, `loop`, `check`, `playDiag`, `videoPlay`,
  `downloadTray`, `downloadBar`, `bell`, `markRead`, `otherRelay`,
  `dotsVertical`, `openExternal`, `imageQuality`, `relaySend` — map to
  `notifications`, `tick2`, `wsTransport`, `dotsVerticalLg`, `openLink`,
  `photo` (pure-outline `h.01` sun), `send`, `tick1`, `playFilled`, `download`
  as appropriate. `LOOP_SVG` and `DASH_SVG` are filled brand marks outside
  `P`; `hydrateIcons` replaces `data-icon="loop"`/`"dash"` with them directly.
  `qr` keeps `QR_GLYPH` (Biticon MIT, 16 `<rect>`s); `invite` has its own
  pure-outline QR glyph (3 `7×7` finders + one `5×5` box, integer coords so 20px
  drawer rows don't overlap subpixel modules). `app/js/icon-stroke.js` sets
  `--icon-sw-14/16/20/22` on `<html>` for integer device-px house strokes
  (applied to `.ctx-item`, drawer summaries, `.bar-btn`, `.drawer-links` etc.
  scoped to `viewBox="0 0 24 24"`; re-applied on resize/UI scale).
  Drawer icons must stay pure outline (`no fill="currentColor"`, test-pinned).
- `app/js/lan-transfer-send.js` — pure models for Tauri LAN 6-digit profile
  copy sender card (#945 base, #1005 UX rework on master post-1.5.17):
  `lanBannerModel(phase, { name, message }, t)` for phases `connecting`,
  `confirm`, `waiting-peer`, `sending`, `done`, `error` and
  `lanNearbySummary(deviceCount, t)`. `app.js` Profile management → Second
  device sender view keeps the **Send to a nearby device with a 6-digit
  code** section always visible (live hint + **Rescan**; poll timer runs once
  even after initial `transfer_lan_scan_start` failure), builds ONE
  persistent flow card per device tap with a `role="status"` banner and keeps
  the 6-digit code node mounted through `confirm`/`waiting-peer`; `done` waits
  for explicit **Done** (no auto-close toast), `error` shows **Try again**.
  `runLanConfirmSend` drives the Tauri commands. Tests:
  `tests/lan-transfer-send.test.mjs`.
- `app/js/avatar.js` — fingerprint color-matrix identity tiles, delivered
  as percent-encoded SVG data-URL CSS backgrounds (`avatarBackgroundUrl`,
  cached per fingerprint — zero child nodes); group avatars stay solid
  color; a contact's photo rides inside the matrix tile; photo avatars
  shimmer via the img's own background until `load` (`.loaded` removes it —
  the base class runs `updated()` synchronously after every render,
  including the first, so `_bindImg()` binds from there). The fingerprint
  itself is fetched once per `(accountId, contactId)` via `setFingerprintSource`
  (wired by app.js with `core.accountId` and `addrOf`) and kept across account
  switches — contact ids are per-account, hence the composite key; entries
  never expire. `parseFingerprint` reads only the grouped fingerprint lines,
  so hex in a display name or address is not part of the key. The block is
  the one whose address matches. Core 2.66 dropped addresses from
  `get_contact_encryption_info` blocks (`<name>:` instead of
  `<name> (<addr>):`) and orders them by fingerprint, so (47c68b0, 1.4.88)
  the parser matches by address when present, else takes the block that is
  not our own key, else skips the Me block (`tests/fingerprint-cache.test.mjs`). No parsed key hashes the address (the
  element `addr`, or `addrOf`). **Greyscale rule (7ef758c):** a tile not
  backed by a real OpenPGP fingerprint is greyscale (`mono`, `monoFill` =
  luma grey, no color-name captions) and the profile key row shows "—".
  Contact 1 makes `get_contact_encryption_info` throw; the real self key
  comes from `make_vcard([1])` → `fingerprintFromVcard` (wired as
  `selfFingerprint`). An address hash is never shown as a profile key —
  that used to paint a different tile than the contact others see.
  `cachedFingerprintIsDerived(id)` tells components which; derived entries
  are dropped on `setFingerprintSource` so they re-resolve after configure
  / key arrival (`tests/avatar-mono.test.mjs`). Chat list and chat head
  pass `addr` when the contact has one. Same key, same tile on every shell.
- **Profile sheet (`showChatInfo`) hydration contract**: the full contact
  (real avatar, bot flag, presence) is fetched whenever `chat.contact` is
  absent — group-opened profiles (`openContactProfile`) therefore pass NO
  partial contact stub, or hydration is blocked and the sheet keeps matrix
  initials with stale rows. Relay rows: 1:1 contact profiles show the
  contact's relay from their address (no per-contact relay list upstream);
  the self profile shows the account transports — one row, or a collapsed
  `Relays (n)` details list for several. GROUP/CHANNEL sheets show no relay
  rows at all: the account transports are identical on every group and
  relay management is account-scoped (the drawer's "Relays of this
  profile…" is the single entry point) — do not resurrect them there.
  "Chats in common" (#171) is a collapsed details row, but the membership
  walk does not run when the sheet opens. Opening the section calls
  `chatsInCommon` over the chats already listed, with `getChatContactIds`
  (`get_chat_contacts` only). `getChatMembers` is only for non-numeric
  local-group ids. While a search is narrowing the chat list, the section
  sees that narrower list. The group member list keeps the (n) count
  (members collapsed by default since 1.4.41). Member rows carry the
  member's RELAY DOMAIN as
  the subtitle with the full address in the tooltip (#72). A Storage row
  (all non-P2P sheets) sums attachment `fileBytes` over the whole chat —
  paged newest→oldest, 500/page, computed lazily on sheet open; the core
  has NO per-chat size API (only account-wide get_account_file_size).
  The sheet also carries the "Old messages" cleanup details (same
  OLD_MESSAGE_SPANS + deleteMessagesOlderThan as the chat-list menu);
  its confirm REPLACES the sheet (showModal is one-at-a-time), so the
  handler reopens the sheet via modalHistorySettled + showChatInfo —
  the mute/ephemeral dialog pattern — which recomputes Storage.
- **Theming contract**: `THEME_LABELS` (ui.js) drives the picker;
  `applyTheme` (app.js) sets `html[data-theme]` + the theme-color meta.
  Themes: auto (system), dark, light, brutal (1.4.6 — explicit only, never
  matched by Auto). A theme is a token block in main.css plus component
  overrides appended AFTER the base rules (brutal re-overrides the 1.4.3
  quote palettes — keep it last). Every new theme value lands in
  `THEME_LABELS` and the theme-color map together.
- **List action bar + side views** (`.list-bar`, 1.4.7+): buttons switch
  what `#chat-list` shows via `setListView` over {chats, contacts, calls,
  qr, search, new, archived}; `renderChatList` early-returns unless the view
  is "chats" (keep that gate — refresh storms clobber the other views).
  `archived` (issue #13, post-1.4.37; reworked 2026-10-03 twice) — the
  dedicated head button is GONE (it sat in the prime head slot); the folder
  is now the SECOND TAB of the search screen ("Search | Archived (n)",
  `searchScreenTab` module var, button always lands on Search; the
  standalone `renderArchivedView`/`listView === "archived"` state is
  deleted). Count shown on the tab label (shown while `archivedCount` is
  0-hidden — piggybacked onto
  refreshChatList via `getChatList({ archived: true })`, list flag 0x01 =
  DC_GCL_ARCHIVED_ONLY — NOT 0x02, which is DC_GCL_NO_SPECIALS and
  silently returns the unarchived list, hiding every archived chat), and
  writing from an archived chat unarchives it
  (every chat-view send routes through `_sendArchivedAware`). The head X
  closes the whole search screen from either tab.
  Contacts come from `core.getContacts` through a virtual scroller
  (`sideScroller`, stopped by `stopSideScroller` on every view switch);
  Calls read the LOCAL call log (localStorage `velta-call-log`, capped 30 —
  the core has no call-log API); QR renders `inviteQrProvider(null)` (#37: tabs My code / Scan a QR code — scan tab phones-only, in-page `mountScanner` in qr-scan.js, camera stopped by `stopQrScanner` from `setListView`; Copy a link; Share a link = `share_text` JNI → Share.kt on Android, Web Share elsewhere; logic in qr-actions.js, test tests/qr-screen.test.mjs). Inbound share into a chat is #97 (§4.4), not this button. The
  header search button and `#btn-new-chat` are view toggles
  (`syncHeaderButtons()` from `setListView` — keep that call). Search swaps
  to `ICON.close`. The new-chat chip does the same while `listView === "new"`
  (`ICON.close`, label "Close") and `syncPlusChip` must NOT hide it then —
  a second press is the only close for Start something. Button
  visibility is user-configurable (drawer → Bottom bar buttons, localStorage
  `velta-bar-hidden`); `applyBarVisibility` adds `.bar-bare` when all four
  view buttons are hidden; Menu stays visible. The chip hides when the
  sidebar is collapsed or the view is neither chats nor new. KEEP:
  boot lands on the chats view WITHOUT going through `setListView`, so the
  initial `.bar-btn.active` is painted directly in the bind-ui slice — don't
  rely on `setListView` to mark it.
  `#btn-new-chat` is `.bar-accent.list-new`, not a bar button. `.bar-btn.active` squares the
  bottom corners for the view tabs; `.bar-btn.bar-accent.active` restores
  `border-radius: 8px` on all four (#109) for those tabs. Do not set `box-shadow` on that
  rule — it would beat the brutal theme's shadow. Pinned by
  `tests/native-elements.test.mjs` and `tests/loop-bar-view.test.mjs`.
  The new view's rows (`newChatOptions`): New chat, New group, New channel
  (#155 — name via `askText`, then `createChat(name, [], "channel")` →
  `create_broadcast`; no member pick, people join with the channel invite
  QR; a channel you create is postable, seeded demo channels stay
  read-only), New local group when local chat is on, Join via invite
  link, Add a relay to this account (#149 — `addRelayFlow` with no list
  refresh, so it does not reopen the Relays modal; a second transport on
  this profile, not a new one), Add account via invite link. Pinned by
  `tests/module-bindings.test.mjs` and the channel-creation case in
  `tests/rpc-account-isolation.test.mjs`.
  The old `.fab`/`.sidebar-foot` and the sidebar-head Menu button are gone —
  do not resurrect them.
- **Drawer contract** (ui.js `buildDrawer`): no close button, no offset
  shadow (slides over the sidebar's own edge; a right border separates).
  Stops above the list bar (`inset` bottom = `var(--list-bar-h)`).
  open()/close() dispatch a `velta-drawer` document event (the bar Menu
  button listens to flip hamburger↔cross and to close instead of re-open).
  Width `clamp(300px, 33vw, 420px)`, full width on mobile. While open, a
  capture-phase document `pointerdown` listener closes it on outside taps;
  the transparent overlay swallows the click. Toggle-spoiler pattern
  (`<details class="drawer-details">` + `.scale-opts` checkboxes): Bottom bar
  buttons (`data-bar-key`), Chat categories (#75, `data-cat-key`),
  Notifications (NINE `data-notify-key` switches — notifications/
  mentions/text/system always; vibration/sounds/bg/bgforce Android-only
  (hidden off-Android at drawer build); calls everywhere. Storage:
  default-on keys store "0" when off, default-off keys (mentions,
  bgforce) store "1" when on; absent = default. The page ALSO pushes
  the full set to the shell via `set_notify_prefs` (persisted to
  `notify-prefs.json` in app local data + a filesDir copy the Kotlin
  BackgroundFetchJob/Notifications channel layer read):
  `bg_notify_incoming` gates on enabled/mentions_only (drawer label "Replies only"; heuristic:
  text contains @ or the displayname)/show_content/system_new_msgs;
  push wake (`onMessage` → `PushFetchJob` one-shot job → `pushFetchBlocking`
  → `background_fetch_once(true)`) ignores
  `use_bg_connection` off and keys push freshness (`LAST_PUSH_SECS`) off the
  last completed push fetch;
  `force_bg_connection` ON requests battery exemption. Desktop gates
  in notifyIncoming: master/system/replies (heuristic)/content) and Image quality
  (`data-mq-value` radios, `velta-media-quality` "0"=Standard/"1"=Compact
  (940 KB / 130 KB compression targets), Auto-download limit
  (`data-dl-value` radios, `velta-download-limit` "0" / 1 MB `1048576` /
  5 MB / 25 MB, mirrored to the
  core's per-account `download_limit`. Core 2.65 does not multi-device-sync
  that key — `DownloadLimit` is not in `Config::is_synced` — so the
  localStorage value is device-global and is copied into whichever account
  is open. A stored `655360` (the old 640 KB preset) is rewritten to 1 MB.
  In core 2.63 attachments above it
  (post-messages, >140 KB split) are NOT auto-downloaded: they wait for a
  tap and stay on the relay until downloaded or purged by the relay
  (chatmail `delete_large_after`, ~7 days), so a limit costs relay storage
  even with multi-device off; the drawer hint `DL_LIMIT_HINT` in
  `app/js/multidevice.js` says so), and a read-receipts
  ctx-item (`velta-mdns` "0"=off mirrored to core `mdns_enabled` — off
  also stops seen-status sync between own devices), a multi-device
  ctx-item (#117, core `bcc_self` "1"=on, default "0"; the core is the
  source of truth — no localStorage copy of the value. With it off (and
  encryption forced — always since core 2.70 removed `force_encryption`) core 2.63+ deletes every downloaded
  message from every transport's relay (`ephemeral.rs`
  `should_delete_all_downloaded_messages`); there is no
  `delete_server_after` any more. State + helpers: `ensureMultiDevice` /
  `setMultiDevice` / `paintMultiDevice` in app.js, pure logic in
  `app/js/multidevice.js`. States "loading" ("…") / "on" / "off" /
  "unknown": a failed read paints the switch indeterminate
  (`aria-checked="mixed"`) and retries with `MD_RETRY_DELAYS` backoff —
  never a fake "off". `MD_HINT` sits under the row (`data-md-hint`,
  `.ctx-hint`). Switching off goes through `confirmModal` (stronger text
  when the core flipped it on since the user's last choice — the only
  "other device" signal there is). The core turns `bcc_self` on by itself
  on backup export / Add second device (imex `export_database`) and on an
  incoming sync message (sync.rs) and emits NO event (not a synced key),
  so `velta-bcc-self-choice` (localStorage JSON {accountId: {choice,
  notified}}) records the user's last choice — seeded with the first
  observed value, never rendered — and `ensureMultiDevice` (drawer open,
  rebuild, `refreshAfterBackground` resume, imex-progress 1000/0) compares:
  core "1" vs choice "0" shows the `data-md-note` note (Turn off again /
  Keep on) and, once per flip, a 12s toast with a "Turn off again"
  `opts.action`. Velta never reverts the flip itself; the state `let`s sit
  at the top of app.js because events can fire during the boot awaits),
  mirrored to the core's per-account `media_quality` config — pushed from
  `rebuildDrawer` on boot/account switch; core `set_config` takes FLAT args
  `[accountId, key, value]`, NOT a nested [key,value] pair) follow it —
  add new toggles as args to `buildDrawer` + a change handler, never
  as one-off DOM queries outside ui.js. The low-battery marker (#83,
  ANDROID-ONLY row) is localStorage-gated (`velta-low-battery-react`),
  not core config: when on, every send through
  `rpc-core.sendMessage` fires the `core._batteryGate` hook — battery
  from `get_battery_status` (JNI → Battery.kt, cached 30 s in app.js);
  under 10% and unplugged the 🪫 reaction moves to the latest outgoing
  message via `batteryReactionPlan` (tests/battery-reaction.test.mjs),
  otherwise it is cleared. Notification gates are DESKTOP-ONLY:
  on Android the Rust background poller posts notifications while the page
  is frozen and cannot run the localStorage gate (known gap). CI LESSON
  (v1.4.54): gen/android Kotlin changes have NO local compile check —
  only the CI gradle build catches them (a missing const killed the
  first v1.4.54 android job). Same for `#[cfg(target_os = "android")]`
  RUST in lib.rs (v1.4.55: ureq `.header()` vs `.headers()`, JNI guard
  lifetimes killed the first android job) — BEFORE tagging a release
  that touched any Android-only code, run
  `wsl -e bash -lc "…NDK exports per §4.3.3 (RANLIB/AR → llvm-ranlib/llvm-ar + NDK bin on PATH)… && cd /mnt/c/Users/pave/Velta/velta/velta-app/src-tauri && cargo check --target aarch64-linux-android"`
  (~8 min; the bare command without the §4.3.3 exports dies in
  openssl-src's make — 1.4.80 hit exactly that; desktop `cargo check`
  compiles the Windows cfg only).
- **Header heights** are pinned by `--head-h` (56px): `.sidebar-head` and
  `.chat-head` are border-box
  `height: calc(var(--head-h) + env(safe-area-inset-top))`. Change the var,
  not the paddings. The sidebar head's top padding carries the relay-zone
  gap below it (1.4.81) — the logo/search cluster reads its bottom
  whitespace through to the strip, so top and zone pad as a pair.
- **`.relay-line` is shared by two widgets** — the sidebar 6px sending
  strip (`#relay-line` + `.relay-line` classes) AND the relays-modal card
  rows (quilt op #15). Three properties have already leaked between them
  (height, flex, align-items — the strip went invisible when the modal's
  `align-items:center` landed): the meter block is scoped `#relay-line`
  with `align-items:stretch` pinned, the modal rule owns the class — any
  NEW property on either rule must be checked against both widgets, or
  rename the strip class when next touching it. The modal's capability
  flags (1.4.81) are neutral key-caps (`--text-dim` on `--bg-hover`) with
  a `var(--green)` corner dot on `.on` chips marking offered capabilities —
  no colored letters (the hardcoded green/silver pair measured 1.91:1 in
  light), no slash over small letters; W is probed via `probeC3Relay` (in the Tauri shells it
  invokes the Rust `probe_c3_relay`, c3_probe.rs: no Origin header, 5 s,
  strict hostname check, true only for a non-empty JSON string array —
  the WebView's tauri origin is refused by origin-gated relays; the PWA
  keeps the browser socket), I/P
  come from IMAP ServerMetadata. Under the address, `relayDetailsHtml` adds the relay's
  `/shared/comment` and `/shared/admin` (get_server_metadata, escaped text,
  never links) and its quota from the connectivity HTML (bar + %, only when
  reported). Core patch #16 adds `canIdle` / `canCompress` /
  `maxSmtpRcptTo` to get_server_metadata: D flag = instant delivery (IDLE;
  null → "not known yet" until the relay connected), recipient limit and
  "compressed connection" go in the details line (no flag).
- **History loading strip** (`#chat-load-bar`): 6px blue gradient sweep
  pinned under the chat header; turned on by `chat-view.open()`,
  `_loadOlder()`, `_loadNewer()` and `_jumpToLatest()` (paging is history
  loading too); `_loadBar()` holds a
  150 ms minimum on-time and a new on cancels a pending off; sits at
  `top: calc(var(--head-h) + env(safe-area-inset-top))`.
  ALSO driven by core connectivity: `refreshRelayStatusInner` (app.js)
  turns it on while `get_connectivity()` is WORKING (3000–3999) — the
  desktop client's "Updating…" (IMAP fetch or SMTP send; the core can't
  distinguish). It rides the relay-status coalescing (1.5 s gap guard —
  get_connectivity RPCs re-trigger ConnectivityChanged, an unguarded
  handler fed an event storm); piggyback there instead of adding
  listeners.
- **Failed sends** (post-1.4.31): red reason badge below the message
  content (`failReason()` parses the core error — LAST `Error: ` segment
  wins: "…5.3.4 Error: message file too big" → "Message file too big";
  a greedy `Error: (.+)$` regex grabs the WHOLE line, use `lastIndexOf`)
  + retry/remove buttons left of the bubble (`_syncFail` mirrors the
  template for live `MsgFailed` transitions; `m.error` rides
  `_rowSignature` so the refetch upgrades "Not sent" to the real text).
  Remove deletes FOR EVERYONE (`forAll: true`) — `state === "failed"`
  does NOT guarantee non-delivery (an oversized send can still reach the
  recipient), a local-only delete left the message alive on the other
  client. rpc-core `_mapMessage` carries `error: m.error || null`.
  Menu, selection, and that Remove confirm first, then hold the bubble
  (`deleteUndoMs`, 10s): centered "This message was deleted" plus Undo.
  `deleteMessages` runs when the bar ends or `close()` flushes the hold.
  Undo restores the whole batch and does not call the core. A remote or
  ephemeral `msgs-deleted` drops the hold so the delete is not sent twice.
- **Times are 24-hour**: `formatTime` and `formatDateTime` (format.js) force
  `hour12: false` and `hourCycle: "h23"`. `formatDateTime` is the `<time>`
  tooltip and the message-info clock. Don't reintroduce locale defaults
  (rendered `03:21 AM` on en-US).
- All `:hover` styling lives inside
  `@media (hover: hover) and (pointer: fine)` — touch devices report
  `hover: none` and hover states stick after taps. `:active` press feedback
  and non-hover states (`.relay-detail.pull-open`) stay reachable on touch.
- `app/js/reaction-notices.js` — #851 in-chat reaction notices: per-account
  store (`velta-reaction-notices:<acct>` localStorage, capped 100/account,
  dropped after a day) of one notice per (message, reactor) as ids + emoji
  only; self never produces one. Names (`getContact`) and snippets (the
  loaded message, else one `getMessage`) resolve at render into in-memory
  maps. rpc-core owns the instance (lazy per accountId), emits
  `reactions-changed` `{chatId, msgId}` from `ReactionsChanged`, app.js diffs
  it against `getMessageReactions` and pokes
  `chatView.onReactionNoticesUpdated`. chat-view appends `{type:"notice"}`
  items at the array tail (keyed `n<msgId>:<contactId>`, flags carry
  emoji/ts plus the resolved name and snippet). Page-down and the
  msgs-changed gap-fill take the last `type==="msg"` item, never the notice.
  Rows are `.msg-row.service` with an `.svc-chip` name → avatarProfileOpener
  and an `.notice-jump` snippet → `_jumpToMessage`, and carry
  `data-notice-key`, never `data-msgid`. Drawer switch
  `velta-reaction-notices` (absent = on) gates the store + rendering via the
  `velta-reaction-notices-changed` window event. The preview switch is
  omitted when `backendKind === "worker-wasm"`. Tests:
  `tests/reaction-notices.test.mjs`.
- `app/js/diagnostics.js` is the in-app diagnostics store ("Velta
   Diagnostics" chat): console-style rows (shared `diagnosticRow()` helper),
   identical consecutive entries collapsed into one counted row, ring-capped
   at 120 rows (worst case ≈600 DOM nodes with the copy buttons; the DOM
   budget watchdog's report names the last row texts when the chat itself is
   the growth) — prefer
   appending here over toasting for repeatable background errors. The bar
   under the chat carries a pause/play button (freezes the live rendering;
   the store keeps recording, resuming re-renders to catch up), the recovery
   group "Restart: Core | UI" (`btn-restart-core` / `btn-reconnect-ui`, the
   only callers of `restartIo`/`reconnect` from the UI). The chat is not
   listed in the chat list (All, System or any other chip, search
   included); it opens from About Velta → "Open diagnostics log" or a
   `velta://diagnostics` link. Copy, Copy link and the Logging / DevTools
   switches were removed from the bar. File logging is the **Logging** switch
   (runtime gate on the shell log writer, `set_logging_enabled` /
   `LOG_ENABLED` in log.rs; persisted in localStorage `velta-logging`,
   default OFF on both sides — V-09/#66/#196: the log mirrors message
   content outside the account db. About Velta (Tauri) has the
   on/off switch plus Copy log / Share of the last 512 KB of `velta.log`
   (`read_log_file`). `boot:` heartbeats always write so a stuck splash
   still has a trail. The renderer pushes the persisted choice at boot
   so the shell never logs the rest unless the user opted in — the
   Diagnostics chat itself keeps working when off, it never passes through
   `log()`). The old **DevTools** switch (`set_devtools` and
   `org/velta/DevTools.kt`) is removed and archived in `archive/devtools/`.
   The bar
   has **Errors / Warnings / Info** checkboxes (default all on; `warn`
   rows count as warnings). A `velta://diagnostics` link is
   `velta://diagnostics?show=error,warning&copy=1` for the checked levels.
   Opening it sets those checkboxes and, with `copy=1`, copies the lines.
   Unlike `velta://chat` it has no install token: it only shows this
   device's log and does not switch profiles. Android registers the
   `diagnostics` host next to `proxy` and `ws`. The PWA has no `velta:`
   scheme, so there the checkboxes are the path.
   Tests: `tests/diagnostics-filter.test.mjs`.
- `app/js/media.js` resolves local paths to WebView-safe media URLs:
  blobfile probe → loopback HTTP → asset protocol, with one-shot error
  fallbacks per element. In the wasm dist, after those fail, `/accounts/`
  paths (no `..`) go through the service-worker blob URL in §4.2.1.
  Details and the WebView2 media quirk:
  docs/agents/media.md. `fileUrl(path, {thumb: true})` appends `?w=720` —
  BOTH the blobfile protocol and the loopback server answer with a cached
  720px JPEG thumbnail (sha1(path+mtime+size+w) key under
  `<app-data>/thumbs`, generated in lib.rs via the `image` crate, EXIF
  orientation applied); animated gif/webp, non-static formats, Range
  requests and every failure fall through to the original bytes, so the UI
  can never regress. Bubble images pass thumb:true; the lightbox never does.
- `app/js/link-preview.js` — OG preview card for the first link in a text
  message. Fetches shell-side (`fetch_link_preview`, lib.rs — same trust
  model as `expand_invite_link`: https-only, 5 s timeout, 256 KB page /
  512 KB image cap) and inlines og:image as a `data:` URL (CSP img-src has
  `data:` everywhere; remote hosts stay out). In-memory cache per URL;
  failed fetches cached as null. **Proxy:** the page and og:image
  go through the active account's proxy — app.js registers
  `setLinkPreviewProxySource` (reads `proxy_enabled` + `proxy_url`, first
  list entry), so the user's own SOCKS5/HTTP proxy and a proxy selected in Velta
  (proxy.rs writes its URL into `proxy_url`) both apply; `fetch_link_preview(url, proxy)` builds the ureq
  agent in `link_preview_agent` (ureq `socks-proxy` feature; SOCKS5 resolves
  the host on the proxy side). Fails closed: no reader / a failed config read
  means no fetch (not cached, retried on the next render), and a proxy ureq
  can't speak (`ss://`, `https://`, `socks4`) or a dead one is an Err — never
  a direct fetch. `expand_invite_link`, `probe_relay` and `fetch_page_title`
  still fetch directly. Never fetched: a registered invite URL
  (already an invite card) and any `deltachat.id` URL (short username
  links are invite cards; the rest of that host is the same service).
  Setting: drawer → “Link previews” radios, and the same three on the
  chat context menu (localStorage `velta-link-preview`, per-chat
  `velta-link-preview-chats` wins). `off` (unset and the old `"0"`),
  `picture`, `fetch`. The old global `"1"` and per-chat `"on"` read as
  `fetch`. The drawer hint is `LINK_PREVIEW_IP_WARNING` — the fetch
  reveals this device’s IP (issue #30). No confirm dialog. `picture`
  does not fetch incoming links. KEEP: the
  card slot is rendered empty (`data-lp`) and hydrates async — the
  hydration MUST call `notifyHeight()` after unhiding or the virtual
  scroller’s layout math goes stale (same contract as image decode).
  Cards never render in demo mode (no Tauri shell → no fetch command).
  `picture`: the composer shows a dismissible ghost card
  (`#link-preview-draft`) for the first finished `https://` URL
  (`senderPreviewUrl`: skip invites, `deltachat.id`, and hosts with no
  dot) and on send bakes it to a 480px image (`renderPreviewImage`: WebP
  at quality 0.72, JPEG if `toBlob` does not return `image/webp`,
  dark card `#1c1c26`, "Sent with Velta" chip in the top-right with a dim
  fill and hairline border; the live card has no chip). A landscape page
  image is drawn at the card width and its own height; a portrait page
  image stays in the 220px cover band. The live card sizes the image with
  `max-width: 100%` and a max-height so a wide image is not clipped on the
  sides. It
  sends that as a normal image with the draft as the caption
  (`_sendPreviewImage`, file `lp-<ts>.webp` or `.jpg` under `uploads/`).
  The recipient does not contact the site. `fetch` still runs
  `linkPreview()` for plain-text messages only (`receiveFetchesPreview`);
  `picture` and `off` do not. An image/file/video caption, including a
  baked card, does not fetch.
  Sending before the card is ready, or an encode failure, sends plain
  text. Dismiss remembers that exact URL. KEEP: bubble
  anchors (markdown links AND card links) are handled by the DELEGATED
  branch in the row click handler (`e.target.closest(`a[href]`)`) — the
  card's <a> is inserted async after row build, so per-anchor wiring
  never sees it. http(s) opens go through `openHttp()` (strip trackers,
  then `openInAppBrowser()` (PWA new
  window, Android in-app browser chain, desktop `plugin:opener|open_url`).
  See §5.5.
- `app/js/trackers.js` — drop known tracking query params (#89). Drawer
  “Strip tracking from links” (localStorage `velta-strip-trackers`,
  missing = on, `"0"` = off). Paste into the composer and opening an
  http(s) link share one list: `utm_*`, `hsa_*`, and known click ids
  (`fbclid`, `gclid`, and the rest in `CLICK_IDS`). Short names are
  host-limited so real ids survive: `si` on YouTube and Spotify, `s` /
  `t` / `ref_src` / `ref_url` on X and Twitter, `tag` / `linkcode` /
  `linkid` / `ascsubtag` on Amazon. Nothing removed → the original
  string (a clean URL is not re-serialized). Non-http schemes and invite
  fragments (40-hex hash, including OPENPGP4FPR-style) are unchanged.
  A toast “Tracking removed from link” offers Undo once (`toast`
  `opts.undo`, 6s): paste restores the clipboard text if that slice is
  still intact; open opens the original URL. Copy does not strip. Short
  links are not unwrapped. Tests: `tests/trackers.test.mjs`.
- **Native video frames replace posters (post-1.4.31)** — `poster.js` and
  the click-to-load `#active` state are GONE. `velta-video` renders a real
  `<video preload="metadata" src="...#t=0.1">` (no `controls` — Android WebView
  stacks its own large centered play button on controls videos; controls
  return only in the no-lightbox fallback via `v.controls = !videoLightboxOpener`): Chromium/WebView2
  paints frame 0 natively (the `#t` fragment forces the first-frame fetch),
  `loadedmetadata` shapes the host box to the true aspect (portrait
  videos must NOT hit the stale 200px min-width inside a styled box — it
  inflated the element past the clipped host and put the play button
  below center), `play`/`pause` toggle a centered `.velta-video-play`
  affordance, and taps route to the fullscreen lightbox
  (`setVideoLightboxOpener` — components.js must not import ui.js, cycle).
  The media-fallback chain (blobfile → media server, once) and the fail
  band stay. KEEP: heights must stay DEFINITE down the chain
  (`.msg-video[style]` → `velta-video` → `.velta-video-card` → `video`
  all `height: 100%`) or percentage resolution collapses to auto and the
  row height destabilizes (virtual-scroller unsafe).
  - Path resolution (still load-bearing): the core returns blob paths
  RELATIVE to the accounts root; `scoped_accounts_path` joins onto the
  AppLocalData root (accounts/ AND uploads/ are both under it), strips
  the `\\?\` canonical prefix before returning paths — convertFileSrc
  percent-encodes the prefix into asset.localhost URLs that 404.
  `encrypt_upload` must strip that prefix on the uploads directory too
  (`upload_contains`) before `starts_with`. A stripped file path does
  not start with a verbatim `\\?\` directory, so clipboard paste (and
  any other write through `resolve_upload_path`) died with "path
  outside uploads". The picker path used to catch that error and send
  the original file unencrypted.
  - The dead poster commands `poster_cache_path`/`write_poster` were
  removed; `read_media_bytes` stays (`attachmentBytes` in chat-view.js).
- `app/js/text-only-mode.js` — #300 Text-only mode: device-global renderer
  gate for attachments and link previews. localStorage `velta-text-only` =
  `unknown` (default; the key is absent) / `off` / `all`; `TEXT_ONLY_LABELS`
  feeds the drawer radios (`data-textonly-opts`, unconditional — the PWA
  needs the gate too). #310: Auto covers only incoming `deaddrop` 1:1
  contact requests; groups and accepted chats are never Auto-covered, while
  `all` still covers every sender. `coversMessage(m, chat)` is the single
  policy. Reveals are a module Set keyed `accountId:msgId`, session-only —
  `setTextOnlyMode` and accountTapFlow clear them; virtual-scroll row reuse
  stays correct because `_renderMsgItem` re-checks `isItemRevealed`. Gates:
  chat-view computes `covered` once per render and swaps the whole media
  branch (`COVERED_VIEWTYPES`) for `_hiddenCard` (shield icon,
  `data-act="reveal"` → `revealItem` + rebuild the row in place via
  `_buildItem`, `_downloadMedia` only when `downloadState` is not Done).
  Attachment-shaped rows with no file path/name/MIME/size are normalized to
  text before rendering (#310), so they cannot produce phantom file cards;
  pending real attachments keep their file metadata and stay covered.
  link-preview hydration is a local `hydrateLp()` the covered slot defers
  behind a `data-lp-reveal` button (title = `LINK_PREVIEW_IP_WARNING`);
  context-menu Download / Save sticker / Show in folder are gated on
  `!covered`; composer sender previews on `senderPreviewBlocked()`
  (true only in `all`). chat-media galleries gate per item (`coveredNow`,
  `data-media-reveal` releases + re-renders just that tile/row). The
  drawer change dispatches `velta-text-only-changed`; app.js answers with
  `chatView.close(); openChat(id)`. Gating happens at render, so covered
  content never gets a media URL assigned — that is the PWA guarantee
  (no service-worker read, not CSS hiding). fake-DOM cannot parse
  innerHTML, so the hydration gate is covered by source assertions in
  `tests/text-only-mode.test.mjs`; the reveal Set is module-global —
  tests must `clearReveals()` between cases.
- `app/js/roaming-hint.js` — #302: offer Text-only mode when the phone is
  on data roaming. `shouldAskRoaming({roaming, mode, storage})` returns
  true only on the FIRST roaming observation of an episode (module flag;
  leaving roaming opens the next one), only while the mode is off, and
  never after localStorage `velta-roaming-hint` = `"1"` ("Don't ask
  again"); a throwing storage reads as dismissed. app.js `askRoamingHint()`
  adds a once-per-app-run guard (sessionStorage `velta-roaming-asked`,
  battery-prompt pattern) and hooks boot + `online` +
  connection-change + visibilitychange; the `is_network_roaming` command
  exists only in the Android shell (lib.rs → `NetInfo.isRoaming`,
  TelephonyManager.isNetworkRoaming — no permission, reuses the cached
  `APP_NETINFO_CLASS`, no new class registration; desktop stub errs). The
  modal mirrors `batteryPromptModal` (Don't ask again / Not now / Turn
  on); Turn on = `setTextOnlyMode("unknown")` + toast +
  `velta-text-only-changed`. Nothing auto-switches, nothing auto-reverts.
- `app/js/ui.js` — drawer, modals, context menus, toasts, update banner,
  delete-confirmation dialog. Outside the native shells the footer
  "Service worker" line is the cache name from §4.2.1, and "WebSocket
  relays" opens the list there. The drawer head shows the avatar (self
  profile sheet via `onProfile`), display name, Edit profile and **Accounts**
  (#148) — a native `<details class="acct-switch">` whose `<summary>` is
  the pill and whose `.acct-pop` content lists the profiles (current one
  checked + `aria-current`) plus, behind a `.ctx-sep`, a "Profile
  management…" row opening the tabbed lifecycle modal. The details ALWAYS
  renders — single profile included, since the popover is the modal's
  head-side door; the standalone mid-drawer "Profile management…" item is
  the second door (both open the same modal; the test pins exactly two
  `profile-management` actions). It opens with no JS; `wireDisclosure()` adds
  outside-tap/Escape close only while open (attached from the async
  `toggle` event, so the opening tap can't close it), a pick or drawer
  close sets `open = false`. Do NOT go back to `popover`/`popovertarget`
  or a `hidden` toggle. `rebuildDrawer()` calls the old drawer's
  `destroy()` (drops its document listeners) and re-opens the new drawer
  and switcher if they were open — rebuilds land asynchronously (boot,
  refreshAccounts, tunnel status, profile/relay edits) and used to drop
  the open menu/drawer and leak the old drawer's capture `pointerdown`
  listener. Tests: `tests/account-switcher.test.mjs`. `.qr-box` carries no
  background/border of its own — the core's QR SVG is self-contained.
  **Native controls (2026-10-07):** the top eight rows of
  `docs/native-elements.md` are in the app (counts in "What landed"); the
  survey tables there are the original notes. Traps: popover is used only
  when `HTMLElement.prototype` has `popover` (macOS 10.15/11 keep the
  overlay) and `#toasts` (`popover="manual"`) is re-shown after a dialog
  or lightbox; prompt modals pass `form: true` and every button has an
  explicit `type` (an untyped button inside a form submits); the QR paste
  box stays a textarea and ignores Enter during IME composition;
  `field-sizing` on the composer is behind `@supports`, with `sizeComposer`
  kept for Android 7 and Safari; day-chip `<time>` uses a local
  `YYYY-MM-DD`, not a UTC slice; a file chosen in the browser is written
  into the wasm core with `writeCoreFile` (shells still use
  `resolve_upload_path`); toast close
  is `CLOSE_SVG` at `--ico-2`. Tests: `tests/native-elements.test.mjs`.
- `app/js/mock-core.js` — self-contained demo backend when no real core is
  reachable (`localStorage["velta-mock"] = "1"` forces it). Implements the
  same contract surface as the real core, including
  `accountId`/`accountEpoch` (undefined values made `a?.x === a.x` guards
  pass on null and crashed demo mode), with no-op demos for vCard and
  backup transfer.

- **HTML mail/attachment viewer** (`_openHtmlOverlay`, chat-view.js;
  1.4.40 link fix): a sandboxed (`allow-scripts`, no `allow-same-origin`)
  srcdoc iframe — a plain link click would navigate the FRAME ITSELF and
  `target=_blank` dies in the sandbox/wry, so the overlay injects a
  capture-phase interceptor (`HTML_VIEW_LINK_JS`) that preventDefaults
  anchor clicks and postMessages the href to the parent, which routes it
  EXACTLY like chat bubble links (`openHttp` → `openInAppBrowser`: PWA new
  window, Android in-app browser chain, desktop opener plugin). The snippet's bytes are hash-whitelisted in `script-src`
  (§8) — the parent cannot reach into the opaque frame any other way.

- **Chat info actions** (1.4.41): the group/channel/1:1 sheet carries, in
  eligibility order — Edit group/channel (channels: only when the core's
  `can_send` grants it, the same rights source as the composer; groups
  keep it for every member), Add members (groups; shared multi-select
  `pickContactModal` → `addChatMembers` → `add_contact_to_chat`),
  Invite via link/QR (groups + channels; `showInvite(inviteQrProvider(
  chat.id))`), a Notifications row opening the timed mute dialog
  (`setChatMuted`: `{kind: "NotMuted"}` / `{kind: "Forever"}` /
  `{kind: "Until", duration: seconds}` — MuteDuration is an internally
  tagged enum on the wire (`#[serde(tag = "kind")]`); bare strings fail
  deserialization SILENTLY, which is exactly what broke the ⋮ menu's Mute
  (`setChatFlags({muted})`) until 1.4.51 — wire-shape regression tests in
  `tests/mute-wire-shape.test.mjs`), and a
  Disappearing messages row (`get/set_chat_ephemeral_timer`, seconds,
  official option list). Editors opened FROM the sheet replace its modal
  history entry, so every close path must `await modalHistorySettled()`
  and reopen the sheet — skipping that tears the sheet down with the
  dialog. The ⋮ chat menu carries Leave group/channel
  (`leaveGroup` → core `leave_group`; not offered for mailing lists, which
  reject self-removal) behind a danger confirmation; the
  left chat turns read-only in place (composer hidden, history stays).

- **Post-1.4.34 UI surface** — settings are checkbox rows in the drawer
  (`data-toggle` labels + change handlers in ui.js; Demo mode is the renamed
  mock toggle; Send on Enter is `velta-send-enter`, "0" = off, read by the
  composer keydown, which also guards `isComposing`; Remember scroll
  position in chats is `velta-remember-scroll`, "0" = off, default on
  (#70) — see
  "Remembered scroll position"). Profile flows live in
  one tabbed modal: `openProfileManagement()` (app.js) — Add profile (relay
  input + QR scan → `addAccountFromInvite`), Second device (provide-QR pane +
  receive hand-off), Export backup (`exportBackup` + `imex-progress`;
  desktop folder picker, Android system save dialog (the core tar is
  written in the cache and copied onto the content URI — the app-private
  `exports/` dir is not a place the user can open), and in the PWA the
  wasm branch writes the core's `.tar` into memfs `/backup/export` and
  downloads it — gzip-compressed via `gzipBytes` as
  `velta-backup-<addr>-<date>.tar.gz` (plain byte-identical `.tar` where
  CompressionStream is missing — detect by identity, the `.gz` suffix
  follows the bytes, #104). The wasm core has no `sqlcipher_export`
  (#331): unencrypted export uses `VACUUM INTO` and copies the snapshot
  from sqlite-wasm-rs's MemVfs into tokio memfs before the tar is packed;
  a passphrase fails with a clear error. PWA Import backup (and the splash
  restore action) picks a `.tar` / `.tar.gz`, gunzips in the browser if
  needed, writes it to `/backup/import` and calls `beginBackupImport` /
  `importBackup`. Encrypted or passphrase-protected files are refused —
  restore those in the desktop or Android app. The core imports plain tars
  only: both shells route a picked backup through the `prep_backup`
  command (sniffs the `1f 8b` magic, gunzips to a temp file, else
  passthrough); Android's `resolve_content_uri_blocking` tail runs the
  same helper. No zip wrapper — restore imports the decompressed `.tar`
  directly), Delete profile
  (danger tab: typed-address confirm, last-profile refusal, transition
  guards; `rpc-core deleteAccount()` wraps `remove_account` with
  switchAccount's epoch boundaries and follows the core's reconciled
  selection, #100). A checkbox row above the panes, "Sync only active
  profile" (`velta-sync-only-active` in localStorage, read by
  `rpc-core init()`), quiesces background accounts: all for-all-accounts IO
  paths funnel through `_startIo()`; `switchAccount` stops the old account's
  IO only after the selection commits; `applySyncMode()` applies a
  mid-session toggle (#101). Tabs lock
  (`.pm-tabs.locked`) while a flow runs. Modals are full-screen below 600px
  viewport (`.modal-compact` opts out — confirmations use it); on desktop
  they fill the chat-list pane (width mirrors .sidebar via clamp, height
  stops above the list bar; in-chat modals stay full-screen via
  `:has(.app.chat-open)` gating — phones stop above the bottom bar in list
  context, by design: cee7084, Pavel's choice; see §11 "Phone modals keep
  the bottom bar"). Inner scroll areas inside modals are fine. Modals ride a `{velta:'modal'}` history entry — Android BACK
  closes the top modal (lightbox pattern; replacement reuses the entry,
  `modalReplacing` guard). Toasts are `<details class=toast>` bars anchored
  above the composer/bottom bar: 3px shrinking timer bar (danger red for
  errToast) whose animationend dismisses, one-line ellipsis,
  overflow-gated expand chip (re-measured after `document.fonts.ready`),
  copy button in the open pane, the house close icon in the summary. `opts.undo`
  adds an Undo button in the summary (`opts.action = { label, run }` adds one
  generic action button the same way, e.g. multi-device "Turn off again"); the click preventDefaults so the
  `<summary>` does not toggle, then dismisses. Clicking pauses
  the dismissal timer — expandable toasts via the native open/close toggle,
  one-liners by toggling pause/resume directly (they used to vanish
  mid-read). On the desktop
  two-pane layout the bar spans the ACTIVE context column only — the list
  pane in list context, the chat area above the composer with a chat open
  (`body:has(.app.chat-open)`: `#toasts` sits outside `#app`, a descendant
  selector can never match); phones keep the full-width bar. Bubbles cap at `min(480px, 90%)` (avatar rows −50px). Jump targets
  outside the loaded window (search hits, quotes, pinned bar) fetch older
  pages via `_jumpFetchAndScroll` (page cap `jumpMaxPages`) then
  `_scrollToItemSeek` — the scroller has no scroll-to-item API (a window
  opened mid-history reloads the tail first). Arrivals in local (P2P)
  chats mark-read through `markReadSoon` (400ms coalescing, flushed on
  close); other chats mark seen on screen (§5.1 "Read tracking").
- **Profile/chat info editing (post-1.4.35, merged editor per issue #16)** —
  the sheet's action row (`data-pa`) is context-shaped: ONE editor button
  opens `showEditProfile` (name + avatar + description in a single modal).
  Self = Edit profile (delegates to the drawer's `editProfileFlow`, which
  also applies `setSelfStatus` for config `selfstatus`); groups/channels =
  the same modal (`contactId: 0, kind: "group"` → `renameChat` = core
  `set_chat_name`, `setChatImage` = core `set_chat_profile_image`, null
  image clears, `setChatDescription` = core 2.62 `set_chat_description`);
  empty string clears a description. 1:1 keeps Send / Edit name (the local
  custom name) / Block, and a contact's bio stays read-only. Descriptions
  are applied only when changed (group edits inform members core-side).
  PWA/wasm: `pickProfileImage` writes the file to `/uploads/` via
  `writeCoreFile` before `setAvatar` / `setChatImage` — a data URL is not
  a path (core looks for `/data:image/...`). Mock has no `writeCoreFile`
  and still stores the data URL. `tests/avatar-upload.test.mjs`.
  MockCore mirrors all the methods —
  `tests/description-edit.test.mjs` pins the wrapper arguments and the mock
  roundtrips. KEEP: call `modalHistorySettled()` before reopening the sheet
  after an editor that closed ITSELF (`showEditProfile` does): its close
  schedules `history.back()` and the late popstate tears the reopened sheet
  down (the reopen reuses the dying `{velta:'modal'}` entry). Opening
  `showChatInfo` while a modal is still up is race-free (showModal →
  closeAllPopups replaces it and skips the history consume) — prefer that
  shape. The self branch must also refresh the sheet stub from
  `state.account` before reopening (it carries the name captured at open
  time). The 1:1 Edit-name flow still closes-then-reopens without settling —
  same latent race, so far tolerated.

---

## JavaScript / Frontend conventions (verbatim from root AGENTS §6.2)

### 6.2 JavaScript / Frontend

- ES modules, no transpiler, no npm dependencies in the frontend.
- Components are custom elements built on the local `VeltaElement` base class
  (`app/js/components.js`; the vendored Elena library was removed 2026-12-04).
- Semantics/accessibility and progressive rendering of the UI: read
  `docs/web-components-audit.md` (findings A1…D4 with file:line refs) and
  `docs/web-components-plan.md` (phased plan) before touching components,
  dialogs, the drawer, the chat list or message rows.
- Modals, overlays, menus, popovers, toasts and Android BACK handling: read
  `docs/modals-audit-and-plan.md` (inventory, WebView support matrix,
  `<dialog>` conversion plan; supersedes plan items 0.4/2.4) before touching
  `showModal()`, the lightbox, webxdc/HTML-viewer/in-app-browser overlays or
  the call screen. The `<dialog>` conversion in that plan has not started.
  `docs/native-elements.md` records the native controls that landed on
  2026-10-07 (popover, forms, `<progress>`, `<time>`, composer hints,
  field-sizing); its survey tables are the original notes.
- Keyboard shortcuts and accessibility beyond the component audit (focus
  order, roving tabindex, reduced motion, forced colors, contrast, text
  scaling, touch targets, TalkBack): read `docs/accessibility-and-keybindings.md`
  (Delta Chat Desktop shortcut reference, gap table, phased plan P0–P5)
  before adding any key handler. New shortcuts go through the planned
  registry (`app/js/keybindings.js`, plan P0.1), not ad-hoc `keydown`
  listeners. Enter handlers must ignore IME composition (`isComposing`).
- SVG icons are inline strings; no icon library. Canonical set is `P`/`ICON`
  in `app/js/icons.js` (**93** glyphs on master) mirrored by generated
  `ui/VeltaIcons.kt` (`node tools/gen-kmp-icons.mjs`, never hand-edit). Pruned
  names are test-banned (`tests/icons.test.mjs`): `dash`, `loop`, `check` →
  `tick1`, `playDiag`/`videoPlay` → `playFilled`, `downloadTray`/`downloadBar`
  (use `notifications`/`download`/`smileyOutline`), `bell` → `notifications`,
  `markRead` → `tick2`, `otherRelay` → `wsTransport`, `dotsVertical` →
  `dotsVerticalLg`, `openExternal` → `openLink`, `imageQuality` → `photo`,
  `relaySend` → `send`. Filled brand marks `LOOP_SVG`/`DASH_SVG` live outside
  `P`; `data-icon="loop"`/`"dash"` placeholders hydrate to them. Drawer
  glyphs must be pure outline. `qr` keeps Biticon MIT `QR_GLYPH`; `invite` uses a
  separate 20px-legible outline QR glyph. House strokes on drawer/bar/menu rows
  snap to integer device px via `--icon-sw-*` (`icon-stroke.js`).
- CSS is a single hand-written file (`app/css/main.css`).
- The plain `app/` tree has no service worker (`app/sw.js` was removed,
  #48). The dist worker's cache name is the content hash in §4.2.1, not a
  hard-coded constant.
- `app/vendor/` files carry local fixes for upstream bugs (the zoom
  normalization and the tail-window snap in `virtual-scroller.js` are
  patches, not upstream code — VENDORISSUES #1 and #18).
  Read `VENDORISSUES.MD` before upgrading or re-vendoring any of them, and
  re-apply the local patches afterwards.
- **Modal async flows: settle BEFORE close.** `showModal`'s `close()` fires
  `onClose` synchronously, and `onClose` handlers typically resolve the flow's
  promise with null/`false`. If the flow calls `close()` first, the close-path
  settlement wins the `settled` race and the real result is silently dropped
  (this swallowed every successful QR scan once — the reject toasts worked,
  successes vanished). Always `finish(result); close();` — never the reverse.
- **Never open the Android soft keyboard over the camera.** Focusing an input
  raises the keyboard; any scan flow must `blur()` inputs while scanning and
  focus back only when returning to paste mode (`qr-scan.js` gates its initial
  `focus()` on the camera being unavailable).
- **CSS `display` beats the `hidden` attribute.** An element with both a
  class rule `display: flex|block|…` and the `hidden` attribute stays visible
  (author styles always win over the UA rule). Add an explicit
  `.foo[hidden] { display: none; }` whenever a styled container is toggled
  via `hidden` (bit us on the splash's action/form panes).
- **No BOM when rewriting files on Windows.** PowerShell 5.1
  `Set-Content -Encoding UTF8` always writes a UTF-8 BOM, and tauri-build's
  JSON parser dies on it (`unable to parse JSON Tauri config file … expected
  value at line 1 column 1`) — it killed both release workflows of v1.4.24
  (Windows + Android) at the `velta-app` build-script step while every other
  tool (cargo, node, browsers) accepted the BOM silently. Rewrite files with
  `[IO.File]::WriteAllText($f, $text)` / `WriteAllBytes` (BOM-less UTF-8), or
  after any `Set-Content -Encoding UTF8` sweep, check and strip the
  `EF BB BF` leading bytes of every touched file before committing. Full
  incident: `docs/agents/release-ci.md`.

---

## Renderer contract suites (verbatim from root AGENTS §7.2)

Chat-list time (`app/js/format.js` `formatListTime`/`formatDay`,
`tests/format-list-time.test.mjs`): LOCAL CALENDAR days, not a 24 h window —
today `HH:MM`, yesterday `Yesterday`, 2–6 days ago weekday, same year `Oct 3`,
older with year; future timestamps never get a weekday. Never pass
`hour12:false` together with `hourCycle:'h23'` (V8 renders 00:05 as 24:05).

Instant View research (AMP vs Readability vs JSON-LD, not implemented):
`docs/research/instant-view-research.md`.

Own-reaction toggle (`app/js/reactions.js`, `tests/reaction-toggle.test.mjs`):
core `send_reaction(acc, msgId, list)` REPLACES our whole reaction set, so
`[]` removes it and `[e]` replaces it; Velta keeps one emoji per sender.
`reactionToggle(reactions, emoji)` → `{send, removing, reactions}`: tapping
the emoji we already sent removes it, any other replaces it. All entry points
(chips under the bubble, desktop quick-reaction menu, phone sheet incl. the
emoji tray, message-info chips) go through `ChatView._toggleReaction`, which
patches chips optimistically via `onMsgUpdated` and rolls back + toasts on
error. `core.setReaction(chatId, msgId, list)` (rpc + mock) is the wire call;
`addReaction`/`clearReaction` stay for the battery marker. Chips are
`<button aria-pressed>`; our emoji is `.mine` / `aria-pressed="true"` in the
chips, the sheet (`showMessageSheet({selected})`, shown first if not in the
grid) and the context menu (`pressed` item → `.ctx-item.pressed`). Local P2P
chats (`chat.isP2p`, 1:1 and groups) carry no reactions (`reactions: null`,
`addReaction` not proxied), so the React entries and chip taps are off there.

Recent commands (#135, `tests/recent-commands.test.mjs`):
`app/js/recent-commands.js`. Sending a message whose first line starts with
`/` (not edits) records that first line, trimmed, ≤64 chars, into
localStorage `velta-recent-commands` = `{acc: {global: [...], chats: {chatId:
[...]}}}` — distinct, most-recent-first, capped 10 per list (≤200 chats per
account, oldest pruned). Lookup is PER-CHAT, falling back to the account-wide
global list when the chat has none. When composer text starts with `/` (single
line) a `role=listbox` `<ul id=recent-commands>` is appended inside
`#main-composer` (made `position: relative`), `bottom: 100%`, prefix-filtered
case-insensitively. Textarea gets `aria-autocomplete/aria-expanded/
aria-controls/aria-activedescendant`. ArrowUp/Down move, Enter/Tab insert the
active option (Tab with none = first), Escape/blur/send hide; Enter with NO
active option still sends. Selection inserts `cmd + " "`, never auto-sends.
Option taps `preventDefault` on pointerdown/mousedown so the Android soft
keyboard stays up. `_bindComposer` keydown calls `handleKey` FIRST. There was
no @-mention autocomplete to reuse; styles mirror `.ctx-menu`.

Attach menu apps and commands (#137, `tests/app-browser.test.mjs`):
the attach menu adds two `<details>` — Apps (10 most recent webxdc apps
this account sent or opened, plus Browse apps…) and Commands (the same
per-chat list; a tap inserts `cmd + " "`, never sends). Recent apps are
localStorage `velta-recent-apps`. Browse loads `{mirror}/xdcget-lock.json`
through core `get_http_response` (the page CSP has no https connect-src).
The default mirror is `https://apps.testrun.org`; extras are
`velta-xdc-mirrors` (≤8). The last mirror that returned a non-empty catalog
(`velta-xdc-mirror-ok`) is tried first; a throw or an empty index skips to
the next. A download is sent only when `isValidXdc` accepts it, from that
mirror's `cache_relname`.

Admin groups (#177, core quilt #19) are **disabled and archived since core 2.71.0** (`archive/admin-groups/README.md`):
`ADMIN_GROUPS_ENABLED = false` hides the New group switch, `rpc-core.js` / `mock-core.js` never report an admin
(`getGroupAdminId` → null), KMP's `groupAdminIdOf()` returns null; grep `ADMIN_GROUPS_DISABLED`. The text below
describes the archived feature, whose rules stay in place for a restore.
Admin groups (#177, core quilt #19, ArcaneChat-compatible): `app/js/admin-group.js` (`adminCaps(chat)`) decides
which controls show from `chat.groupAdminId` (rpc-core `getGroupAdminId` → FullChat.groupAdminId; 1 = us,
null = regular group). The chat info sheet and chat-view load it themselves. Non-admins never see edit/add/invite/
pin/timer actions; the admin gets Remove on members and delete-for-everyone on any message. The receiving cores
enforce the same rules, so the UI only mirrors them. Messages from the group admin carry an
**Admin chip** in the sender line (after the bot chip; 88c1620), patched into already-rendered rows when
`groupAdminId` loads late; mock demo via `?mockadmin=`. Shipped in 1.4.88. Plan, interop and limits: archive/admin-groups/admin-groups-plan.md.

UI language (#129, `tests/i18n.test.mjs`): English in the source is the
key. `app/locales/fr.json` and `ru.json` map that key to a translation; a
blank or missing value stays English. Settings → Language (also the
`language` line in a settings export) stores `velta-lang` as `fr` or `ru`
and reloads; English removes the key. `documentElement.lang` follows it
(`ui-scale.js` before first paint). `t()` runs in menus, toasts, modals
and footer buttons, and `translateTree` fills `data-i18n*` in `index.html`.
Drawer rows whose label is `Something: on/off` stay English. Picker names
are English, Français, Русский and are not translated. Velta, Velta Circle,
Velta Beam, QR, Delta Chat and chatmail stay as written.

Hashtags (#134, `tests/hashtags.test.mjs`): `app/js/hashtags.js` finds
`#tag` (Unicode letters/marks/digits/`_`, at least one letter, ≤64 chars,
`#` must start a word — `C#`, `&#123;`, `a#b`, `##x` stay text; `#123` is an
issue number, not a tag). markdown.js scans only the text left after
`[label](url)`, bare and scheme-less links, so URL `#fragments` are never tags,
and renders `<button type="button" class="hashtag" data-hashtag="#tag">`
(native focus + Enter/Space). chat-view's row click dispatches
`velta-hashtag`; app.js `openChatSearch(prefill)` opens the existing
"Search in chat" modal prefilled (core `search_messages` scoped to the
chat; P2P chats filter loaded rows). `` `code` `` spans (#156,
`tests/code-span.test.mjs`) are taken out before links, emphasis,
hashtags and mentions: a paired same-line backtick span renders
`<button type="button" class="msg-code" data-copy-code>` and chat-view
copies its text on click. Unpaired, empty, or cross-line backticks stay
literal. There is no fenced code block.

The suites pin renderer logic without a browser: account isolation
(rpc/chat/app), event polling, message-update hardening, read tracking,
scroll restore, incremental chat list, category bar, local groups/media/typing,
plus the newer areas — relay-line connectivity parsing, the offline
escalation (`relay-offline-state.test.mjs`) and the #102
delayed-send state machine (`relay-send-error.test.mjs`), profile deletion
wrapper boundaries (`delete-account.test.mjs`), the sync-only-active IO
funnel (`sync-only-active.test.mjs`), wasm worker boot/checkpoint ordering
driven through the real worker script (`wasm-boot-order.test.mjs`), the
identity-backup crypto + restore-ordering pins (`identity-backup.test.mjs`),
the refresh lock wait (`wasm-session.test.mjs`),
numbered OPFS snapshots + sqlite export (`wasm-opfs-snapshot.test.mjs`),
identity-restore checkpoint-before-reload and SW update (`pwa-update-and-restore.test.mjs`),
backup export naming/gating + gzip round-trip (`backup-export.test.mjs`),
PWA notifications + wake-lock wiring (`pwa-notify-wakelock.test.mjs`),
the splash version line (`splash-version.test.mjs`), and
the modal-history
contract — join-invite confirms AND the add-relay reopen points
(`join-invite-flow.test.mjs`).

The local-chat suites (`local-*.test.mjs`) pin the adapter contract of local
groups (ids, ticks derived from per-member acks, system lines, member
management), group media (per-member transfer state, aggregated bar, Retry,
de-duplication) and the typing indicator (3 s repeat / 5 s idle sender, 6 s
expiry, the off switch, multi-name text). The engine side is covered by the
`p2p::tests` Rust unit/integration tests (`cargo test --lib p2p::` in
`velta-app/src-tauri`).

These cover the account-isolation contract: stale account results (A→B→A),
entry-account-pinned RPCs, view lifetime across close/reopen, per-account
drafts, popup settlement, attachment flows (the image preview modal is
settled by clicking its Send button in the stub DOM), and the event
long-poll contract: expired `get_next_event_batch` requests stay registered so
their late responses are dispatched (never dropped) and dispatched exactly
once, with account attribution still enforced; a batch re-polls immediately
(no per-event pause, #25), `velta_core_events` notifications (Android
batches forwarded by the Rust poller) are dispatched the same way,
handlers run in arrival order and a stuck handler
holds the queue for at most `eventHandlerStallMs`. The hardening suite pins the
event-storm defenses: duplicate message updates take the changed path at
most once (no repeated `onItemHeightDidChange` for unmounted rows), row
signatures survive unmounted updates, and `msgs-changed` bursts collapse
into one tail refetch per gap. The chat list refreshes incrementally
(#25): `chatlist-changed` refetches the entry ids (plus items only for new
chats), `chatlist-item-changed{chatId}` refetches that one item, bursts
coalesce into one trailing refresh, the archived count uses ids only,
Diagnostics appends patch their row locally without chat-list RPCs, and
local chat (`velta-p2p`) or cores without `chatlistEvents` keep the full
refresh. Opening a chat costs one `getChat` (a single chatlist item, never
the whole list), handed to `chatView.open(chatId, chat)`. Row mounting is
windowed (#44): the first `CHAT_ITEM_FULL_ROWS` (40) rows are full
`<velta-chat-item>`s, the rest are fixed-height `.chat-item-ghost` divs
(66px — one real row) that an IntersectionObserver (600px rootMargin)
upgrades as they approach the viewport; ghosts are never downgraded, and
environments without IntersectionObserver (the headless harness) mount
everything as before. Item data for every row is always in `state.chats`
(one bulk RPC), so an upgrade is pure DOM work. Run them after touching `rpc-core.js`,
`app.js`, `chat-view.js` or `ui.js`.

---

## Device-chat texts and @mentions (verbatim from root AGENTS)

### Device-chat texts (Velta wording, no core change)

Core writes its device messages from stock strings. `app/js/velta-strings.js`
holds Velta's versions and `JsonRpcCore._applyVeltaStrings()` sends them with
`set_stock_strings` on every boot/reconnect (they are in-memory, process-wide).
The Velta welcome IS core's `core-welcome` message (StockMessage 71), so core
adds it once, at the first configure only; already-configured accounts carry
that label and never get it; imported backups are skipped by core.
`_prepareFirstConfigure()` claims `core-welcome-image` (empty message) on
unconfigured accounts so the Delta Chat photo never lands. Tests:
`tests/velta-device-messages.test.mjs`.

### @mentions (no core change)

`app/js/mentions.js` + docs/mentions.md. Wire format is plain text
`@Name (XXXX)` (XXXX = first fingerprint group, from `avatar.js
fingerprintFor`). chat-view loads the open group's members + codes
(`_loadMentionMembers`, ≤600 ms before first paint), passes them to
`renderMarkdown(text, { mentions })` and the picker; `_mentionKey` is part
of the row-cache signature. Muted-chat notify exception: `app.js`
incoming-msg (`mutedChatAllows`) and Rust `bg_notify_incoming`
(`mentions_in_muted`, `text_mentions_name`, name only). Tests:
`tests/mentions.test.mjs`.
