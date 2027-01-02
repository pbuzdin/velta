# KMP agent UI notes and feature ledger (moved from velka-kmp/AGENTS.md)

Moved verbatim on 2026-12-28 during AGENTS budget restructure. Root
`velta-kmp/AGENTS.md` holds summaries and routes here. Grep for your feature.

## Shipped feature ledger (from KMP AGENTS header, verbatim)

**2026-11-13: the #321 visual shell is COMPLETE — all five steps shipped
and audited against the code** (theme tokens, web-parity icons, stable
composer/header, bubbles/quote/markdown/list rows, appearance settings +
en/ru/fr strings). KMP is a work in progress; the Tauri app remains
Velta's shipping Android client; the Rust UI preview is a separate
work-in-progress experiment (#314). Phase plan in #192: N1 design port
(Prism + identity matrix — shipped, see PrismIdentityTest), N2
conversation notifications + RPC timeout/respawn (shipped), N3 AGSL glass
on the composer and header (shipped), N4 release signing still open.
Fidelity follow-ups #323–#328 closed 2026-11-21 (#329 closed 2026-11-14).
#334 steps 1–10 are in. Step 11 is in: search in chat,
image viewer and opening files, in-app video and voice, group
rename/add/remove, second-device QR plus export backup, SOCKS5 via
`velta://proxy`, Android message links in a Custom Tab, and Android
webxdc in a WebView (`get_webxdc_blob`). Desktop does not run the apps.
This is not the Tauri sandbox.
The 0.9.0 / #358 wave is in (pin tray, read position, disappearing
timer, own-profile editor, auto-download / text-only, background
catch-up / boot / toggle / UnifiedPush settings, swipe motion, attach
editor, floating reply card, swipe-back blink fix); #357 JNI, the
#378 rotation FGS fix, and the launcher icon (#382 badge, later the ice default plus an App icon picker) are in too.
Later #358 slices in this tree: strict relay and `velta://proxy` message
cards (`ui/InviteCards.kt`; `velta://ws` stays plain text), sticker sends
via `send_msg` viewtype `Sticker` so a reply quote survives, chat
appearance (text size, corners, hyphenation, liquid-glass composer
switch), and an Android app-lock PIN beside the biometric lock. Desktop
has no PIN control and does not encrypt a keyless accounts dir. No
Windows Hello. Stickers open from the Attach menu only — the composer
button and its `velta-stickers-in-attach` pref are gone (web parity).
Reply threads count quotes (`get_reply_counts`; the loaded window counts
only when history is complete), show "N replies" and a side button, and
open a 70% sheet (history dimmed, go-down hidden) that keeps the next send quoting the parent
(`ui/ThreadRules.kt`). Forward and share pickers filter with the same chips
(All / People / Groups / Channels / Bots / Saved). The forward picker
also has the known-contacts toggle. Subscribed channels (InBroadcast) are not forward targets. An owned outgoing channel offers
Invite via link/QR. Backgrounding with the connection on waits 5 s, then
posts a silent "Sending…" card while `is_sending_finished` is false and
drops it on resume. Groups and channels use the same editor for the
name, picture, and description. A 1:1 contact offers Edit name, local
only; the bio stays read-only.
A mail bubble clamps at 12 visual lines (`READ_MORE_LINES` in
`ui/Markdown.kt`): Read more / Show less. "Show Full Message…" is
separate and only when `hasHtml`. A picture or video leaves 5dp under
itself before the caption. Tapping a group or contact invite you already
joined opens that chat (`secure_join` returns the existing id).
`versionName` is 1.1.3 (Android, untagged on master; latest published prerelease is `kmp-1.1.2-preview`). The desktop installer `packageVersion` is 1.1.3. Slice ledger: docs/PHASES.md.

---

## UI (#321 visual shell + N3 glass)

- Chat-list header: centered logo + search ONLY (toggles the Search side
  view — the icon swaps to close while it is open, web syncHeaderButtons),
  then the relay strip. One segment per transport with its OWN state color
  (web parseConnectivityHtml port — see `ui/RelayStates.kt`; empty parse =
  the single account-connectivity segment). **The 6dp meter is the only
  tappable part** (opens Relays): the zone's 10dp padding bands are visual
  spacing, NOT hit area — padding before clickable, or the bands swallow
  the category chips' taps below. Pull-down >32dp while the list sits at
  the very top overlays the web's `.relay-detail` chips for 4s (web
  pull-open): one pill per segment — `maskRelayDomain` ("rel*.dev" — first
  3 chars + star + last dot label) + segment title, the send relay marked
  with an envelope in its own state color. Both list gestures ride the
  ChatsView CONTAINER, not the LazyColumn — empty categories render the
  empty-state Box instead of a list and the gestures must survive.
- Chat-list bottom action bar (`ListBar`, .list-bar port, #329 COMPLETE):
  solid bgSidebar + 1dp top border, IN-FLOW (not glass), stretch 46dp
  buttons, icons at --ico-4 = 22dp. Chats/Contacts/Calls/QR toggle side
  views via `AppModel.toggleListView` (web setListView: tapping the
  active view returns to chats; active = accent ink + 2dp inset bottom
  accent line, top corners squared); "+" = the .bar-accent square (accent
  bg, radius 8 — #109: never a tab) opening the New-chat view; Menu opens
  a drawer over the list (profile, Saved Messages, your QR, join, Velta
  Loop, Relays, Settings). It stops above the bar so Menu toggles it.
  No Refresh item. Android
  back inside a side view returns to chats (`PlatformBackHandler(enabled)`)
  — the expect/actual grew an `enabled` parameter for this. At the ROOT
  (`ChatListScreen`, plain chats) `PlatformRootBackHandler` backgrounds
  the app (`moveTaskToBack`) instead of letting the activity finish to the
  launcher (#443); it arms only when nothing else can close, and later
  compositions (dialogs/sheets) still own the back first. Settings,
  Relays, Profiles, and Join consume back the same way their chevron
  does, and an open Settings group collapses before the screen closes.
  Webxdc back returns to the chat it was opened from. Desktop back is a
  no-op, so those screens keep a visible Back control.
- Category chips (#57, web .chat-cats, `CategoryChips`): All / Unread /
  People / Groups / Channels / Bots / System, equal-flex pills (11.5sp,
  active accent bg + onAccent ink). `chatCategoryOf` lives in
  `ChatCategory.kt` (pure, vector-tested): self-talk/device/deaddrop →
  system, Group → groups, Mailinglist/Broadcast → channels, single → bots
  (ContactObject.isBot) or people. Unread is a filter across the kind
  buckets, not a bucket. Selection persists under the web's
  `velta-chat-category` key; bot flags come from ONE lazy `get_contacts`
  call (web ensureContactBots) — a failed fetch keeps the old flags.
  **Swipe gesture**: a horizontal drag on the chats list steps one chip per
  gesture, left = next / right = previous (`swipeCategoryStep`, pure fn in
  ChatCategory.kt — 48px threshold, horizontal must dominate vertical by
  1.4×, the web's own axis ratio; shallower drags are scrolls and pass
  through). Works on empty categories too — the detector rides the
  container, not the list.
- Main-screen side views (rendered IN PLACE of the list, web setListView):
  Contacts (`get_contacts` rows + the `velta-known-contacts-only` toggle,
  default on; tap → create_chat_by_contact_id → open), Calls (LOCAL log
  under `velta-call-log`, capped 30, fed by the core `CallEnded` event —
  the core stores no call log), Your QR code (`get_chat_securejoin_qr_code_svg`
  → the code text IS the canonical invite link; **per-domain tabs**
  (web mountInviteDomains: `velta.cc` default-first + i.delta.chat /
  i.deltachat.id / i.gluek.info — `AppModel.INVITE_HOSTS` — plus extra
  hosts from `velta-invite-hosts`; selection persisted under
  `velta-invite-domain`, the default stores by REMOVING the key):
  `rewriteInviteHost` slices the canonical `https://i.delta.chat/#`
  prefix and re-hosts the payload byte-identical (velta.cc → the
  `/join/?` universal form, i.delta.chat keeps that core URL, mirrors →
  `/host/#`). **Every tab draws `BrandedQrSquare`** — the web's
  brandedQrSvg: LOCALLY built white 512² square, 48px quiet zone, matrix
  scaled 416/size, the VELTA_QR_LOGO badge dead-center (white ring r56,
  #1c1c1c disc r48, V mark 84×84). Every tab draws the square, including
  i.delta.chat — the shipping web app does the same since #379. The
  copied/shared link on that tab stays the canonical
  `https://i.delta.chat/#…` URL. Backup-transfer QR keeps its own core
  card. Link chip +
  Copy/Share ride the SELECTED domain's link (injected `shareText` seam,
  ACTION_SEND on Android); Scan tab reuses ScanActivity, desktop hides
  it), Search (live name filter, min 2 chars, first 30 + the Archived tab
  = `get_chatlist_entries` with listFlags=1, DC_GCL_ARCHIVED_ONLY), and
  New chat ("Start something", web newChatOptions order — new chat
  (single-pick), new group (multi-pick + name dialog + Admin group switch, hidden while admin
  groups are archived since core 2.71 (ADMIN_GROUPS_ENABLED, ui/AdminGroupsFlag.kt)
  → create_group_chat / create_group_with_admin + add_contact_to_chat),
  new channel (create_broadcast), join invite / add relay / add account →
  Join screen. "New local group (no relay)" shows when Velta Loop is on
  and the engine is up). Row previews ride `listPreview` and for media types pass
  `summaryText2` through UNCHANGED — the core's summary already embeds
  the type emoji (`summary.rs get_summary_text_ext`, add_type_emoji:
  "📷 help", "🎥 Video", "📎 file – text"; re-prefixing showed one
  received photo as "📷 📷 caption"); the "Draft:" prefix renders red
  UNTRANSLATED (the core owns that string; the web hardcodes it too —
  only "Contact request:" is an L.t key).
- Chat-list rows = the web .chat-item anatomy: 48dp avatar tile at 22%
  radius (`AvatarTile` — identity matrix for key-holding 1:1 peers, a
  single contact's PHOTO sits ON the matrix (inset 19.17%, 2.5% padding,
  #1c1c1c ring, radius 24.3% — web avatar.js/main.css:1754), saved/device
  135° #5aa2e6→#8774e1 gradient tiles with avatarStar/device icons at 55%,
  group photos full-bleed, contact-color/Prism initials otherwise),
  15.5sp/600 name + 12sp formatListTime stamp (today
  HH:MM, Yesterday, weekday < 7d, "MMM d", with year), ticks from
  summaryStatus (18-28 = outgoing: clock/warn-red/tick1/tick2-read) before
  a 14sp dim preview, right slot priority unread > pin > mute, badge =
  accent-2 pill (min 23dp, 12.5sp/600, "999+" cap; muted variant =
  textDim bg + **onBadgeMuted** ink — a generated token since the
  velta.cc/design pass; light theme = #f4f4f4, the dark ink read 2.6:1).
- Design-page contracts applied (velta.cc/design, generated from
  main.css): chips' active ink = **onAccentChip** (identical to onAccent
  in every theme today — the token exists so a future split can't break
  silently); `VeltaDialog` = the web .modal contract (centered radius-16
  bgSidebar card w/ 1px border over a 45% scrim, width ≤420dp; FULL-SCREEN
  below a 600dp window width like the web's ≤600px breakpoint; ONE filled
  accent confirm + text cancel; scrim/back dismiss; text fields use
  placeholder hints, never floating labels); `Modifier.rowSurface(...)`
  = the web states contract — shared interaction source with
  `.clickable(indication = null)`, draws hover bgHover / 2dp focusRing
  outline / selectionBg (web: "hover and focus change surfaces, never
  text"); chips pass `hover = false` (their hover changes ink).
- Settings screen (#321 step 5): theme radios (Auto/Dark/Light/Brutal) +
  "Pure black (AMOLED)" flag shown only while the effective theme is dark
  (AMOLED layers on dark — `veltaEffectiveMode` pins app.js applyTheme),
  accent presets + custom #hex through `Accent.derive` (WCAG-checked),
  language radios (en/fr/ru, native names) applying LIVE (no reload —
  compose state, not stamped DOM), and Invite link domains (add or remove
  an extra host). Persisted via the `CorePlatform.pref`
  seam under the web's OWN localStorage keys (`dw-theme`, `velta-amoled`,
  `velta-accent`, `velta-lang`, `velta-invite-hosts`, `velta-invite-domain`):
  SharedPreferences on Android,
  java.util.prefs on desktop; "en" and the stock accent store by REMOVING
  the key (web convention).
- Composer = web footer.composer (48dp icon buttons at 26dp icons,
  48dp-min 16dp-radius input wrap on bgSidebar + 1dp border, naked
  BasicTextField 15.5sp/1.3, armed-send tint). Attach menu (web
  chat-view.js): Photo / Video / Camera (FileProvider capture) / File
  (SAF mime pre-filter). Stickers is that menu, always (the composer
  button and its pref are gone — web parity). Staged attachments show a 96×64
  letterboxed thumbnail (EXIF-aware; video first frame + play/duration);
  Edit on a still opens the pre-send crop/draw editor
  (`ui/ImageEditRules.kt`: aspect presets, 90° rotate, brush, undo/redo;
  #372). Reply, edit and attachment share one floating elevated card
  above the composer (`ui/ComposerCardRules.kt`, variant A, #373);
  reduced motion shows it at once. Bubbles = .bubble CSS (radius 14,
  6dp sender-side tail, 7/10/6 padding, bgBubbleIn/Out, width
  min(480dp, 90%), 2dp shadow, 4dp list gap): group incoming (`fromId != 1`)
  = 42dp `MessageAvatar` (`AvatarTile` kind `"single"`: contact color,
  photo inset on the fingerprint, initials `#f4f4f4` at 0.38×size;
  `senderFace` prefers the wire contact, then the member row, then the
  cache; a missing color is `#888888`) + 13.5sp/600 sender name INSIDE the bubble
  (web .msg-sender is a bubble child, stickers keep it); meta row =
  11.5sp `msgMetaSize` in textMetaIn/Out, tick tints 28→ticksRead /
  24→danger; stickers = transparent bubble, no shadow/padding, 175dp cap;
  media bleeds 5dp past the padding and leaves 5dp under the picture
  (`mediaBleed` — measure +10dp headroom, report child − 2×bleed, place
  −bleed, height +5dp; web margin-bottom. The 2px top is the sender's
  own padding, and a quote already separates the picture), 320/450
  caps + radiusMedia clip + dims-reserved placeholder; video/audio/file
  cards carry size + duration chips from the wire (`MessageObject`
  fileBytes/duration/dimensionsWidth/Height); reactions live INSIDE the
  bubble as bgReply chips (accent border on the own reaction); isInfo
  messages render as .service-msg mono pills, day chips as .day-chip.
  Select text (#344) = web `.text-selecting`: no dialog, the bubble
  itself mounts a `SelectionContainer` with an in-bubble Reply/Copy/Close
  bar (rules: `MessageSheetRules.kt`); links/code/Read-more stay live.
  Quote block = .msg-quote (2.5dp accent bar, single-line ellipsis, tap
  fetch-then-jumps beyond the loaded window — `jumpPlan` caps at 50×40
  messages, toasts when gone or too far, #327); quote text inks are
  theme-keyed per web main.css 907-912/3393 (light = #4d5a68 both sides,
  brutal out = #3d3410 — LocalVeltaThemeMode exposes the resolved mode).
  Markdown = Markdown.kt + BareLinks.kt + Mentions.kt (invites →
  .invite-card → Join flow; a deltachat.id short link is fetched once
  and the first invite URL in the page becomes the card; code spans
  click-to-copy; a Dash offer (`VXFER1:` ticket, including older wording)
  is replaced by a short `📎 name · size` line so the Delta Chat explainer
  and ticket never show, #536). `> ` quote LINES render the web blockquote: ▎bar in
  the accent (out rows `quoteNameOut`) + dim ink / `outLink` on out
  rows, no italic — Compose spans cannot draw a border, so the glyph is
  the bar (`markdownAnnotated(quoteBar, quoteInk)`; #429). Mentions:
  the composer picker cycles with ↑/↓, inserts on Enter/Tab, hides on
  Esc, shows avatars + a muted "Loading members…" row, and respects
  BARE_AT_MAX; chips render the canonical name, drop the (CODE) parens
  (Compose has no visually-hidden span), and a self-mention is a solid
  accent-fill chip with on-accent ink, bold, no underline (#427). The history LazyColumn is `bgChat`: the shell Surface
  is `bgSidebar`, and a light incoming bubble is that same `#f4f4f4`.
- **Link previews** (`ui/LinkPreviewRules.kt`, `ui/LinkPreviewCard.kt`): Settings radios Off / Send a picture / Load on this device (`velta-link-preview`; off removes the key; legacy `"1"` and `"on"` read as fetch). Per-chat overrides live in `velta-link-preview-chats` under `accountId:chatId`. The chat menu cycles the override and, with none, shows the drawer mode — not a separate "Follow drawer" label. Fetch loads the page on this device (the site sees this IP; the settings hint says so). The composer shows a draft card. Invites are not previews. The rules test does not fetch a live site.
- **Send later** (`ui/ScheduledRules.kt`, `ui/ScheduledUi.kt`): text only, this device, pref `velta-scheduled`. On Android the queue is sealed (`StoreSeal`: AES-256-GCM; v2 uses an HKDF-SHA256 subkey of the database key with the store id in the AAD, and v1 documents sealed under the older HMAC subkey still open and are re-sealed as v2, #621) and only the next wake time is plain in `velta-scheduled-next`, so `SchedAlarm` can arm while the app is locked; a plaintext queue is sealed once on the first start with a key (`SchedVault.load`), and while locked it is neither read nor written (#809). Desktop has no database key and keeps plain JSON. The switch `velta-send-later` is on unless `"0"`. Desktop sends only while the window is open, and the sheet says so. Android arms one alarm for the next due item (`core/SchedAlarm.kt`, `SCHEDULE_EXACT_ALARM` when the user has allowed Alarms & reminders, otherwise inexact). The receiver hands the send to a one-shot `SchedSendJob` (expedited on Android 12+), because a receiver must finish within ~10 s even with `goAsync`. It runs even when background connection is off and does not leave the sync service up in that case. App lock does not start the core; a due item waits, and a wake that could not try (locked, core not up, job refused) backs off 1, 5, 15, 60 min through a streak in the plain pref `velta-scheduled-retries` (#824). Boot, package replace, clock, timezone, and the exact-alarm permission broadcast re-arm from the pref. No attachments, voice or Loop; a selected reply fragment sends as `> ` lines.
- **Velta Dash** (`ui/DashRules.kt`): a file strictly over 6 MB in a 1:1 chat with a contact who has proved Velta (`ui.velta.xfer.peer.<id>`) is offered as a `VXFER1:` card instead of the attachment. Pref `velta-iroh-xfer` is on unless `"0"`. The engine is Android-only and only when `RpcShim.dashLinked()` — a shim built before Dash fails closed. A received card can Download, show percent, Open, Retry, or Ask for the email copy. Auto-fetch stays off for groups, contact requests, text-only "all", and a configured proxy. Open in another app unseals a VLTA blob first (`unsealedBytes`); Save and Downloads still copy the sealed file. A failed offer still mails the file when it fits in 22 MB. Ask-for-copy and fallback mail use `send_msg` (`sendMessage`), never `setDraft`+`sendDraft`, so a saved draft in that chat is never replaced. Desktop has no Dash engine. No Lufi, no Cryptex, no composer route line. The history line still collapses the ticket to `📎 name · size` (#536).
- **Chat screen gestures** (`touchGesturesEnabled` expect/actual in
  ui/PlatformBack.kt — Android on, desktop off, the web _mobileGestures
  coarse-pointer gate; rules in `ui/SwipeRules.kt`, #371): ① category
  swipe (above); ② bubble reply swipe — drag a bubble right, engages at
  12dp, commits at 48dp, rubber-bands past that, axis-locked so a scroll
  does not start a reply; a reply arrow fades/grows and pops at the
  line; haptic tick at the commit line (re-armed below); release commits
  `startReply`. ③ history back swipe — drag the history left, commit at
  −min(72dp, 28% width) → backToChatList; the chat list peeks underneath
  with parallax; spring snap-back; Android 14+ predictive back. System
  gesture-nav edge zones are left to the system; a system cancel must
  not commit; reply and back must not both engage on one touch. Read
  positions OUTSIDE the translated layer (reading inside it halved the
  follow speed). Reduced motion (animator scale 0) skips the spring.
  **Swipe-back blink (#374):** ChatList and Chat share one `ChatStack`
  branch — the peeking list IS the list that remains after commit, so
  the last swipe frame and the first list frame match. `slideOut` lands
  on the target and navigates in the same frame; the reduced-motion path
  must not reset the pane offset before navigating.
- **Chat header** = web velta-chat-head: 42dp AvatarTile (identity
  matrix / photo / Prism tile by chat kind), 16px/600 name, status line
  (`chatHeadStatus`: "your personal space" / "local device messages" /
  "{n} members" / "{n} subscribers" / "bot" / "last seen {when}" via
  relativeLastSeen — no typing indicator (#332) and no online flag: the
  KMP contact model has no online field). Data rides `AppModel.chatHead`
  (ChatHead): set synchronously from the ChatListItem on open (color,
  avatar, identity fingerprint, bot flag), then memberCount (fullChat
  contactIds) and lastSeen (contact fetch) land async. The whole info
  zone opens the Profile screen; the right-edge button is the web's
  chat-menu dots (`VeltaIcons.dotsVerticalLg` since #1032 — `dotsVertical`
  removed from `VeltaIcons.kt`) for ALL chats — groups had no header
  entry point before. 1:1 voice and video calls are chat-menu actions
  (`startCall`); the header stays the menu dots.
  Search in chat is the header search button (and a tapped #hashtag):
  core fulltext, newest 30 hits, a hit jumps to the message
  (`ui/SearchRules.kt`, `ui/ChatSearch.kt`).
- **Pin tray** (#358 B, stable `_refreshPinnedBar` + `.pin-tray`): rides
  the header glass plate under the head row, so `headPx` (list top
  padding) includes it. `get_pinned_messages` core order, LAST = newest
  (collapsed summary); expanded list newest first, 40% window cap,
  ✕ only when `canUnpinInTray` (writable + adminCaps.canPin). Refresh on
  open, pin/unpin, `PinnedMessagesChanged`, plus the 400 ms
  MsgsChanged/MsgDeleted backstop. Rules: `ui/PinTrayRules.kt`.
- **Read position** (#358 B, stable open / `_checkSeen` / go-down):
  an unread chat asks `get_first_unread_message_of_chat` and opens with
  the "Unread messages" line at the top (window widened back to it plus
  10 rows, capped at JUMP_MAX_MESSAGES); a read chat opens at the
  bottom (`AppModel.openScroll`, consumed by the screen; no seen reports
  while it is pending). A send sets that same bottom target after its reload.
  Since #799 the window comes from `get_chat_history_page` (ids and
  messages in one call; falls back to the id list on an older core). A
  paged window remembers its oldest loaded row: core answers an id it no
  longer has with the newest page, so a deleted anchor moves to the oldest
  row left and a loaded id is never prepended twice. A reload chains the
  middle windows so no hole is left, a jump to a quote, search hit, pin or
  `#V` link older than the window loads down to the target, and an unread
  chat pages back to the first unread row instead of loading 2000 messages.
  Seen is stable's watermark (`rowCountsAsSeen` +
  `seenThrough`). Go-down shows when >220dp from the newest row; badge =
  unread incoming not yet read here; a tap = `catchUp` (marknoticed_chat,
  no receipts for skipped rows) + jump. The manual read-up-to-here
  marker is not ported: stable removed its menu item (7fb50b17, #38).
  Rules: `ui/ReadPositionRules.kt`.
- **Disappearing messages** (#358 C, stable showChatInfo row +
  openEphemeralDialog): Profile row for groups and 1:1 only; tappable
  when `canSetEphemeral` (admin groups: admin only, else disabled with
  "Only the group admin can do this" as its state). The dialog re-reads
  `get_chat_ephemeral_timer`, radios over EPHEMERAL_OPTIONS + the note,
  OK = `set_chat_ephemeral_timer` (the core posts the notice); errors stay
  in the dialog. Rules: `ui/EphemeralRules.kt`.
- **Own-profile editor** (#358 C, stable showEditProfile +
  editProfileFlow): "Edit profile" is on the menu drawer and on Settings, and
  sits on the self contact's Profile. 84dp preview, Change picture (the
  shared `attachmentPicker(PHOTO)`; `avatarPickArmed` routes the next
  `onAttachmentPicked` into the editor, not the composer) / Remove photo,
  name (max 64), description. Save = `set_config` displayname →
  selfavatar → selfstatus (only when changed), blanks as null; errors stay
  in the dialog. Settings and Profile host a ToastHost now.
  Storage sums attachment bytes from `get_message_ids` in pages of 500.
  Chats in common (1:1 only) loads on open, ids only.
  Rules: `ui/ProfileEditRules.kt`, `ui/ProfileInfoRules.kt`.
- **Auto-download limit + Text-only mode** (#358 D, stable drawer radios,
  savedDownloadLimit, text-only-mode.js, `_hiddenCard`): Settings radios.
  The limit is a device pref (`velta-download-limit`, 640 KB migrates to
  1 MB) mirrored to each account's `download_limit` at resume, welcome,
  login, switch and on change (tests answer `set_config` by default).
  Media not downloaded yet show stable's download card (tap =
  `download_full_message`). Text-only (`velta-text-only`; default
  "unknown" = contact requests only) swaps covered attachments for the
  shield card (Show / Download and show); reveals are per session and
  cleared on mode or account change; a covered message's sheet drops
  Download and Save sticker. vCards are not covered (KMP draws no card).
  Rules: `ui/MediaGateRules.kt`.
- **Background delivery** (#358, stable velta-app/src-tauri/gen/android):
  `core/BackgroundFetchJob` is stable's 15-minute persisted JobScheduler
  job (id 0x564C, any network, scheduled from MainActivity.onCreate). It
  runs `AppModel.catchUpFetch` through AppHolder (a headless model when
  the process was killed): start_io + one 30 s `background_fetch`, the
  same path a UnifiedPush wake-up takes. App lock on + no core = skip (no
  key without the user). `VeltaApplication` (stable VeltaApp) loads the
  shim and builds the shared model in every process (language applied
  for headless notifications); the core still starts on demand.
  `core/BootReceiver` (BOOT_COMPLETED, MY_PACKAGE_REPLACED) re-arms the
  job and starts VeltaForegroundService unless app lock is on; the
  service itself stops when app lock is on and no core runs.
  "Use background connection" (stable `velta-notify-bg`, Settings ›
  Notifications, Android only): off = no sync service on background, no
  boot start, and periodic job wake-ups skip (`CatchUp.SkipOff`);
  UnifiedPush push wake-ups still run (`push = true`, stable pushWakeEnabled /
  `background_fetch_once(true)`). A wake-up still skips while the activity
  is started (`uiVisible`, stable "never compete with the UI") and on
  `SkipLocked` when locked with no live core. `VeltaPushService.onMessage`
  hands the fetch to a one-shot `core/PushFetchJob` (id 0x564E, expedited on
  Android 12+ with immediate-deadline fallback, any network) instead of
  launching on the model scope from the service: the UnifiedPush connector
  releases its wake lock on `onMessage` return and unbinds after 5 s, while
  JobScheduler holds the wake lock and keeps the process unfrozen for the
  whole job without a background FGS start. Completion grace and push-health stamp run once after the last pass via `beforeComplete` (#1229): when `anyDone && gate.isCurrent(self)` it commits `KEY_LAST_PUSH` synchronously (`.commit()`) before grace/wake release and delays `FETCH_NOTIFY_GRACE_MS` once (never per pass); `VeltaPushService` does not stamp last push on receipt and failed fetches never stamp it. the ongoing notification
  opens the app (MAIN/LAUNCHER PendingIntent).
  Settings › Push notifications (stable push-settings.js +
  UnifiedPushBridge): `push/AndroidPushBridge` reports distributors,
  saved, explicit Off, last push, registration ok/failed/none (prefs
  "velta_push"; endpoint prefs written by VeltaPushService, `KEY_LAST_PUSH` stamped by `PushFetchJob` after a completed fetch (#1229)); radios + Off or the ntfy
  link; Off wins over auto-registration. The relay line uses the relays'
  supports_push metadata. `pushHealthWarning`: Velta background-restricted
  (API 28+) wins, else a saved distributor that is not battery-exempt
  (OEM killers stop its WebSocket) — both with an App-info button.
  Rules: `ui/PushSettingsRules.kt`.
  Polish: VeltaApplication's default-network callback → `maybe_network`
  (at most every 3 s, only when connected; lost needs nothing). The
  battery dialog "Keep messages arriving" is asked once
  (`velta-battery-opt-dismissed`, stable battery-prompt.js; configured
  account, background connection on, not exempt) with the per-maker
  dontkillmyapp link plus "Open phone's background settings"
  (`oemBackgroundSettings` explicit components, community-sourced, first
  that starts wins, else App info; also under the battery row); the notification permission is asked once too.
  Message notifications are MessagingStyle conversations
  (`IncomingNotifier.notifyMessage` / `IncomingNotice`): group title,
  sender person + avatar, chat avatar, follow-ups append (max 7) until
  read, tapped or swiped; a muted chat stays quiet unless the text
  @mentions us (`mentionsMe` + `mutedChatAllows`, the
  `velta-notify-muted-mentions` switch). Notifications group per account
  (`velta-msg.<accountId>`, #433) under a silent summary
  (`messageGroupSummaryId`, never the sync card's id 1, #905). The sync
  card is its own group (`velta-sync`). The FGS notification is Delta
  Chat parity: `setWhen(0)`/`setShowWhen(false)`, PRIORITY_MIN, title
  via `loadLabel` (i18n; R.string is unreachable from Kotlin, #432).
  One fetch is bounded to 15 s (stable).
  Rules: `ui/BackgroundRules.kt`.
  Settings › Notifications matches the web keys (`ui/NotifyPrivacy.kt`). `velta-notify` and `velta-notify-system` default on (absent; `"0"` off); both must be on or no message card is posted. `velta-notify-mentions` is replies-only and default off (`"1"` on): allow `@`, or the display name as a case-insensitive substring ("sam" matches "samantha"); a blank name matches nothing. That gate is not the muted-chat gate (`mentionsMe` + `velta-notify-muted-mentions`). `velta-notify-text` off replaces the body with "New message" and keeps the chat and sender names. `velta-notify-calls` off skips the incoming-call OS card and cancels one already posted; the in-app ring still plays. Vibration (`velta-notify-vibration`) and Sounds (`velta-notify-sounds`, labelled "In-chat sounds" on the web) show only on Android. In KMP Sounds off mutes message sounds in chats AND in notifications (the no-sound channels below); Vibration is its own switch (#806). Each sound/vibration mix has its own channel (`messageChannelFor`): `messages` (both on, the id older builds made), `messages-no-vibration`, `messages-no-sound`, `messages-silent`. Ids are never deleted and recreated, because Android freezes a channel's sound and vibration at create and can restore a deleted id's old settings. The pre-release `messages-quiet` is deleted once. Turning `velta-notify-text` off also rebuilds the cards already on the Android shade with "New message" bodies, keeping sender, time and avatar and without alerting again (`redactPosted`); a card that cannot be rebuilt is removed (#823).
- **#334 step 11 (app layer).** Profile of a group: rename
  (`set_chat_name`; groups and channels only), members (36dp kind-single
  `AvatarTile`), add, remove. Owned channels (`OutBroadcast`) show a
  Subscribers list with a count once loaded (hidden while loading); incoming
  channels (`InBroadcast`) show no roster. `loadChatMembers` coalesces callers
  into one serialized dirty-set drain job (`dirtyMemberChats`), so event bursts
  and add/remove callbacks never run overlapping member loads.
  `canRemoveMember` refuses contact 1 and, inside an admin group,
  anyone who is not the admin (`groupAdminId == 1`). `groupAdminId`
  arrives as JSON null on a normal group — `JsonPrimitive.content`
  throws; the profile reader skips `JsonNull`. Accounts: "Add as a
  second device" runs `provide_backup` and `get_backup_qr` together
  (cancel = `stop_ongoing_process`); Export backup writes a tar into
  the platform cache dir and hands the newest file to `saveFile`.
  Delete profile asks you to type the address, refuses the last profile, then `remove_account`, select, and mail IO for the mode; the export row is only a tip (`ui/DeleteProfileRules.kt`).
  Add account opens the welcome splash over the profile you are in: Cancel returns to it, and a configured profile is not reused (`add_account`, then select the previous one back if setup fails).
  Sync only the active profile is the pref `velta-sync-only-active` (absent is off). On means `start_io` for the selected account and `stop_io` for the others, including on switch and after delete; off is `start_io_for_all_accounts`. Export, delete, second-device, and welcome share one busy guard.
  Welcome already receives and restores. SOCKS5 is a pasted
  `velta://proxy` link (`ui/ProxyRules.kt` = `app/js/proxy.js` plus
  `proxy_store.rs` `url_of`): `set_config` `proxy_url` /
  `proxy_enabled` on every account, then `maybe_network`. No
  saved-proxy keeper. Labels are not NFC-normalized. Android http(s)
  links: `InAppBrowser` launches a Custom Tab from the Activity
  (`androidx.browser` 1.8.0). `pickCustomTabProvider` prefers the
  default browser when it hosts tabs — the manifest `<queries>` for
  `CustomTabsService` and https VIEW is required on API 30+ or every
  provider is invisible and the link leaves the app. No provider, or
  a failed launch, opens a second WebView (JS on, no bridge, no file
  access; mailto/tel/market leave, other schemes drop). Desktop keeps
  the system browser via `LocalUriHandler`. Android webxdc runs in a
  WebView: the archive comes from `get_webxdc_blob` on
  `https://a<account>m<msgId>.xdc.local/` (one origin per app
  instance, so storage is not shared) and `window.webxdc` is injected
  (`WebxdcScreen.android.kt`). Only that host is served; other requests
  get 403, navigation stays on it, and a user tap on an http(s) link goes to
  the system chooser (`WebxdcRules.kt`, `WebxdcRulesTest`). Both platforms
  wrap the screen in `WebxdcScaffold` (app icon + name from `get_webxdc_info`
  and `get_webxdc_blob(info.icon)` cached in `model.webxdcMeta`, plus Back and
  Close buttons); the bubble also draws the app icon and name. `App.kt` keeps
  `Webxdc` on the `ChatStack` branch in an opaque overlay so closing the app
  restores the exact chat scroll position. Desktop says apps run in the web app.
  This is not the Tauri `webxdc_begin` / `webxdc_end` sandbox.
  Full HTML (`hasHtml` → `get_message_html`, and `.html` files) is a
  different WebView: JavaScript off, no bridge, network and file access
  off, origin `https://html-view.invalid/`. CSP blocks remote images.
  `.html` attachment paths read via `BlobUnseal.readText` (VLTA-unsealed
  through the session key), never raw `File(path).readText()`.
  A tapped http(s) link leaves through `openHttp`. Desktop shows a
  notice and does not open the file.
- One GraphicsLayer records the scrolling content. Header and composer are
  overlay siblings that sample it. `rememberGraphicsLayer` lives in
  `androidx.compose.ui.graphics` (CMP 1.9), not the `layer` package.
  Backdrop boxes use `matchParentSize`. A `fillMaxSize` child expands the
  plate over the list.
- API 33 shader: rounded-slab Snell bevel, IOR 1.5, bevel 46% of the short
  side, peak shift 18% of the short side, clipped to the plate. The header
  plate includes the status-bar inset, so the lens runs under the status
  icons. Composer radius is 22dp. The header lens stays on. The composer
  lens also needs `velta-glass-composer` = `"1"` (off stores `"0"`,
  absent is off) and `glassComposerAvailable()` (Android API 31+,
  desktop false — the switch is hidden there). It is off while a reply,
  edit, attachment, or message-action bar is showing.
- **Chat appearance** (#328):
  Settings → Chat appearance. `velta-msg-font-size` is 10–22 px, step
  0.5, absent = 15.5 (storing the default removes the key).
  `velta-bubble-radius` is 0–14; null when it matches the theme radius
  (brutal 6, otherwise 14). With an override, tail and quote are
  min(6, r) and media is max(0, r−4); with none, brutal media stays 10.
  `velta-hyphens` is off only when `"0"`.
  Stickers is always an Attach row; the composer button and its
  `velta-stickers-in-attach` pref are gone (web parity). Mail chats still
  pass `p2pGroup = false`.
  The Loop composer sends text and a file (no stickers, no voice). Typing
  hints follow `velta-p2p-typing` (absent is on). A 1:1 chat can remove
  the device; a group can be renamed by its creator, left, disbanded, or
  deleted once it is over. Per-message language is
  Cyrillic vs Latin (`detectTextLang`); a tie or no letters follows the
  UI language, and French hyphenates as English. Font size and hyphens
  apply to the bubble body only. Rules: `ui/ChatAppearance.kt`.
- `MainActivity` `windowSoftInputMode` is `adjustNothing`. The chat screen
  pads the host once with `ime` union `navigationBars`. Dialogs pad
  themselves so their buttons stay above the keyboard. Do not add a second
  IME padding on the chat host, and do not switch to `adjustResize` without a phone check:
  this edge-to-edge window does not shrink when the keyboard opens.
  A scaffold that already counted `navigationBars` adds only
  `ime.exclude(navigationBars)` on the scroll viewport. A `bottomBar`
  with height pads `navigationBars` itself — an empty `ToastHost`
  measured 0×0, so a visible toast sat under the gesture bar. Full-bleed
  screens that are not a scaffold use `safeDrawing`. Do not put IME
  padding on the chat-list `GlassHost`; that shrinks the two-pane sidebar.

- **Launcher icon**: default is the official Velta V on `#0A1A2E` with a
  near-white ice short stroke (`#F2F8FC`→`#DCEBF6`, faceted). Settings →
  Appearance → App icon also offers the #382 K-badge icon (`#7EC8EE`→
  `#5AA2E6`, Golos Text ExtraBold path; credit in THIRD_PARTY.md) and
  Classic KMP (the earlier Kotlin-coloured icon). `art/velta-kmp-icon.svg`
  is the default 1024 tile; `art/velta-kmp-icon-badge.svg` is the badge
  variant. `art/make_android_icon.py` maps a tile into the inner 72/108
  of the adaptive canvas (a badge stays inside the 66/108 safe circle).
  `ic_launcher` uses the designed V placement; `ic_launcher_round` shifts
  the V down 24 px. Android switches icons with activity-aliases
  (exactly one enabled, `DONT_KILL_APP`); notifications still target
  `MainActivity`.

---

## Root AGENTS §1 KMP overview bullet (verbatim snapshot, 2026-12-28; #323–#328 listed open there is STALE — all closed)

- **`velta-kmp/`** — a work-in-progress native Android client (Compose
  Multiplatform, core in-process via the rpc-shim cdylib, #192). The
  Tauri app remains Velta's shipping Android app. N1–N3 are in AND the #321 visual
  shell is complete (2026-11-13, audited): Prism + fingerprint identity
  matrix, conversation notifications, RPC timeout/recovery, AGSL glass
  on the composer and header, theme tokens + 96 web-parity icons at that audit
  (90 canonical glyphs in `P`/`VeltaIcons.kt` on master since #1027–#1035) +
  stable composer/header + bubbles/quote/markdown/list rows + appearance
  settings (themes, custom accent, en/ru/fr) + attach menu + the
  chat-list bottom bar. #329 is closed. #334 step 11 is in: search in
  chat, image/file open, in-app video and voice, group rename/add/remove,
  second-device QR and export backup, SOCKS5 via `velta://proxy`,
  Android message links in a Custom Tab (in-app page when the device
  has no provider), and Android webxdc in a WebView. Desktop does not
  run webxdc apps. The 0.9.0 / #358 wave
  is in (pin tray, read position, profile editor, disappearing timer,
  media-gate settings, background catch-up/boot/toggle/UnifiedPush
  settings, swipe motion, attach editor, floating reply card); #357 JNI,
  the #378 rotation FGS fix, and the launcher icon (#382 badge, later the ice default plus an App icon picker) are in too.
  Later #358 slices: relay and SOCKS5 message cards, chat appearance,
  sticker sends that keep a reply quote, and an Android app-lock PIN.
  Also in: a 12-line Read more, Show Full Message… (`hasHtml`, Android
  only), 5dp under a picture caption, Velta Loop from the menu (desktop
  stays off), delete profile, sync only the active profile, storage and
  chats in common. A joined invite opens that chat.
  A relay card can set the sending relay and enable or disable that transport.
  Notification settings match the web keys: message cards, the OS toast, replies-only, message content, and call alerts. Vibration and Sounds are Android-only; in KMP Sounds off mutes message sounds in chats and in notifications.
  Link previews follow the web choice: Off, Send a picture, or Load on this device, with a per-chat override and a composer draft card.
  Send later queues text on this device. Android arms one alarm so a due item can send while the app is closed. Desktop sends only while the window is open.
  Velta Dash offers a file over 6 MB to a proven 1:1 contact and can fetch a received card. Open unseals the blob. Android only, and only when the bundled shim includes Dash.
    Two-pane chat layout from 721dp on tablets and desktop windows, like the web (#805, web #801).
Desktop has no PIN.
  `versionName` is 1.1.3 (untagged on master). Ledger: `velta-kmp/docs/PHASES.md`. GPLv3 code
  from deltachat-android or ArcaneChat Android may be reused: keep
  copyright headers, add an upstream path and a commit comment, and list
  each source in `velta-kmp/THIRD_PARTY.md`. Next is N4 (release signing;
  KMP builds as `org.velta.kmp`, `org.velta` is the shipping Tauri app);
  still open: #323–#328 fidelity follow-ups, desktop webxdc, relay-side
  UnifiedPush delivery, ktlint/detekt.
  `build-kmp.yml` builds and tests on every master push touching
  `velta-kmp/**` or `core/**`: the `shim` job builds the core `.so` for
  arm64-v8a (single ABI since #785 — the x86_64 split existed for emulator
  installs alone) unless the #369 native-lib cache hits, the `build` job bundles it into jniLibs, fails if
  the split APK lacks it, and uploads the phone APK as `velta-kmp-arm64-apk`
  (no universal APK, no x86_64 artifact)
  (#334). Since #507 it also assembles the minified release APK
  (debug-key fallback signing) as `velta-kmp-arm64-release-apk` — the
  only artifact FPS numbers count on. The same run uploads folder zips
  `velta-kmp-windows-x64`, `velta-kmp-linux-x64`, and `velta-kmp-macos-arm64`,
  each with `velta-rpc-server` (not notarized; Linux uses the runner glibc).
  KMP desktop is experimental, so the desktop jobs run only on a manual
  `workflow_dispatch` (Actions → Build KMP → Run workflow), not on PRs or
  master pushes.
  A `:baselineprofile` module
  holds the manual Baseline Profile generator + scroll macrobenchmarks
  (#507 also brought the image LRU cache, per-message-id event updates
  with `@Immutable` models, and reload/identity caching; details in
  `velta-kmp/AGENTS.md` and `velta-kmp/docs/PHASES.md`). Three
  generators keep the client in the web's family — `ui/VeltaTokens.kt`
  (from `app/css/main.css`), `ui/VeltaIcons.kt` (from `app/js/icons.js`),
  and `ui/LangRu.kt`/`LangFr.kt` (from `app/locales/*.json`) — all
  generated, never hand-edit; regenerate or the `tests/kmp-*.test.mjs`
  staleness gates fail.
## Unreleased KMP 1.1.3 UI additions (synced 2027-01-01)

Landed on master since #1155 (draft release notes `../.github/release-notes/kmp-1.1.3.md`; full unreleased table in `../docs/agents/release-history.md`):

- **Unlocked session survives rotation / background connect (#1158):** `AppModel.connect` reuses an already-unlocked session when it is connected or still connecting, so activity recreation on rotation and background-sync reconnect no longer pop the lock screen. Fresh start, already-locked state and the configured auto-lock timeout still lock. Covered by `LockedAppTest`.
- **OEM push distributor health and background settings (#1167):** Push settings show `pushHealthWarning` — Velta background-restricted takes priority (button opens Velta App info), otherwise a non-battery-exempt saved distributor warns by label (button opens distributor App info). **Open phone's background settings** buttons under the battery row and battery prompt run `oemBackgroundSettings(maker)` explicit components (vivo/iQOO, Xiaomi/Redmi/POCO, OPPO/realme/OnePlus, Huawei/Honor) and fall back to App info on any ROM miss (component names are community-sourced and unverified per ROM build). ru/fr strings come from `velta-kmp/i18n/*.json` through `gen-kmp-strings.mjs` — never hand-edit `LangFr.kt`/`LangRu.kt`. Covered by `BackgroundRulesTest` / `PushSettingsRulesTest`.
- **Pool per-device and desktop online behavior in UI (#1190, #1187):** `SmartRelayPoolRow` uses the shared pool hint key explicitly stating pool choices stay on this device and do not sync (`fr`/`ru` packs regenerated). Desktop JVM `poolNetworkAvailableHint()` supplies an OS link-up hint into `syncRelayPool` only when the boolean changes (`lastNetTransitionAt` not bumped every poll); Android default stays `null` (connectivity callbacks own `networkAvailable`). `RelayPoolVectorsTest` replays the shared JS/Kotlin pool vectors (set `VELTA_POOL_VECTORS_FILE` when running from an isolated `velta-kmp`-only WSL copy).
