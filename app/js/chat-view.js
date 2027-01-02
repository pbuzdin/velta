// chat-view.js — virtualized message history (virtual-scroller) + composer
import { canEditMsg, editPrefillText } from "./msg-edit.js";
import { otherRelayChoices, stuckOutgoing } from "./relay-retry.js";
import { prepareBuiltinXdc } from "./builtin-xdc.js";
import { formatTime, formatDay, formatDateTime, formatServerUrl, messageInfoState, messageInfoReactions, formatBytes, timeTag, stampTime, formatDuration, serviceChipsHtml, isAvifAttachment } from "./format.js";
import { withTimeout } from "./load-retry.js";
import { CROP_CORNERS, CROP_MIN_SIZE, cropBoxBetween, cropCornerPoint, moveCropBox, resizeCropBox } from "./crop-geometry.js";
import { escapeHtml, escapeAttr, ticksSvg, setVideoLightboxOpener, noteGestureSwipe, hapticTick } from "./components.js";
import { bindMenuToggle, showActionBar, showContextMenu, showMessageSheet, showModal, showStickerPicker, closeAllPopups, confirmDeleteMessagesModal, confirmModal, toast, openImageLightbox, openVideoLightbox, CLOSE_SVG, uiZoom } from "./ui.js";
import { DIAGNOSTICS_CHAT_ID, diagnosticRow, wireDiagCopy } from "./diagnostics.js";
import { attachRecentCommands, recordCommand, recentCommands } from "./recent-commands.js";
import { anchorPositioningSupported } from "./anchor-pos.js";
import { recentApps, recordApp, appendAttachLists, openAppBrowser } from "./app-browser.js";
import { audioPlayerHtml, mountAudioPlayer, decodeAudioDuration } from "./audio-player.js";
import { openWebxdc, appIconUrl, loadInfoWithRetry, builtinAppCard, isWebxdcInfoMsg, infoFor, GROUP_CALL_FILE_RE, isGroupCallApp, joinGroupCallFor, announceGroupCall, suspendWebxdc, restoreDock } from "./webxdc-manager.js";
import { mountWebxdcWidget } from "./webxdc-widget.js";
import { cardHtml, wireCard } from "./group-call-card.js";
import { currentGroupCall, onGroupCallChange, leaveGroupCall } from "./group-call-host.js";
import { askGroupCallName } from "./group-call-ui.js";

// Two rows of six on the phone sheet; the same row tops the desktop menu.
// The last cell is the emoji tray, not a reaction.
const SHEET_REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👀", "🙏", "😢", "💯"];
const SHEET_PAIRS = ["send", "keep", "file", "own", "text", "meta"];

// Inverse of format.js escapeHtml (its only consumer: pulling hrefs back out
// of rendered markdown). &amp; goes last so "&amp;lt;" round-trips.
const unescapeHtml = (s) => String(s)
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, "&");

// iOS Chrome/Edge/Firefox are WebKit, so they stay on the px-only image width.
const ua = globalThis.navigator?.userAgent || "";
if (!/CriOS|FxiOS|EdgiOS/.test(ua) && /Chrome\/|Chromium\/|Edg\//.test(ua)) {
  globalThis.document?.documentElement?.setAttribute("data-engine", "chromium");
}

function composerFieldSized() {
  return typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content");
}
// Composer state on #main-composer: `armed` = the send arrow has something
// to act on — trimmed text, an open media strip, or a voice take. No layout
// class: the footer is one flex row at every width, so the slot never moves.
function syncComposerState(input) {
  const bar = input?.closest?.(".composer");
  if (!bar || bar.id !== "main-composer") return;
  const hasText = input.value.trim().length > 0;
  const media = document.getElementById("media-preview");
  const voice = document.getElementById("voice-rec");
  bar.classList.toggle("armed",
    hasText || media?.hidden === false || voice?.hidden === false);
}
// #682: explicit state classes on #chat-view replacing the ancestor :has()
// chains in main.css (those re-styled the whole view on every history page).
// `thread-open` mirrors #thread-panel visibility; `glass-clear` means the
// composer sits directly on the history — visible, with no reply/media/link/
// voice strip and no thread sheet between the list and the field. Call at
// every point one of those elements' `hidden` flips (a missing element
// counts as hidden, exactly like the :has() it replaces).
export function syncChatViewState() {
  const view = document.getElementById("chat-view");
  if (!view) return;
  const hidden = id => document.getElementById(id)?.hidden !== false;
  view.classList.toggle("thread-open", !hidden("thread-panel"));
  view.classList.toggle("glass-clear",
    !hidden("main-composer") && hidden("reply-preview") && hidden("media-preview")
    && hidden("link-preview-draft") && hidden("voice-rec") && hidden("thread-panel"));
}
function sizeComposer(input) {
  if (!input) return;
  syncComposerState(input);
  if (composerFieldSized()) { input.style.height = ""; return; }
  // Cap at three text lines (the CSS max-height on #composer-input);
  // 26px = the field's vertical padding.
  const line = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(input).lineHeight) || 20 : 20;
  const cap = 3 * line + 26;
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, cap) + "px";
}

// Decoded-dimension memory for media the core had no dimensions for: those
// rows reserve a 4:3 (image) / fixed-band (video) guess, and the true shape
// only lands at decode = a scroll jump. rememberMediaDims records the real
// W×H once seen; the next render reserves the exact box up front.
// ponytail: flat localStorage map, oldest-trimmed at 800 — a core that
// returns dimensions for everything makes this dead weight, delete then.
// Writes are coalesced (one per second at most, flushed when the page hides)
// so a screen of decoding images does not re-serialize the map per image.
const DIMS_KEY = "velta-media-dims";
let _mediaDims = null;
let _dimsTimer = null;
function flushMediaDims() {
  if (!_dimsTimer) return;
  clearTimeout(_dimsTimer);
  _dimsTimer = null;
  try { localStorage.setItem(DIMS_KEY, JSON.stringify(Object.fromEntries(_mediaDims))); } catch { /* full */ }
}
globalThis.addEventListener?.("pagehide", flushMediaDims);
globalThis.document?.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushMediaDims(); });
function mediaDims(accountId, msgId) {
  if (!_mediaDims) {
    try { _mediaDims = new Map(Object.entries(JSON.parse(localStorage.getItem(DIMS_KEY) || "{}"))); }
    catch { _mediaDims = new Map(); }
  }
  return _mediaDims.get(`${accountId}:${msgId}`) || null;
}
function rememberMediaDims(accountId, msgId, w, h) {
  const old = mediaDims(accountId, msgId); // also ensures loaded
  if (old && old[0] === w && old[1] === h) return;
  _mediaDims.set(`${accountId}:${msgId}`, [w, h]);
  while (_mediaDims.size > 800) _mediaDims.delete(_mediaDims.keys().next().value);
  _dimsTimer ||= setTimeout(flushMediaDims, 1000);
}

// app.js installs the avatar-profile opener (avoids a circular import);
// invoked when a group message's sender avatar is tapped.
let avatarProfileOpener = null;
// #470: when a big email first showed as downloading (per account + msg).
export const EMAIL_STALL_MS = 60000;
export function inProgressSince(accountId, msgId, now = Date.now()) {
  const key = `velta-dl-since:${accountId ?? 0}:${msgId}`;
  try {
    const v = Number(localStorage.getItem(key));
    if (v > 0) return v;
    localStorage.setItem(key, String(now));
  } catch {}
  return now;
}

export function setAvatarProfileOpener(fn) { avatarProfileOpener = fn; }

// Video playback routes through the fullscreen lightbox (ui.js) - injected
// here so <velta-video> (components.js) never imports ui.js directly.
setVideoLightboxOpener((src, name, from) => openVideoLightbox(src, name, { from }));

import { diagnosticsSink, debugLog } from "./diagnostics.js";
import { LruCache } from "./lru.js";
const ROW_CACHE_MAX = 120; // rendered-row LRU cap (see _rowCache); fix 3: was 300 across chats

// Message-row gestures (fix 3): one listener per type on a container routes
// to the row's handler table (row._rowEvents, built in _renderMsgItem).
// touchmove stays non-passive: the reply swipe cancels the scroll, exactly
// as the old per-row listener did. Exported for tests.
export const ROW_EVENT_TYPES = ["selectstart", "contextmenu", "touchstart", "touchmove", "touchend", "touchcancel", "click"];
export function routeRowEvent(e) {
  let t = e.target;
  if (t && t.nodeType === 3) t = t.parentElement; // selectstart can target a Text node
  const row = t?.closest?.(".msg-row");
  const fn = row?._rowEvents?.[e.type];
  if (fn) fn(e);
}
export function wireRowDelegation(container) {
  if (!container?.addEventListener) return;
  for (const type of ROW_EVENT_TYPES) {
    container.addEventListener(type, routeRowEvent, type === "touchmove" ? { passive: false } : type === "touchstart" ? { passive: true } : undefined);
  }
}
// Memoized card RPC: one promise per key, shared while in flight (a fast
// scroll cannot double-fire), evicted on rejection so a failed parse still
// retries on the next render — the old fire-and-forget failure behavior.
function memoCardRpc(cache, key, fn) {
  let p = cache.get(key);
  if (!p) {
    p = Promise.resolve().then(fn);
    cache.set(key, p);
    p.catch(() => { if (cache.peek(key) === p) cache.delete(key); });
  }
  return p;
}
import { fileUrl, mediaFallbackUrl, redactMediaUrl } from "./media.js";
import { parkMedia, unparkMedia } from "./media-park.js";
import { renderMarkdown, extractBotCommands } from "./markdown.js";
import { messageRefToken } from "./msg-refs.js";
import { normalizeChatRef, createChatRefResolver, chatRefChipModel, applyChatRefChip } from "./chat-refs.js";
import { inviteCardsHtml } from "./invite-cards.js";
import { attachMentionPicker, fprCode } from "./mentions.js";
import { prepareHtmlView } from "./html-view.js";
import { executableKind } from "./exec-types.js";
import { fingerprintFor, cachedFingerprintIsDerived } from "./avatar.js";
import { detectTextLang, uiLang } from "./text-lang.js";
import { lcRetryTransfer, lcCancelTransfer, lcSendFolder, lcSendTree, lcSendContentUri, loopSendMs } from "./local-chat.js";
import { TypingSender } from "./typing.js";
import { linkPreview, linkPreviewCardHtml, linkPreviewMode, firstLink as firstLinkOf, senderPreviewUrl, receiveFetchesPreview, renderPreviewImage, LINK_PREVIEW_IP_WARNING } from "./link-preview.js";
import { coversMessage, senderPreviewBlocked, itemKey, isItemRevealed, revealItem } from "./text-only-mode.js";
import { stripTrackingUrl, stripTrackingText, trackingStripEnabled } from "./trackers.js";
import { getReadMarker, clearReadMarker } from "./read-markers.js";
import { shareDropsLinkIcon, shareImageSize, shareStageKind, shareViewtype } from "./share-in.js";
import { initXferUi, maybeSend as xferMaybeSend, noteCard as xferNoteCard, planSend as xferPlanSend, setXferLightboxOpener, paintXferIn } from "./iroh-xfer-ui.js";
import { THRESHOLD as XFER_THRESHOLD, fileKind, xferVisibleText } from "./iroh-xfer.js";
import { planVideoCompression, webCodecsSupported, compressVideo } from "./video-compress.js";
import { probeVideo, playLabel } from "./composer-video.js";
import { reactionToggle, myReaction, myReactionNote, splitReactionChip } from "./reactions.js";
import { senderColorVars } from "./name-color.js";

// Why the strip offers no video compression (planVideoCompression reasons →
// strip note). A silent no-offer reads as broken; photos explain, videos too.
const VIDEO_SKIP_NOTE = {
  "small": "Under 6 MB — sends as is",
  "unsupported": "Video compression unavailable here — sends as is",
  "too-long": "Too long to fit email even compressed — sends as is",
  "no-duration": "Duration unknown — sends as is",
};
// Fix 5: image compression and large-file/Lufi upload (with sjcl) load on
// first use; largeFileAvailable() is just "running in the Tauri shell".
// The strip's WebP/2k chips (#509) only need the keys' literals — the module
// itself must stay lazy (tests/lazy-modules gate) — so they live here too;
// tests/composer-photo-chips pins the literals equal to image-compress.js's.
const PHOTO_KEYS = { webp: "velta-compress-photos", resize2k: "velta-resize-photos" };
const photoSettingOn = (key) => { try { return localStorage.getItem(key) !== "0"; } catch { return true; } };
const largeFileAvailable = () => !!tauriInvoke();

// #470: the automatic iroh file transfer glue — one init per ChatView; the
// transport singleton keeps the pending offers for the resend fallback.
let xferUiReady = false;
// The composer's pre-send route check: Send waits on it, so it is bounded
// even if a call underneath stalls past its own limit.
const PLAN_TIMEOUT_MS = 20000;
function ensureXfer(view) {
  if (xferUiReady) return;
  xferUiReady = true;
  // Fetched Dash cards open media in the lightboxes, never a browser window;
  // desktop can also reveal the file in the file manager.
  setXferLightboxOpener({
    image: (src, name) => openImageLightbox(src, name),
    video: (src, name) => openVideoLightbox(src, name),
    folder: (path, name) => showAttachmentInFolder(path, name),
  });
  initXferUi({
    core: view.core,
    invoke: tauriInvoke(),
    metadata: () => view.core?.getServerMetadata?.(),
    sendText: (chatId, text) => view._sendArchivedAware(chatId, { text }),
    sendFile: (chatId, path, name) => view._sendArchivedAware(chatId, { viewtype: shareViewtype(name), file: path, filename: name }),
    openHttp,
    toast,
  });
}
// Cheap header gate so Saved Messages can offer Apply without pulling
// settings-transfer.js into the boot graph (strict parse is on Apply).
function looksLikeSettings(text) {
  return typeof text === "string" && text.length <= 4096 && /^\s*Velta settings v1\b/.test(text);
}
import { openInAppBrowser } from "./inapp-browser.js";
import { lufiUploadFor } from "./lufi-store.js";
import { parseCryptexLink, cryptexUploadFor } from "./cryptex.js";
import { isAndroid, rustLog, tauriInvoke } from "./tauri.js";
import { canShareLink, copyLink, shareLink } from "./qr-actions.js";
import { ICON, P, svg, labelled, VELTA_MARK_SVG } from "./icons.js";
import { t, setLang } from "./i18n.js";
import { langCardCode, langCardHtml, stripLangLink, markLangCardDone } from "./lang-cards.js";
import { adminCaps, isAdminGroup, adminChipHtml } from "./admin-group.js";

// Noted chips hide the count number (the RFC 9078 note is already inside
// r.emoji and counts one exact note string, usually 1). Plain emoji chips
// show a count only above 1, matching KMP and Delta Chat.
export function reactionChipsHtml(reactions) {
  return (reactions || []).map(r => {
    const inlineNote = splitReactionChip(r.emoji).note;
    const notes = Array.isArray(r.notes) ? r.notes.filter(n => n && n.note) : [];
    const hasNote = Boolean(inlineNote || notes.length);
    const firstNote = notes[0]?.note || "";
    const extra = notes.length > 1 ? ` +${notes.length - 1}` : "";
    const noteHtml = !inlineNote && firstNote ? `<span class="reaction-chip-note">${escapeHtml(firstNote)}${extra}</span>` : "";
    const titleAttr = notes.length ? ` title="${escapeAttr(notes.map(n => n.note).join(" · "))}"` : "";
    const count = Number(r.count) || 0;
    const showCount = !hasNote && count > 1;
    const plainLabel = [r.emoji, showCount ? String(count) : "", !inlineNote && firstNote ? `${firstNote}${extra}` : ""].filter(Boolean).join(" ");
    const body = [`<span class="reaction-chip-text">${escapeHtml(r.emoji)}</span>`, showCount ? String(count) : "", noteHtml].filter(Boolean).join(" ");
    return `<button type="button" class="reaction-chip${r.mine ? " mine" : ""}${hasNote ? " has-note" : ""}"${titleAttr} aria-pressed="${r.mine ? "true" : "false"}" aria-label="${escapeAttr(plainLabel)}${r.mine ? escapeAttr(t(", your reaction, tap to remove")) : ""}" data-react="${escapeAttr(r.emoji)}">${body}</button>`;
  }).join("");
}


// Error toast that ALSO lands in the Diagnostics chat (sink mirrors to
// velta.log): toasts vanish in 2-4 s, diagnostics persist for triage.
function errToast(text, ms = 3000) {
  diagnosticsSink.append("error", text);
  toast(text, ms, { danger: true });
}

function attachmentName(msg) {
  const raw = msg.fileName || String(msg.filePath || "").replace(/\\/g, "/").split("/").pop() || "file";
  return raw.replace(/[\\/:*?"<>|]/g, "_").replace(/^\.+/, "") || "file";
}

function asBytes(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (raw == null) throw new Error(t("This attachment is empty"));
  return new Uint8Array(raw);
}

// Tauri reads the account file. The wasm core reads its memfs. Anything else
// (a local-chat preview asset) is fetched from the URL the bubble uses.
async function attachmentBytes(core, path) {
  const invoke = tauriInvoke();
  if (invoke) return asBytes(await invoke("read_media_bytes", { src: path }));
  if (core?.transport?.readCoreFile) {
    const raw = await core.transport.readCoreFile(path);
    if (raw) return asBytes(raw);
  }
  const res = await fetch(fileUrl(path) || path);
  if (!res.ok) throw new Error(t("Couldn't read the file"));
  return new Uint8Array(await res.arrayBuffer());
}

function triggerBrowserDownload(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Save a message's file: Android through the system save dialog, elsewhere
// as a browser download. Resolves true when saved, false when cancelled.
// Shared by the bubble menu and the chat info Files section.
export async function saveAttachmentFile(core, msg) {
  if (!msg?.filePath) throw new Error(t("This attachment isn't available yet"));
  const name = attachmentName(msg);
  const invoke = tauriInvoke();
  if (isAndroid() && invoke) {
    const picked = await invoke("plugin:dialog|save", { options: { title: t("Save file"), defaultPath: name } });
    const uri = typeof picked === "string" ? picked : "";
    if (!uri) return false;
    await invoke("save_attachment", { src: msg.filePath, uri });
    return true;
  }
  const bytes = await attachmentBytes(core, msg.filePath);
  triggerBrowserDownload(bytes, name);
  return true;
}

// #279: how a tapped file opens. Media keeps the in-app lightbox on Android
// and HTML its sandboxed iframe (webxdc never comes here). Documents go to
// the system's default app through a decrypted copy (open_document), or in
// the PWA: pdf/text in a new tab, everything else as a download.
const PWA_TAB_RE = /\.(pdf|txt|text|log|md|csv)$/i;
export function documentOpenPlan(path, name, { tauri = false, android = false } = {}) {
  const ref = name || path || "";
  if (/\.x?html?$/i.test(path || "") || /\.x?html?$/i.test(ref)) return "html";
  if (tauri) return android && isMediaFilePath(path) ? "lightbox" : "native";
  return PWA_TAB_RE.test(ref) ? "tab" : "download";
}

// Desktop "Open" on a program, script or shortcut: ask first. Resolves
// "open", "folder" or null (cancelled/closed). Cancel is the first button.
const PROGRAM_KIND_LABELS = {
  program: "Program",
  script: "Script",
  shortcut: "Shortcut",
  package: "Installer or package",
};
function confirmOpenProgram(fileName, kind) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const body = document.createElement("div");
    const p = document.createElement("p");
    p.style.cssText = "font-size:15px;line-height:1.45;white-space:pre-line;overflow-wrap:anywhere";
    p.textContent = t("{name}\nType: {kind}\n\nOpening this file runs it on your computer. Only open it if you trust the sender.", {
      name: fileName,
      kind: t(PROGRAM_KIND_LABELS[kind] || "Program"),
    });
    body.append(p);
    const foot = document.createElement("div");
    const mk = (label, value, danger) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn-text";
      b.textContent = label;
      if (danger) b.style.color = "var(--danger)";
      b.addEventListener("click", () => { finish(value); close(); });
      return b;
    };
    foot.append(mk(t("Cancel"), null), mk(t("Show in folder"), "folder"), mk(t("Open anyway"), "open", true));
    const { close } = showModal({ title: t("Open this file?"), body, foot, compact: true, onClose: () => finish(null) });
  });
}

// Open a message's file with the platform's handler (see ChatView._openFile).
export async function openAttachmentFile(path, name = null, { openHtml = null, onError = (t) => errToast(t), core = null, mime = null } = {}) {
  if (!path) return;
  const invoke = tauriInvoke();
  const plan = documentOpenPlan(path, name, { tauri: !!invoke, android: isAndroid() });
  // HTML attachments are untrusted web content: open them in a sandboxed
  // iframe (no allow-same-origin -> opaque origin, no access to the app or
  // the network context of this page) instead of the system browser.
  if (plan === "html") {
    if (openHtml) return openHtml(path, name);
    onError(t("Open this HTML file from its message in the chat"));
    return;
  }
  if (plan === "lightbox") {
    openImageLightbox(fileUrl(path), name || "image");
    return;
  }
  const fileName = attachmentName({ fileName: name, filePath: path });
  try {
    if (plan === "native") {
      // Desktop: a program, script or shortcut never starts from one tap.
      // The user picks Open anyway or Show in folder; closing does nothing.
      const kind = !isAndroid() ? executableKind(fileName) : null;
      if (kind) {
        const choice = await confirmOpenProgram(fileName, kind);
        if (choice === "folder") {
          await showAttachmentInFolder(path, name, { onError, mime });
          return;
        }
        if (choice !== "open") return;
      }
      // Blobs are VLTA-encrypted under hash names: never hand the blobdir
      // path out. Desktop gets back the decrypted copy to open; Android
      // starts ACTION_VIEW itself and returns "".
      const copy = await invoke("open_document", { src: path, name: fileName, mime: mime || null });
      if (copy) await invoke("plugin:opener|open_path", { path: copy });
      return;
    }
    const bytes = await attachmentBytes(core, path);
    if (plan === "tab") {
      const type = /\.pdf$/i.test(fileName) ? "application/pdf" : "text/plain;charset=utf-8";
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000);
      return;
    }
    triggerBrowserDownload(bytes, fileName);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg === "no-app") {
      toast(t("No app can open this file"), 6000, {
        danger: true,
        action: {
          label: "Save as…",
          run: () => saveAttachmentFile(core, { filePath: path, fileName: name })
            .then(ok => { if (ok) toast(t("Saved")); })
            .catch(e => onError(t("Could not open file: ") + (e?.message || e))),
        },
      });
      return;
    }
    onError(t("Could not open file: ") + msg);
  }
}

// #279: desktop Tauri only (Windows/macOS/Linux). Android has no file
// manager "reveal" and the PWA has no filesystem. Blobs are VLTA ciphertext
// under hash names, so the decrypted, original-named open-docs copy (the
// same one open_document makes, swept after a day) is what gets revealed,
// selected, via plugin:opener|reveal_item_in_dir.
export function canShowInFolder({ tauri = !!tauriInvoke(), android = isAndroid() } = {}) {
  return !!tauri && !android;
}

export async function showAttachmentInFolder(path, name = null, { onError = (t) => errToast(t), mime = null } = {}) {
  const invoke = tauriInvoke();
  if (!path || !canShowInFolder({ tauri: !!invoke })) return false;
  try {
    const fileName = attachmentName({ fileName: name, filePath: path });
    const copy = await invoke("open_document", { src: path, name: fileName, mime: mime || null });
    if (!copy) return false;
    await invoke("plugin:opener|reveal_item_in_dir", { paths: [copy] });
    return true;
  } catch (err) {
    onError(t("Couldn't show in folder: ") + (err?.message || err));
    return false;
  }
}

// The generic attachment chip (.msg-file): open when downloaded, else download.
// Also the fallback for an AVIF photo the WebView can't decode.
function attachmentRingHtml(label) {
  return `<span class="msg-attachment-ring" role="img" aria-label="${escapeHtml(label)}"></span>`;
}

export function fileChipHtml(m, inProgress = "") {
  const isDownloaded = m.downloadState === "Done";
  const busy = m.downloadState === "InProgress";
  const sub = busy ? (inProgress || t("Receiving…")) : (m.fileSize ? formatBytes(m.fileSize) : t("Tap to download"));
  return `<div class="msg-file${isDownloaded ? "" : " download-btn"}"${busy ? ' aria-busy="true"' : ""} role="button" data-act="${isDownloaded ? "open" : "download"}">
        <div class="file-ico">${busy ? attachmentRingHtml(t("Receiving…")) : ICO.download}</div>
        <div><div class="file-name">${escapeHtml(m.fileName || t("File"))}</div><div class="file-size">${escapeHtml(sub)}</div></div>
      </div>`;
}

// Image extensions the lightbox can show when native opening is unavailable
// (Android) — animated webp included, the <img> element animates it.
export function isMediaFilePath(path) {
  return /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(path || "");
}

// First type this webview can record. m4a/ogg stay voice the core already
// labels; webm is the leftover. ponytail: no duration field — MessageData
// has none, the player reads length from the file.
const VOICE_TYPES = [
  ["audio/mp4", "m4a"],
  ["audio/ogg;codecs=opus", "ogg"],
  ["audio/webm;codecs=opus", "webm"],
  ["audio/webm", "webm"],
];
export function voiceFileExt(isSupported) {
  for (const [mime, ext] of VOICE_TYPES) {
    try { if (isSupported?.(mime)) return { mime, ext }; } catch { /* next */ }
  }
  return { mime: "", ext: "webm" };
}
function extForMime(mime) {
  const m = String(mime || "");
  if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  return "webm";
}

// Link opening (PWA new window, Tauri Android Custom Tab chain, Tauri desktop
// system browser) lives in openInAppBrowser (inapp-browser.js).
// Bubble links and HTML-mail links. Tracker params come off first (#89);
// Undo opens the original once.
function openHttp(href) {
  const go = (url) => openInAppBrowser(url);
  if (!trackingStripEnabled()) { go(href); return; }
  const cleaned = stripTrackingUrl(href);
  go(cleaned);
  if (cleaned === href) return;
  let used = false;
  toast(t("Tracking removed from link"), 6000, {
    undo() {
      if (used) return;
      used = true;
      go(href);
    },
  });
}


// Forwarded messages announce what they carry, not who sent them:
// "Forwarded a picture" / "an audio" / "a video", everything else "a message".
const FWD_NOUNS = { image: "picture", gif: "picture", video: "video", audio: "audio", voice: "audio" };
const FWD_NOUN = (viewtype) => FWD_NOUNS[viewtype] || "message";
const FWD_LABELS = { picture: "Forwarded a picture", video: "Forwarded a video", audio: "Forwarded an audio", message: "Forwarded a message" };

// Round side button next to a bubble with replies (Telegram-comments style):
// shown once a message has at least this many replies. One knob — raise it
// to 2 to keep single replies chip-only.
export const THREAD_BUTTON_MIN_REPLIES = 1;

// Drawer "Chat appearance" toggles write these keys; absence = enabled.
const sendLaterEnabled = () => localStorage.getItem("velta-send-later") !== "0";

const ICO = {
  sticker: ICON.sticker,
  reply: ICON.reply,
  clock: ICON.clock,
  thread: ICON.thread,
  copy: ICON.copy,
  selectText: ICON.selectText,
  forward: ICON.forward,
  star: ICON.star,
  select: ICON.selectCircle,
  trash: ICON.trash,
  info: ICON.info,
  download: ICON.download,
  shield: ICON.shield,
  folder: ICON.folder,
  photo: ICON.photo,
  video: ICON.video,
  camera: ICON.camera,
  // Velta Beam: the site mark — bar broken into three progress segments
  // (file going across, checksum tail) over the split-V struts — scaled to
  // fill the 24 grid so the solid icon matches the outlined icons' weight.
  beam: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M1.00,1.23L12.60,1.23L12.60,3.44L1.00,3.44ZM14.32,1.23L19.59,1.23L19.59,3.44L14.32,3.44ZM21.40,1.23L23.60,1.23L23.60,3.44L21.40,3.44ZM2.30,4.50L7.89,4.50L14.74,17.64L12.11,22.77ZM16.15,4.50L21.73,4.50L15.37,16.66L12.74,11.31Z"/></svg>`,
  // Velta Circle: the Velta V drawn as a line glyph — six dots (six people)
  // on the V's six corners, joined by interrupted strokes. Same 24 grid,
  // stroke and currentColor as the outlined attach icons so it reads at 20px.
  circle: `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="M4.70 2.60L5.05 2.60" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><path d="M9.14 5.26L10.70 8.26" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><path d="M13.43 8.23L14.91 5.28" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><path d="M18.95 2.60L19.30 2.60" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><path d="M20.60 5.25L13.49 18.75" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><path d="M10.67 18.76L3.42 5.24" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" stroke-linecap="round"/><circle cx="2.00" cy="2.60" r="1.8" fill="currentColor"/><circle cx="7.75" cy="2.60" r="1.8" fill="currentColor"/><circle cx="12.09" cy="10.92" r="1.8" fill="currentColor"/><circle cx="16.25" cy="2.60" r="1.8" fill="currentColor"/><circle cx="22.00" cy="2.60" r="1.8" fill="currentColor"/><circle cx="12.09" cy="21.40" r="1.8" fill="currentColor"/></svg>`,
  file: ICON.file,
  // Large file (#138, Lufi upload): the file outline carrying an L.
  fileL: ICON.fileLarge,
  webxdc: ICON.webxdc,
  mic: ICON.mic,
  lock: ICON.lock,
  check: ICON.tick1,
  edit: ICON.edit,
  resend: ICON.resend,
  otherRelay: ICON.wsTransport,
  pin: ICON.pin,
  share: ICON.share,
  dots: ICON.dotsVerticalLg,
  openLink: ICON.openLink,
};

// Short human reason from the core's raw error text, e.g.
// "Permanent SMTP error: permanent: 5.3.4 Error: message file too big"
// → "Message file too big". Falls back to the raw text (first line).
function failActionButtons(chat) {
  const via = chat?.isP2p ? "" : `<button type="button" data-act="resend-via" title="${escapeHtml(t("Retry with another relay"))}" aria-label="${escapeHtml(t("Retry with another relay"))}">${ICO.otherRelay}</button>`;
  return `<button type="button" data-act="resend" title="${escapeHtml(t("Retry"))}" aria-label="${escapeHtml(t("Retry sending"))}">${ICO.resend}</button>`
    + via
    + `<button type="button" data-act="fail-del" title="${escapeHtml(t("Remove"))}" aria-label="${escapeHtml(t("Remove message"))}">${ICO.trash}</button>`;
}

function failReason(error) {
  if (!error) return t("Not sent");
  let line = String(error).split("\n")[0];
  // LAST "Error: " segment wins — take everything after the final occurrence
  // (a greedy match to $ grabs the whole line instead).
  const i = line.lastIndexOf("Error: ");
  if (i >= 0) line = line.slice(i + 7);
  line = line.trim();
  return line.charAt(0).toUpperCase() + line.slice(1);
}


// On Android the file picker can return a content URI / temporary path that the
// Delta Chat core cannot read directly. Copy the file into our app-local data
// directory and return an absolute filesystem path the core can copy into blobs.
// Desktop: absolute paths used to pass through unchanged — but shell-side
// media commands (read_media_bytes) scope every path to the accounts
// dir (scoped_accounts_path in lib.rs), so an out-of-tree picked file breaks
// send's own reads. Copy those too.
async function resolveAttachmentPath(originalPath, filename) {
  const invoke = tauriInvoke();
  if (!invoke) return originalPath;

  const normalized = originalPath.replace(/\\/g, "/");
  const inAccounts = window.veltaAccountsDir
    && normalized.toLowerCase().startsWith(window.veltaAccountsDir.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase() + "/");
  if (inAccounts) return originalPath; // already app-managed (content-uri copies)

  let absDest = "";
  try {
    const destName = `${Date.now()}-${filename || "file"}`;
    // stage_upload copies + seals in one streaming Rust pass. A thrown stage
    // is a real copy/seal failure (#444) — dest stays set so the catch
    // surfaces it. Only an empty return keeps the original-path salvage.
    absDest = destName;
    const staged = await invoke("stage_upload", { src: originalPath, filename: destName });
    absDest = staged || "";
    rustLog(`resolveAttachmentPath original=${originalPath} dest=${absDest}`);
    if (!absDest) throw new Error("stage_upload returned empty");
    return absDest;
  } catch (e) {
    rustLog(`resolveAttachmentPath failed: ${e}`);
    // #444: only the empty-dest case keeps the original-path salvage. A real
    // read/write/encrypt failure must surface here — swallowed, the image
    // branch dies later in read_media_bytes with a misleading "path outside
    // the app data directory" scope error that hides the actual cause.
    if (!absDest) return originalPath;
    throw e;
  }
}

// Free-form image cropper over a preview canvas: drag inside the selection to
// move it, drag any corner handle to resize, drag outside to start a new one.
// Resolves with the cropped image as a PNG blob, or null on cancel.
// The selection math lives in crop-geometry.js (pure, tested by behaviour).
function openImageCropper(imageUrl) {
  return new Promise(resolve => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      resolve(v);
    };
    const body = document.createElement("div");
    body.className = "crop-body";
    body.innerHTML = `
      <div data-stage class="crop-stage">
        <div data-wrap class="crop-wrap">
          <canvas data-canvas></canvas>
          <div data-sel class="crop-sel"></div>
          ${CROP_CORNERS.map(c => `<div data-handle data-corner="${c}" class="crop-handle"></div>`).join("")}
        </div>
      </div>
      <div class="crop-acts">
        <button type="button" class="btn-text btn-primary" data-apply>${escapeHtml(t("Apply"))}</button>
        <button type="button" class="btn-text" data-cancelcrop>${escapeHtml(t("Cancel"))}</button>
      </div>`;
    const { close, modal } = showModal({ title: "Crop image", body, onClose: () => finish(null) });
    modal.classList.add("modal-crop"); // fullscreen presentation ≥601px (see main.css)
    const canvas = body.querySelector("[data-canvas]");
    const sel = body.querySelector("[data-sel]");
    const handles = [...body.querySelectorAll("[data-handle]")];
    const img = new Image();
    let box = null;   // selection in canvas coordinates { x, y, w, h }
    const drawSel = () => {
      // Layout pixels, not getBoundingClientRect: the rect is scaled by the
      // modalIn open animation (scale .97) and by the interface scale (CSS
      // zoom), while style left/top/width are unscaled layout pixels. With
      // the rect the frame was drawn too small, anchored top-left, leaving
      // strips of the image on the right and bottom that the selection
      // already covered, so it could not be moved or resized into them.
      const k = canvas.offsetWidth / canvas.width;
      sel.style.left = (box.x * k) + "px";
      sel.style.top = (box.y * k) + "px";
      sel.style.width = (box.w * k) + "px";
      sel.style.height = (box.h * k) + "px";
      for (const h of handles) {
        const at = cropCornerPoint(box, h.dataset.corner);
        h.style.left = (at.x * k) + "px";
        h.style.top = (at.y * k) + "px";
      }
    };
    const canvasPoint = (e) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: (e.clientX - r.left) * (canvas.width / r.width),
        y: (e.clientY - r.top) * (canvas.height / r.height),
      };
    };
    let drag = null; // { mode: "move"|"resize"|"new", sx, sy, orig }
    canvas.addEventListener("pointerdown", e => {
      const p = canvasPoint(e);
      const inside = p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h;
      drag = inside
        ? { mode: "move", sx: p.x, sy: p.y, orig: { ...box } }
        : { mode: "new", sx: p.x, sy: p.y, orig: { ...box } };
      if (!inside) box = { x: p.x, y: p.y, w: 0, h: 0 };
      // Capture the pointer: without it Android's WebView can claim the
      // gesture (scroll/pan), retarget later moves elsewhere or fire
      // pointercancel mid-drag, killing the selection drag. Captured moves
      // still bubble to the window listeners below.
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    });
    for (const h of handles) h.addEventListener("pointerdown", e => {
      const p = canvasPoint(e);
      drag = { mode: "resize", corner: h.dataset.corner, sx: p.x, sy: p.y, orig: { ...box } };
      // touch-action:none (inline above) + capture: the handle sits on a
      // scrollable modal, and Android cancelled every resize drag otherwise.
      try { h.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
      e.stopPropagation();
    });
    // Drag tracking on window: a release outside the canvas (or over the
    // handle, which captures its own events) must still end the drag.
    canvas.addEventListener("pointermove", onMove);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);

    function onMove(e) {
      if (!drag) return;
      const p = canvasPoint(e);
      if (drag.mode === "move") {
        box = moveCropBox(drag.orig, p.x - drag.sx, p.y - drag.sy, canvas.width, canvas.height);
      } else if (drag.mode === "resize") {
        // The dragged corner follows the pointer; the opposite corner stays
        // anchored and the selection shrinks instead of flipping.
        box = resizeCropBox(drag.orig, drag.corner, p.x, p.y, canvas.width, canvas.height);
      } else {
        // "new": selection spans from the drag start point to the pointer
        box = cropBoxBetween(drag.sx, drag.sy, p.x, p.y, canvas.width, canvas.height);
      }
      drawSel();
    }
    function endDrag() {
      if (!drag) return;
      if (box.w < CROP_MIN_SIZE || box.h < CROP_MIN_SIZE) box = drag.orig; // discard accidental taps
      drag = null;
      drawSel();
    }

    img.onload = async () => {
      // Fill the modal: the canvas fits the stage's MEASURED box (no
      // hardcoded cap), backing store at devicePixelRatio so a large
      // preview stays sharp. drawSel/canvasPoint/apply all map through
      // the canvas rect or the backing size, so the DPR factor cancels.
      const { cropFitScale } = await import("./image-compress.js"); // lazy (fix 5)
      requestAnimationFrame(() => {
        const stage = body.querySelector("[data-stage]");
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const scale = cropFitScale(img.naturalWidth, img.naturalHeight, stage.clientWidth, stage.clientHeight);
        const cssW = Math.max(1, Math.round(img.naturalWidth * scale));
        const cssH = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.width = Math.max(1, Math.round(cssW * dpr));
        canvas.height = Math.max(1, Math.round(cssH * dpr));
        canvas.style.width = cssW + "px";
        canvas.style.height = cssH + "px";
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        box = { x: 0, y: 0, w: canvas.width, h: canvas.height };
        drawSel();
      });
    };
    img.src = imageUrl;

    body.querySelector("[data-apply]").addEventListener("click", () => {
      const k = img.naturalWidth / canvas.width;
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(box.w * k));
      out.height = Math.max(1, Math.round(box.h * k));
      out.getContext("2d").drawImage(img, box.x * k, box.y * k, box.w * k, box.h * k, 0, 0, out.width, out.height);
      out.toBlob(b => { finish(b); close(); }, "image/png");
    });
    body.querySelector("[data-cancelcrop]").addEventListener("click", () => { finish(null); close(); });
  });
}

function mediaQualitySetting() {
  try { return localStorage.getItem("velta-media-quality") || "0"; } catch { return "0"; }
}

function extOf(path) {  if (!path) return "";
  const base = path.replace(/\\/g, "/").split("/").pop() || "";
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
}

// "Remember scroll position in chats" (issue #18): drawer setting, default
// ON since #70 — unset or "1" = on, "0" = off (ui.js owns the toggle, like
// Send on Enter).
export const REMEMBER_SCROLL_KEY = "velta-remember-scroll";
export function rememberScrollOn() {
  try { return localStorage.getItem(REMEMBER_SCROLL_KEY) !== "0"; } catch { return true; }
}

// CSS zoom on <html> (interface scale) scales getBoundingClientRect but not
// scrollTop — rect distances are divided by it before they touch scrollTop.
function cssZoom() {
  try {
    const z = parseFloat(getComputedStyle(document.documentElement).zoom);
    return z > 0 ? z : 1;
  } catch { return 1; }
}

// Touches that start on these never begin a bubble / history swipe: they have
// their own drag or tap behaviour. Links (inline text links and the link
// preview card) are NOT in the list (#35): a swipe may start on them, and the
// tap-to-open click path swallows the click that follows a recognised swipe.
// A video poster is the same (#139). Native controls still scrub, so a
// <video controls> keeps opting out. An invite card is buttons, but a swipe
// still starts on it (#87); the join/copy click after the swipe is swallowed.
// A Velta Dash card is the same: the poster is a <button>, and so are Open /
// Show in folder / Retry / Ask, but a swipe still starts on the card (and
// its foot, a sibling of .xfer-card); the follow-up click does not open or act.
export const GESTURE_SKIP_SELECTOR = "button, input, textarea, audio";
export function gestureSkipTarget(target) {
  if (target?.closest?.(".invite-card, .ivc, .lang-card, .xfer-card, .xfer-foot")) return false;
  if (target?.closest?.("video")?.controls) return true;
  return !!target?.closest?.(GESTURE_SKIP_SELECTOR);
}

// Text-only mode (#300): the viewtypes whose whole bubble content is media
// (plain text, captions and links stay visible on covered messages).
const COVERED_VIEWTYPES = new Set(["image", "gif", "sticker", "video", "audio", "voice", "webxdc", "file", "vcard"]);
const hasAttachmentMetadata = (m) => !!(m.filePath || m.fileName || m.fileMime || m.fileSize > 0);

// Canonical chat chronology matching core's `ORDER BY timestamp, id`.
// Core #479 ("Sync latest messages first") can deliver an older message with a
// higher SQLite id than messages already on screen, so live merges must order
// by (ts, id) rather than assuming higher id means newer.
const cmpMsgChrono = (a, b) => (a.ts - b.ts) || (a.id - b.id);

export class ChatView {
  constructor(core, { onChatsChanged, onForward, onOpenChat, onBack }) {
    this.core = core;
    this.onChatsChanged = onChatsChanged;
    this.onForward = onForward;
    this.onOpenChat = onOpenChat;
    this.onBack = onBack;
    // Rig/debug handle (like window.__veltaDiagnostics): lets cdp-eval probe
    // scroll-restore state without a module-global export.
    try { window.__veltaChatView = this; } catch {}
    this.chat = null;
    this._readOnly = false; // read-only chat: reply affordances hide (see readOnly)
    this.items = [];        // flattened items for the virtual scroller
    this.msgIndex = new Map();
    // True while another surface (the Diagnostics chat) owns #history instead
    // of a real chat session: the back-swipe must still commit, its
    // _isCurrent() session check can never pass then (#98). Set by app.js
    // after close(); open()/close() clear it.
    this.externalSurface = false;
    // Bounded (lru.js): ROW_CACHE_MAX rows (two to three chats of mounted rows
    // plus prerender margin). Detached rows keep their listeners alive,
    // so a long session must not retain the whole history as detached DOM.
    // Rows still in the DOM (isConnected) are never evicted; evicting a row
    // drops its signature too so the two stay in sync.
    this._rowCache = new LruCache({ maxItems: ROW_CACHE_MAX, maxBytes: Infinity, sizeOf: () => 0,
      canEvict: (el) => !el?.isConnected,
      onEvict: (key, el) => { parkMedia(el); this._rowSigCache.delete(key); } });  // item.key → rendered element (reused across setItems)
    // Signatures can outlive their row briefly (a row dropped for rebuild);
    // those orphans go first, a signature of a cached row is never evicted.
    this._rowSigCache = new LruCache({ maxItems: ROW_CACHE_MAX, maxBytes: Infinity, sizeOf: () => 0,
      canEvict: (_sig, key) => !this._rowCache.has(key) });  // item.key → render signature of the cached row
    // Card RPC memos: a vcard/call row scrolled out of the virtual window
    // and back re-mounted and re-paid parseVcard/callState. Keyed
    // `accountId:msgId`, and cleared with the row cache on account switch
    // (ids are per-account).
    this._vcardMemo = new LruCache({ maxItems: ROW_CACHE_MAX, maxBytes: Infinity, sizeOf: () => 0 });  // accountId:msgId → parseVcard promise
    this._callMemo = new LruCache({ maxItems: ROW_CACHE_MAX, maxBytes: Infinity, sizeOf: () => 0 });   // accountId:msgId → callState promise
    this.hasMore = false;
    this.loadingMore = false;
    // Read tracking (see _checkSeen): the loaded window may stop short of
    // the newest message when a chat opens at its first unread message or
    // read marker — hasNewer then pages downwards instead of appending.
    this.hasNewer = false;
    this.loadingNewer = false;
    this._tracked = false;       // open chat uses per-message read tracking (not local chats)
    this.readMarkerId = null;    // manual "read up to here" marker (read-markers.js)
    this._firstUnreadId = null;  // "Unread messages" line, fixed per open
    this._unreadIds = new Set(); // loaded incoming messages not seen yet
    // quoted msg id -> { count, newestId, newestTs } over the LOADED window;
    // the "N replies" chip renders only when hasMore is false (whole older
    // history in the window), which makes the count exact. When the backend
    // answers the #14 core RPCs (get_reply_counts / get_reply_ids), counts
    // come from the core instead — exact for every chat — and "Show replies"
    // opens the thread overlay.
    this._replyCounts = new Map();
    this._coreReplies = false;      // the backend answered get_reply_counts
    this._coreReplyCounts = new Map(); // parent id -> count, whole chat (core)
    this._coreReplyTimer = 0;
    this.thread = null;           // open thread panel: { parentId }
    this.threadPanel = null;      // built next to the history list
    this.threadReplies = null;
    this._threadRendered = new Set();
    this._seenPending = [];
    this._seenTimer = null;
    this._seenFrame = 0;
    this._settling = false;
    this.seenFlushMs = 400;      // markseen batching window (tests shrink it)
    // Delete stays on screen this long so Undo can restore it. The core
    // call runs when the bar finishes (tests shrink the window).
    this.deleteUndoMs = 10000;
    this._deleteSeq = 0;
    this._deleteBatches = new Map();
    this._deleteByMsg = new Map();
    // Committed deletes shown as a compact one-line "Message deleted" row
    // for the rest of this chat session (scroll away/back keeps them).
    this._tombstones = new Set();
    this.selection = new Set();
    this.replyTo = null;
    this.replyFragment = null;
    this.editingMsg = null;
    // In-bubble text selection tracked for the quote-aware hover Reply pill
    // ({ msgId, fragment } | null) — maintained by _bindQuoteSelection.
    this._quoteSel = null;
    this.pendingMedia = null; // attachment awaiting send: {kind, blob?, url, corePath, name}
    this._lpPreview = null;   // {url, preview} card the next send will bake
    this._lpDismissed = null; // exact URL the user crossed out
    this._lpTimer = null;
    this._lpSeq = 0;
    this._session = null;
    this._drafts = new Map();
    // onMsgsChanged refetch coalescing window (tests shrink it).
    this.tailRefetchGapMs = 2000;
    this._tailRefetchAt = 0;
    this._tailRefetchTimer = null;
    this._pendingTailRefetch = null;
    this._pendingMarkReadChatId = null;
    // Mark-read coalescing window (tests shrink it): a burst of incoming
    // messages while the chat is open collapses to one markseen RPC.
    this.markReadDebounceMs = 400;
    this._markReadTimer = null;
    // Fetch-then-jump: search hits / quotes / pinned-bar jumps fetch older
    // history until the target loads, then seek to it (tests shrink these).
    this.jumpMaxPages = 50;
    this.jumpSeekAttempts = 8;
    this.jumpSeekDelayMs = 60;
    this._jumpInFlight = false;
    // Remembered scroll positions (issue #18, setting "Remember scroll
    // position in chats", default off): {anchorId, dy} per (account, chat),
    // keyed like drafts. In-memory like drafts — gone at app restart.
    this._scrollAnchors = new Map();
    this._userAway = false;      // user genuinely scrolled off the bottom (see _bindScroll)
    this._userScrollAt = 0;      // last user scroll input (wheel/touch/keys/scrollbar)
    this._restoring = false;     // the latest settle is a saved-anchor restore
    this._openedWithUnread = false;

    this.scrollEl = document.getElementById("history-scroll");
    this.listEl = document.getElementById("history");
    // Thread panel: a non-modal bottom sheet between the history and the
    // composer (the composer stays usable, locked to the thread).
    this.threadPanel = document.createElement("section");
    this.threadPanel.id = "thread-panel";
    this.threadPanel.className = "thread-panel";
    this.threadPanel.setAttribute("role", "dialog");
    this.threadPanel.setAttribute("aria-modal", "false");
    this.threadPanel.setAttribute("aria-labelledby", "thread-title");
    this.threadPanel.hidden = true;
    this.threadPanel.addEventListener("keydown", e => {
      if (e.key === "Escape" && this.thread) { e.preventDefault(); e.stopPropagation(); this._closeThread(); }
    });
    this.scrollEl.after(this.threadPanel);
    wireRowDelegation(this.listEl);
    wireRowDelegation(this.threadPanel);
    // Diagnostics rows (chat + overlay view share #history) get a hover-
    // injected copy button through one delegated listener; regular rows
    // carry no _diagText and are never touched by it (#642).
    wireDiagCopy(this.listEl);
    // Escape from the composer (locked to the thread) closes the thread too.
    document.getElementById("composer-input")?.addEventListener?.("keydown", e => {
      if (e.key === "Escape" && this.thread && !e.defaultPrevented) { e.preventDefault(); this._closeThread(); }
    });
    this.goDownBtn = document.getElementById("btn-go-down");
    this.goDownBadge = document.getElementById("go-down-badge");
    this._newWhileAway = 0;

    this._bindComposer();
    this._bindQuoteSelection();
    this._bindScroll();
    this._bindHistorySwipe();
    this._bindSelectionBar();
    this._bindCoreEvents();
  }

  /* ================= public ================= */

  // Read-only chat (device chats, channels the member cannot post in):
  // there is no composer to reply into, so every reply affordance hides —
  // the hover pill via the body class, context menu /
  // selection bar here, and _setReply as the backstop. app.js derives this
  // from the chat kind and the core's can_send rights check.
  get readOnly() { return this._readOnly; }
  set readOnly(v) {
    this._readOnly = !!v;
    document.body.classList.toggle("chat-read-only", this._readOnly);
  }

  _isCurrent(session = this._session) {
    return !!session && session === this._session && session.accountEpoch === this.core.accountEpoch;
  }

  // chat: the caller's freshly fetched chat object (app.js openChat), which
  // saves a second getChat per open (#25); fetched here when omitted.
  async open(chatId, chat = null) {
    // #470 Velta Dash: wire the transfer on the first open, so this device
    // announces the capability (ui.velta.xfer) before its first message.
    ensureXfer(this);
    if (this.thread) this._closeThread();
    this._coreReplyCounts = new Map(); // per chat; refetched after the first page
    // Drop the previous open's right to paint, but leave its rows on screen.
    // The history is cleared only once this page is in hand, in the same
    // turn the new scroller is built — a switch must not flash a black pane.
    this._openGen = (this._openGen || 0) + 1;
    const openGen = this._openGen;
    // The row cache survives switches (keys are per-chat message ids), but
    // ids are per-account — drop it when the account changed since the last
    // chat was open.
    if (this._rowCacheAccount !== this.core.accountId) {
      for (const el of this._rowCache.values()) parkMedia(el);
      this._rowCache.clear();
      this._rowSigCache.clear();
      this._vcardMemo.clear();
      this._callMemo.clear();
      this._rowCacheAccount = this.core.accountId;
    }
    // Not installed yet: the chat on screen keeps its session until the page
    // arrives, so a cancelled switch does not blank it.
    const session = {
      accountEpoch: this.core.accountEpoch,
      accountId: this.core.accountId,
      draftKey: JSON.stringify([String(this.core.accountId), String(chatId)]),
      chatId,
      reload: 0,
    };
    this._loadBar(true);
    // "open chat N: STEP took N ms" for steps >= 1 s (Refs #176).
    let stepAt = Date.now();
    const stats = this._beginOpenStats(chatId);
    const step = (name) => {
      const ms = Date.now() - stepAt;
      stepAt = Date.now();
      stats.steps[name] = (stats.steps[name] || 0) + ms;
      if (ms >= 1000) this.core._rpcLog?.(`open chat ${chatId}: ${name} took ${ms} ms`);
    };
    try {
      if (chat?.id !== chatId) chat = await this.core.getChat(chatId);
      step("get_chat");
      if (this._openGen !== openGen) return false;
      // Opening position: while the chat has unread messages it opens at
      // the manual read marker, else at the first unread message; a fully
      // read chat opens at the bottom. Local chats keep open = read.
      const tracked = !chat.isP2p && !!this.core.getFirstUnreadMessageId && !!this.core.markSeen;
      let marker = tracked ? getReadMarker(session.accountId, chatId) : null;
      let firstUnread = null;
      if (tracked && chat.unread > 0) {
        firstUnread = await this.core.getFirstUnreadMessageId(chatId).catch(() => null);
        step("first unread");
        if (this._openGen !== openGen) return false;
      }
      let anchorId = firstUnread != null ? (marker ?? firstUnread) : null;
      // Remembered position (setting, issue #18): only for a fully read
      // chat — marker > first unread > saved anchor > bottom. New unread
      // messages retire the saved anchor.
      let restore = null;
      if (tracked && rememberScrollOn()) {
        if (chat.unread > 0) this._scrollAnchors.delete(session.draftKey);
        else if (anchorId == null) restore = this._scrollAnchors.get(session.draftKey) || null;
      }
      const load = (aroundId) => this.core.getMessages(chatId, aroundId != null ? { aroundId, before: 10, limit: 60 } : { limit: 40 });
      let page = await load(anchorId ?? restore?.anchorId);
      step("messages");
      if (this._openGen !== openGen) return false;
      if (restore && !page.messages.some(m => m.id === restore.anchorId)) {
        // The anchor message is gone (deleted) — forget it, open at the bottom.
        this._scrollAnchors.delete(session.draftKey);
        restore = null;
        page = await load(null);
        if (this._openGen !== openGen) return false;
      }
      if (anchorId != null && anchorId === marker && !page.messages.some(m => m.id === marker)) {
        // The marked message is gone (deleted) — drop the stale marker.
        clearReadMarker(session.accountId, chatId);
        marker = null;
        anchorId = firstUnread;
        page = await load(anchorId);
        if (this._openGen !== openGen) return false;
      }
      // The page is in hand. Retire the chat on screen, then paint without
      // another await so the pane is never empty.
      this._endSession();
      if (this._openGen !== openGen) return false;
      this._session = session;
      // @mentions: members (+ fingerprint codes) before the first paint, but
      // never hold the chat open on slow lookups.
      await Promise.race([
        Promise.all([this._loadMentionMembers(chat, session), this._loadGroupAdmin(chat)]),
        new Promise(r => setTimeout(r, 600)),
      ]);
      step("members");
      if (this._openGen !== openGen || !this._isCurrent(session)) return false;
      // Two-pane layouts crossfade the chat pane from the old history to
      // this one (view-transitions.js; instant without the API or with
      // reduced motion). The swap below stays one synchronous turn.
      let painted = false;
      const paint = () => {
        if (this._openGen !== openGen || !this._isCurrent(session)) return;
        this._clearHistory();
        if (this._openGen !== openGen || !this._isCurrent(session)) return;
        for (const id of this._tombstones) { this._rowCache.delete("m" + id); this._rowSigCache.delete("m" + id); }
        this._tombstones.clear(); // reopen: the core no longer lists them
        const { messages, hasMore, hasNewer = false } = page;
        if (anchorId != null && !messages.some(m => m.id === anchorId)) anchorId = null;
        this.chat = chat;
        this._tracked = tracked;
        this.hasMore = hasMore;
        this.hasNewer = !!hasNewer;
        this.readMarkerId = marker;
        this._userAway = !!restore; // a restored position is the user's own
        this._openedWithUnread = (chat.unread || 0) > 0;
        this._firstUnreadId = firstUnread ?? (tracked ? messages.find(m => m.unread)?.id ?? null : null);
        const draft = this._drafts.get(session.draftKey);
        const input = document.getElementById("composer-input");
        input.value = draft?.text || "";
        input.disabled = false;
        input.enterKeyHint = localStorage?.getItem("velta-send-enter") !== "0" ? "send" : "enter";
        sizeComposer(input);
        this.replyTo = draft?.replyTo || null;
        this.replyFragment = draft?.replyFragment || null;
        this._renderReplyPreview();
        this.renderScheduledChip();
        this._scheduleLinkPreview();
        stepAt = Date.now();
        this._rebuildItems(messages);
        // A fully read chat opens at the bottom: hand the scroller the target
        // scroll position up front (applied once on start; the DOM clamps the
        // overshoot — the vendor's own snapToEnd uses scrollToY(1e9)) so the
        // first mount already renders the tail window. Without it the scroller
        // mounts window 0 at scrollTop 0, the settling pin then drags it down
        // and every intermediate frame mounts a different row slice.
        this._createScroller({ initialScrollPosition: anchorId == null && !restore ? 1e9 : undefined });
        step("render");
        stats.rows = messages.length;
        requestAnimationFrame(() => { stats.firstPaintMs = Math.round(performance.now() - stats.t0); });
        this._refreshPinnedBar();
        painted = true;
      };
      // paintTransition (app.js) returns a promise when it runs the swap
      // inside a transition, null when the swap should just happen now.
      const swap = this.paintTransition?.(paint);
      if (swap) await swap;
      else paint();
      if (!painted || this._openGen !== openGen || !this._isCurrent(session)) return false;
      if (!tracked) {
        await this.core.markRead(chatId);
        step("mark read");
        if (this._openGen !== openGen || !this._isCurrent(session)) return false;
      }
      if (anchorId != null) {
        this._scrollToMessageSettling(anchorId, { marker: anchorId === marker });
        this._newWhileAway = chat.unread || 0;
        this._renderGoDown(true);
      } else if (restore) {
        this._restoreScrollSettling(restore);
        this._renderGoDown(true);
      } else {
        this._scrollBottomSettling();
      }
      this.startLive();
      restoreDock(this.core.accountId, this.chat?.id);
      return true;
    } catch (err) {
      if (this._openGen !== openGen) return false;
      this.close();
      throw err;
    } finally {
      if (this._openGen === openGen) this._loadBar(false);
    }
  }

  // Chat-open timing (freeze investigation). One summary line per open,
  // emitted ~10 s after open, plus a warning when any step took > 1 s.
  // Never logs message content — only ids, counts and durations.
  // Line: "chat-open stats chat=N click=Nms get_chat=Nms ... rows=N
  //        firstPaint=Nms jumpPages=N jump=Nms storagePages=N storage=Nms
  //        heightChanges=N vsUpdates=N"
  _beginOpenStats(chatId) {
    this._flushOpenStats();
    const t0 = performance.now();
    const clickAt = this._openClickAt;
    this._openClickAt = null;
    const stats = this._openStats = {
      chatId, t0, click: clickAt != null ? Math.max(0, Math.round(t0 - clickAt)) : null,
      steps: {}, rows: 0, firstPaintMs: null,
      jumpPages: 0, jumpMs: 0, storagePages: 0, storageMs: 0,
      heightChanges: 0, vsUpdates: 0, done: false,
    };
    stats.timer = setTimeout(() => this._flushOpenStats(), 10000);
    return stats;
  }

  // Called from the jump-to-message loop and the chat-info storage walk.
  noteOpenStat(kind, ms) {
    const st = this._openStats;
    if (!st || st.done) return;
    if (kind === "jump") { st.jumpPages++; st.jumpMs += ms; }
    else if (kind === "storage") { st.storagePages++; st.storageMs += ms; }
  }

  // Called by the chat list click handler right before openChat().
  noteOpenClick(at = performance.now()) { this._openClickAt = at; }

  _flushOpenStats() {
    const st = this._openStats;
    if (!st || st.done) return;
    st.done = true;
    clearTimeout(st.timer);
    const r = Math.round;
    const steps = Object.entries(st.steps).map(([k, v]) => `${k.replace(/\s+/g, "_")}=${r(v)}ms`).join(" ");
    const line = `chat-open stats chat=${st.chatId} click=${st.click ?? "?"}ms ${steps} rows=${st.rows}`
      + ` firstPaint=${st.firstPaintMs ?? "?"}ms jumpPages=${st.jumpPages} jump=${r(st.jumpMs)}ms`
      + ` storagePages=${st.storagePages} storage=${r(st.storageMs)}ms`
      + ` heightChanges=${st.heightChanges} vsUpdates=${st.vsUpdates}`;
    rustLog(line);
    const slow = [...Object.entries(st.steps), ["click", st.click || 0], ["jump", st.jumpMs], ["storage", st.storageMs]]
      .filter(([, v]) => v > 1000).map(([k, v]) => `${k.replace(/\s+/g, "_")}=${r(v)}ms`);
    if (slow.length) diagnosticsSink.append("warn", `chat-open slow chat=${st.chatId} ${slow.join(" ")}`);
  }

  // History loading strip under the chat header (see .chat-load-bar).
  // Stays on >= 150 ms so fast loads (mock core, warm pages) still flash
  // visibly through the .25 s fade — only the indicator is held, never the
  // data. A new on cancels a pending off (no flicker between back-to-back
  // pages; a mid-flight chat switch re-runs open()'s own on).
  _loadBar(on) {
    const skeleton = document.getElementById("history-skeleton");
    const history = document.getElementById("history");
    const showSkeleton = on && !this.chat;
    if (skeleton) skeleton.hidden = !showSkeleton;
    if (showSkeleton) history?.setAttribute("aria-busy", "true");
    else history?.removeAttribute("aria-busy");
    const bar = document.getElementById("chat-load-bar");
    if (!bar) return;
    clearTimeout(this._loadBarOff);
    if (on) {
      this._loadBarOnAt = performance.now();
      bar.setAttribute("data-on", "");
      return;
    }
    const shownFor = performance.now() - (this._loadBarOnAt || 0);
    if (shownFor < 150) {
      this._loadBarOff = setTimeout(() => bar.removeAttribute("data-on"), 150 - shownFor);
    } else {
      bar.removeAttribute("data-on");
    }
  }

  // Pinned-message tray between the chat head and the history (core 2.59+
  // pinned-messages API). A <details> element: the collapsed summary shows
  // the newest pin; expanding reveals ALL pinned messages, each with an
  // unpin button (issue: multi-pin access + unpin without hunting the
  // message down in history).
  _ensurePinnedBar() {
    if (this.pinnedBar?.isConnected) return this.pinnedBar;
    const bar = this.pinnedBar = document.createElement("details");
    bar.id = "pinned-bar";
    bar.className = "pin-tray";
    bar.hidden = true;
    document.querySelector("#chat-view header.chat-head")?.after(bar);
    return bar;
  }

  async _refreshPinnedBar() {
    const session = this._session;
    const bar = this._ensurePinnedBar();
    if (!session || !this.core.getPinnedMessages) { bar.hidden = true; return; }
    let ids = [];
    try { ids = await this.core.getPinnedMessages(session.chatId); } catch { ids = []; }
    if (!this._isCurrent(session)) return;
    if (!ids.length) { bar.hidden = true; return; }
    const msgs = [];
    for (const id of ids) {
      const m = await this.core.getMessage(id).catch(() => null);
      if (!this._isCurrent(session)) return;
      if (m) msgs.push(m);
    }
    if (!msgs.length) { bar.hidden = true; return; }
    // Newest pin drives the collapsed summary; the tray lists all of them,
    // newest first. `open` (expanded state) survives refreshes.
    const wasOpen = bar.open;
    const snippet = (m) => xferVisibleText(m.text || "").slice(0, 60) || (m.viewtype && m.viewtype !== "text" ? m.viewtype : "message");
    const newest = msgs[msgs.length - 1];
    // Unpin is for chats you can write in: members of someone else's channel
    // see the pins but no ✕ (#157). readOnly resolves via canSend.
    const canUnpin = !this.readOnly && adminCaps(this.chat).canPin;
    const item = (m) => `
      <div class="pin-tray-item" data-pin-id="${m.id}">
        <span class="pb-text"><b>${escapeHtml(m.fromContact?.name || "")}</b> ${escapeHtml(snippet(m))}</span>
        ${canUnpin ? `<button type="button" class="pin-unpin" data-unpin="${m.id}" title="${escapeHtml(t("Unpin"))}" aria-label="${escapeHtml(t("Unpin"))}">${ICON.close}</button>` : ""}
      </div>`;
    bar.innerHTML = `
      <summary class="pin-tray-summary">
        ${ICO.pin}<span class="pb-text"><b>${escapeHtml(newest?.fromContact?.name || "")}</b> ${escapeHtml(snippet(newest))}</span>
        ${msgs.length > 1 ? `<span class="pin-tray-count">${msgs.length}</span>` : ""}
        <span class="pin-tray-chevron">${ICON.chevronDown}</span>
      </summary>
      <div class="pin-tray-list">${msgs.slice().reverse().map(item).join("")}</div>`;
    bar.hidden = false;
    bar.open = wasOpen;
    bar.querySelectorAll(".pin-tray-item").forEach(itemEl => {
      itemEl.addEventListener("click", e => {
        if (e.target.closest("[data-unpin]")) return;
        bar.open = false;
        if (this._isCurrent(session)) this._jumpToMessage(Number(itemEl.dataset.pinId));
      });
    });
    bar.querySelectorAll("[data-unpin]").forEach(btn => {
      btn.addEventListener("click", async e => {
        e.stopPropagation();
        try { await this.core.pinMessage(Number(btn.dataset.unpin), false); } catch (err) {
          errToast(t("Couldn't unpin: ") + (err?.message || err));
        }
        this._refreshPinnedBar();
      });
    });
  }

  // Full teardown: stop polling, dispose the virtual scroller, drop cached
  // rows and leave #history empty. Used when another surface takes over the
  // history area (Diagnostics chat) and when the chat is closed.
  // Local P2P groups carry text, photos and files (no stickers, no voice):
  // hide the sticker button there, restore it everywhere else.
  // @mentions (docs/mentions.md): the open group's members as
  // { id, name, code, color, addr, avatar }. SELF (id 1) carries our own
  // display name; code = first fingerprint group, "" when only derived.
  // #177: admin groups — FullChat.groupAdminId on the chat object, read by
  // adminCaps() for the pin / delete-for-everyone entries.
  async _loadGroupAdmin(chat) {
    if (!chat || chat.kind !== "group" || chat.isP2p || !this.core.getGroupAdminId) return;
    try { chat.groupAdminId = await this.core.getGroupAdminId(chat.id); } catch { /* keep */ }
    // The open race paints after 600 ms; a late id patches the admin chip
    // into rows already on screen (later rows render it themselves).
    if (this.chat === chat) this._patchAdminChips(chat);
  }

  _patchAdminChips(chat) {
    if (!isAdminGroup(chat)) return;
    const hist = document.getElementById("history");
    hist?.querySelectorAll(`.msg-row[data-from="${chat.groupAdminId}"] .msg-meta`).forEach(meta => {
      if (meta.querySelector(".admin-chip")) return;
      // Same slot as the render: after edited / star / bot chip.
      let anchor = meta.firstChild;
      while (anchor && anchor.nodeType === 1 && anchor.matches(".edited, .star-ico, .bot-chip")) anchor = anchor.nextSibling;
      meta.insertBefore(document.createRange().createContextualFragment(adminChipHtml()), anchor);
    });
  }

  // refresh: member/contact change on the open chat — keep the current list
  // until the new one lands (no "Loading members…" flash).
  async _loadMentionMembers(chat, session, { refresh = false } = {}) {
    if (!refresh) {
      this._mentionMembers = [];
      this._mentionKey = "";
    }
    this._mentionLoading = false;
    if (!chat || (chat.kind !== "group" && chat.kind !== "channel") || !this.core.getChatMembers) return;
    this._mentionLoading = !refresh;
    try {
      const [list, selfName] = await Promise.all([
        this.core.getChatMembers(chat.id),
        this.core.getSelfDisplayName?.().catch(() => "") ?? "",
      ]);
      if (!this._isCurrent(session)) return;
      this._mentionLoading = false;
      const members = (list || []).map(c => ({
        id: c.id, name: c.id === 1 ? (selfName || "") : (c.name || ""), code: "",
        color: c.color, addr: c.addr, avatar: c.avatar,
      })).filter(m => m.name.trim());
      this._mentionMembers = members;
      this._mentionKey = members.map(m => `${m.id}:${m.name}`).join("|");
      if (this._mentions?.isOpen()) this._mentions.update();
      await Promise.all(members.map(m => fingerprintFor(m.id, m.addr).then(f => {
        if (!cachedFingerprintIsDerived(m.id)) m.code = fprCode(f);
      }).catch(() => {})));
      if (!this._isCurrent(session)) return;
      this._mentionKey = members.map(m => `${m.id}:${m.name}:${m.code}`).join("|");
    } catch { /* no members → no chips, plain text stays */ }
    finally {
      if (this._isCurrent(session) && this._mentionLoading) {
        this._mentionLoading = false;
        if (this._mentions?.isOpen()) this._mentions.update();
      }
    }
  }

  // Core ChatModified (members added/removed) or ContactsChanged (names,
  // avatars): re-read the open chat's members. chatId 0 = any chat.
  onMembersChanged(chatId = 0) {
    const chat = this.chat;
    if (!chat || (chatId && chatId !== chat.id)) return;
    clearTimeout(this._membersTimer);
    const session = this._session;
    this._membersTimer = setTimeout(() => {
      if (this.chat === chat && this._isCurrent(session)) this._loadMentionMembers(chat, session, { refresh: true });
    }, 300);
  }

  _mentionAvatar(m) {
    const contact = m.id > 0 ? ` contact-id="${m.id}"` : "";
    return `<velta-avatar name="${escapeAttr(m.name || "?")}" color="${escapeAttr(m.color || "")}" kind="single" size="28"${contact}${m.addr ? ` addr="${escapeAttr(m.addr)}"` : ""}${m.avatar ? ` avatar="${escapeAttr(fileUrl(m.avatar))}"` : ""}></velta-avatar>`;
  }

  // One TypingSender per open local chat; switching chats stops the old one.
  _typingFor(chatId) {
    if (this._typing && this._typing.chatId === chatId) return this._typing.sender;
    this._typingStop();
    const core = this.core;
    const sender = new TypingSender({ send: on => core.sendTyping?.(chatId, on) });
    this._typing = { chatId, sender };
    return sender;
  }

  _typingStop() {
    const typing = this._typing;
    this._typing = null;
    // A typing hint is never worth breaking close(): everything below it in
    // close() (and in the app's closeChatUI) must still run (#86).
    try { typing?.sender.stop(); } catch { /* ignore */ }
  }

  // The click landed on a different chat before this open finished.
  cancelOpen() { this._openGen = (this._openGen || 0) + 1; }

  close() {
    this._openGen = (this._openGen || 0) + 1;
    this._endSession();
    this._clearHistory();
  }

  // Bookkeeping for the chat that is leaving. The rows stay put so a slow
  // getMessages cannot turn the pane black.
  _endSession() {
    this._flushPendingDeletes();
    this._typingStop();
    this._barCleanup?.();
    this._barFor = null;
    this._chatRefResolver?.clear();
    const input = document.getElementById("composer-input");
    // Rows the user already saw still count — unless the account changed
    // underneath (the ids would land in the wrong account).
    if (this._isCurrent()) this._flushSeen();
    clearTimeout(this._seenTimer);
    this._seenTimer = null;
    this._seenPending = [];
    cancelAnimationFrame(this._seenFrame);
    this._seenFrame = 0;
    // Use the session's owner, not core.accountId: account-changing may have
    // already advanced the core epoch before the app calls close().
    if (this.chat && this._session) {
      if (input.value || this.replyTo) this._drafts.set(this._session.draftKey, { text: input.value, replyTo: this.replyTo, replyFragment: this.replyFragment });
      else this._drafts.delete(this._session.draftKey);
      this._saveScrollAnchor(this._session.draftKey); // measures the live DOM — before teardown
    }
    this._flushMarkRead(); // messages were on screen — mark them before the session dies
    this._dropArrivals(); // queued arrivals belong to the chat being left
    this._session = null;
    input.value = "";
    sizeComposer(input);
    input.disabled = true;
    this.stopLive();
    if (this._tailRefetchTimer) { clearTimeout(this._tailRefetchTimer); this._tailRefetchTimer = null; }
    this._pendingTailRefetch = null;
    this._stopSettling?.();
    if (this.pinnedBar) this.pinnedBar.hidden = true;
    this.chat = null;
    this.hasMore = false;
    this.loadingMore = false;
    this.hasNewer = false;
    this.loadingNewer = false;
    this.readMarkerId = null;
    this._firstUnreadId = null;
    this._unreadIds.clear();
    this._settling = false;
    this._tracked = false;
    this._userAway = false;
    this._restoring = false;
    this._openedWithUnread = false;
    this.externalSurface = false;
    this._hideGoDown();
    this._leaveTextSelection();
    this._quoteSel = null;
    this._cancelHistorySwipe?.();
    suspendWebxdc(); // drop the frame; a user pin is restored on the next open
  }

  _clearHistory() {
    this.vs?.stop();
    this.vs = null;
    this.items = [];
    this.msgIndex.clear();
    // The rendered-row LRU survives close() — reopening a chat reuses the
    // rows instead of rebuilding them; open() clears it on account change
    // (message ids are per-account). The elements stay detached, so release
    // their decoders or WebView2 eventually stops taking chat clicks.
    parkMedia(this.listEl);
    for (const el of this._rowCache.values()) parkMedia(el);
    this.replyTo = null;
    this.replyFragment = null;
    this.editingMsg = null;
    this._clearPendingMedia(); // media not in drafts — re-attach if needed
    this._stopVoice(false);
    this._resetLinkPreview();
    this._renderReplyPreview();
    this.exitSelection();
    this.listEl.replaceChildren();
    this.listEl.style.paddingTop = "";
    this.listEl.style.paddingBottom = "";
    this.scrollEl.scrollTop = 0;
    this._syncStuckRelay();
  }

  appendOutgoing(msg) {
    if (!this._isCurrent() || !this.chat || !msg || msg.chatId !== this.chat.id) return Promise.resolve();
    // An own send is applied at once (callers rely on the row existing
    // right after), together with any incoming arrivals still queued ahead
    // of it so ordering holds — still a single insert/measure.
    const done = this._queueArrival(msg, true);
    this.flushArrivals();
    return done;
  }

  // Arrivals (incoming and own sends) for the open chat are queued and
  // flushed once per frame: one annotate/insert, one scroller setItems
  // (re-measure) and one near-bottom read per batch instead of per message.
  // A timer backs up rAF, which never fires in hidden/occluded windows.
  // The returned promise resolves once the batch holding msg is applied.
  _queueArrival(msg, outgoing) {
    const session = this._session;
    const chatId = this.chat.id;
    if (!this._arrivals || this._arrivals.session !== session || this._arrivals.chatId !== chatId) {
      let resolve;
      const done = new Promise(r => { resolve = r; });
      const batch = { session, chatId, list: [], done, resolve, raf: 0, timer: null };
      this._arrivals = batch;
      const run = () => this._flushArrivals(batch);
      if (typeof requestAnimationFrame === "function") batch.raf = requestAnimationFrame(run);
      batch.timer = setTimeout(run, 50);
    }
    this._arrivals.list.push({ msg, outgoing });
    return this._arrivals.done;
  }

  // Apply queued arrivals now (tests; callers needing the rows in place).
  flushArrivals() {
    if (this._arrivals) this._flushArrivals(this._arrivals);
  }

  _dropArrivals() {
    const batch = this._arrivals;
    if (!batch) return;
    this._arrivals = null;
    batch.flushed = true;
    if (batch.raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(batch.raf);
    clearTimeout(batch.timer);
    batch.resolve();
  }

  _flushArrivals(batch) {
    if (batch.flushed) return;
    batch.flushed = true;
    if (batch.raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(batch.raf);
    clearTimeout(batch.timer);
    if (this._arrivals === batch) this._arrivals = null;
    try { this._applyArrivals(batch); } finally { batch.resolve(); }
  }

  _applyArrivals(batch) {
    const { session, chatId } = batch;
    // Chat (or account) switched mid-batch: the queue belongs to the old chat.
    if (!this._isCurrent(session) || !this.chat || this.chat.id !== chatId) return;
    // Dedupe by id in arrival order; a later copy (e.g. a download
    // placeholder re-notified with full content) replaces the earlier one.
    const order = [];
    const byId = new Map();
    for (const entry of batch.list) {
      const id = entry.msg.id;
      if (this.msgIndex.has(id)) { this.onMsgUpdated(chatId, entry.msg); continue; }
      if (byId.has(id)) { const prev = byId.get(id); prev.msg = entry.msg; prev.outgoing ||= entry.outgoing; continue; }
      const e = { msg: entry.msg, outgoing: entry.outgoing };
      byId.set(id, e);
      order.push(e);
    }
    if (!order.length) return;
    const anyOut = order.some(e => e.outgoing);
    const incoming = order.filter(e => !e.outgoing).length;
    if (this.hasNewer) {
      // Lands past the loaded window: an own send jumps to the real tail.
      if (anyOut) { this._jumpToLatest(); return; }
      for (let i = 0; i < incoming; i++) this._bumpGoDown(chatId);
      return;
    }
    // Stick-to-bottom is decided by where the user was before the batch
    // landed (per-message, each arrival kept the view near the tail; a
    // whole batch at once would push it past the threshold). Read before
    // the insert so the scroller re-measure is the only layout write.
    const wasNearBottom = this._nearBottom();
    const inserted = this._mergeChronoMessages(order.map(e => e.msg));
    if (!inserted.length) return;
    this._setVsItems();
    // Follow down only when already near the tail (#71).
    if (wasNearBottom) {
      if (this._tracked || !incoming) {
        // Seen once actually on screen (_checkSeen), not on arrival —
        // a backgrounded app must not send read receipts.
        requestAnimationFrame(() => { if (this._isCurrent(session)) { this._scrollBottomSettling(); this._scheduleSeenCheck(); } });
      } else {
        requestAnimationFrame(() => { if (this._isCurrent(session)) { this._scrollBottomSettling(); if (anyOut) this._scheduleSeenCheck(); } });
        this.markReadSoon(chatId);
      }
    } else if (incoming) {
      for (let i = 0; i < incoming; i++) this._bumpGoDown(chatId);
    } else {
      this._renderGoDown(true);
    }
    // Thread mode: re-lock the composer quote to the thread parent after a send.
    if (anyOut && this.thread) {
      const pit = this.msgIndex.get(this.thread.parentId);
      if (pit) this._setReply(pit);
    }
  }

  // Coalesced mark-read for message-arrival paths: the first message in a
  // burst schedules one markseen; later arrivals within the window are free.
  // All callers are same-chat (onIncoming/onMsgsChanged guard chatId), so the
  // captured chatId is the chat the user was actually reading.
  markReadSoon(chatId) {
    if (this._markReadTimer) return;
    const session = this._session;
    const pendingChatId = chatId;
    this._pendingMarkReadChatId = chatId;
    this._markReadTimer = setTimeout(() => {
      this._markReadTimer = null;
      if (pendingChatId == null || !this._isCurrent(session) || this.chat?.id !== pendingChatId) return;
      this.core.markRead(pendingChatId);
    }, this.markReadDebounceMs);
  }

  _flushMarkRead() {
    if (!this._markReadTimer) return;
    clearTimeout(this._markReadTimer);
    this._markReadTimer = null;
    const chatId = this._pendingMarkReadChatId;
    this._pendingMarkReadChatId = null;
    // Timer never fired: the messages were on screen but unmarked — close()
    // also runs before every chat switch, so flush only when still current
    // (an account switch leaves the read state to the next open).
    if (chatId != null && this._isCurrent()) this.core.markRead(chatId);
  }

  onIncoming(chatId, msg) {
    if (!this._isCurrent()) return Promise.resolve();
    rustLog(`chat-view onIncoming chatId=${chatId} current=${this.chat?.id}`);
    if (!this.chat || chatId !== this.chat.id) { this._bumpGoDown(chatId, true); return Promise.resolve(); }
    return this._queueArrival(msg, false);
  }

  // Fallback refresh: the core signals "messages changed" (IncomingMsgBunch
  // carries no ids, and the decorated fast-path may fail). Reload the tail
  // and append only what's actually new, preserving scroll/history paging.
  // Bursts are collapsed: at most one refetch per gap (each is 2+ RPCs, and
  // during an event storm this was the dominant work item), with a single
  // trailing refetch that remembers whether any suppressed call asked for a
  // fresh id rebuild.
  async onMsgsChanged(chatId, { fresh = false } = {}) {
    debugLog(`chat-view onMsgsChanged chatId=${chatId} current=${this.chat?.id} fresh=${fresh}`);
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || (chatId && chatId !== this.chat.id)) return;
    const sinceLast = Date.now() - this._tailRefetchAt;
    if (sinceLast < this.tailRefetchGapMs) {
      const pending = this._pendingTailRefetch || (this._pendingTailRefetch = { fresh: false });
      if (fresh) pending.fresh = true;
      if (!this._tailRefetchTimer) {
        this._tailRefetchTimer = setTimeout(() => {
          this._tailRefetchTimer = null;
          const args = this._pendingTailRefetch;
          this._pendingTailRefetch = null;
          if (args) this.onMsgsChanged(0, args);
        }, this.tailRefetchGapMs - sinceLast);
      }
      return;
    }
    this._tailRefetchAt = Date.now();
    // A partial window must catch up contiguously, not diff an unrelated tail.
    if (this.hasNewer) { await this._loadNewer(); return; }
    const reload = ++session.reload;
    // A live msg-updated during this await is newer than the snapshot.
    // Applying the snapshot anyway puts an older percent back, or wipes the
    // file path the message event just set (the receive card then offers a
    // core download for a numeric Loop id).
    const since = this._eventGen || 0;
    let messages;
    try {
      ({ messages } = await this.core.getMessages(session.chatId, { limit: 40, fresh }));
    } catch { return; }
    if (!this._isCurrent(session) || session.reload !== reload) return;
    const firstLoaded = this._firstMsgItem();
    const newMsgs = messages.filter(m => !this.msgIndex.has(m.id)
      && (!this.hasMore || !firstLoaded || cmpMsgChrono(m, firstLoaded.msg) >= 0));
    // Remote deletions (e.g. another member asked for a message to be
    // removed) arrive as MsgsChanged without message ids. Anything inside
    // the refetched tail window that vanished from the id list is gone from
    // the chat — drop those rows so the open view reflects it.
    let deleted = [];
    if (messages.length) {
      const tailFirst = messages[0];
      const tailIds = new Set(messages.map(m => m.id));
      for (const it of this.items) {
        if (it.type === "msg" && cmpMsgChrono(it.msg, tailFirst) >= 0 && !tailIds.has(it.msg.id)) deleted.push(it.msg.id);
      }
      if (deleted.length) this.onMsgsDeleted(this.chat.id, deleted);
    }
    // A media message that finished downloading keeps its id, so the "new"
    // filter above skips it. Re-render rows in place when the download state
    // or view type changed (e.g. a video Pre-Message placeholder becoming a
    // playable player once its Post-Message arrives) — or when the delivery
    // state changed, so a MsgDelivered/MsgRead event that the transport
    // dropped self-heals here instead of leaving a stuck sending spinner.
    let updated = 0;
    for (const m of messages) {
      if ((this._eventAt?.get(m.id) || 0) > since) continue;
      const item = this.msgIndex.get(m.id);
      // A tail refetch that copied the row before the latest progress event
      // must not walk the bar backwards, or swap it for an empty-path card.
      const live = item?.msg?.transfer;
      if (live && !live.failed && !live.packing) {
        if (!m.transfer && !m.filePath) continue;
        if (m.transfer && !m.transfer.failed && (m.transfer.pct || 0) < (live.pct || 0)) continue;
      }
      if (item?.msg && item.msg !== m
        && this._rowSignature(item.msg) !== this._rowSignature(this._withReplies(m))) {
        this.onMsgUpdated(this.chat.id, m);
        updated++;
      }
    }
    // Loud when something actually changed (a non-zero here means rows were
    // appended/rebuilt — the signal for rerender-loop debugging); silent churn
    // stays behind the debug flag.
    if (newMsgs.length || updated) rustLog(`chat-view onMsgsChanged found ${newMsgs.length} new, ${updated} updated messages`);
    else debugLog(`chat-view onMsgsChanged found 0 new, 0 updated messages`);
    // Gap fill (Refs #836): the diff page above covers only the newest
    // `limit` messages. A sync burst bigger than that outruns the page —
    // while a chat is still downloading history the core already holds
    // messages between the loaded window and the fetched tail. Appending
    // just the page would glue the newest messages on across a silent
    // hole: rows between the window and the tail surface only on reopen.
    // Invariant: `items` is always a contiguous segment of the core's id
    // list, so the diff page must CONNECT to the window (overlap it) —
    // otherwise page forward from the seam (id-list order, so the fill
    // lands in the core's canonical (timestamp, id) order) until it joins.
    const seam = this._lastMsgItem();
    const joined = () => !messages.length || messages.some(m => this.msgIndex.has(m.id));
    if (!newMsgs.length && joined()) return;
    if (!joined()) {
      let filledAny = false;
      let seamId = seam?.msg?.id ?? null;
      for (let i = 0; i < 3 && seamId != null && !joined(); i++) {
        let fill;
        try {
          fill = await this.core.getMessages(session.chatId, { afterId: seamId, limit: 40 });
        } catch { break; }
        if (!this._isCurrent(session) || session.reload !== reload) return;
        const fillNew = fill.messages.filter(m => !this.msgIndex.has(m.id));
        if (fillNew.length) {
          this._insertItems(this._annotateMessages(fillNew, this._lastMsgItem()?.dayKey ?? null));
          filledAny = true;
          seamId = fillNew[fillNew.length - 1].id;
        }
        if (!fill.hasNewer) break;
      }
      if (!joined()) {
        if (filledAny) this._setVsItems();
        // The burst outran the per-event budget. Never append the diff
        // page across the hole. A user parked at the bottom is watching
        // the sync — give them the rebuilt tail (one page, contiguous by
        // construction). A reader scrolled up keeps a contiguous prefix
        // and gets the go-down machinery, which pages forward from the
        // seam in order until it reaches the tail. Badge count is
        // approximate (one bump per event, not per skipped row).
        if (this._nearBottom()) {
          this._reloadTail(session).then(ok => { if (ok) this._scrollBottomSettling(); }).catch(() => {});
        } else {
          this.hasNewer = true;
          this._bumpGoDown(this.chat.id);
        }
        return;
      }
    }
    const tailNew = newMsgs.filter(m => !this.msgIndex.has(m.id));
    if (tailNew.length) {
      this._mergeChronoMessages(tailNew);
    }
    this._setVsItems();
    if (this._nearBottom()) {
      if (this._tracked) {
        requestAnimationFrame(() => { if (this._isCurrent(session)) { this._scrollBottomSettling(); this._scheduleSeenCheck(); } });
      } else {
        requestAnimationFrame(() => { if (this._isCurrent(session)) this._scrollBottomSettling(); });
        this.markReadSoon(this.chat.id);
      }
    } else {
      this._bumpGoDown(this.chat.id);
    }
  }

  // Live tail polling while a chat is open — a safety net for new messages
  // when core events are delayed or dropped by the transport. Realtime
  // delivery is event-driven; this only bounds the worst-case delay, so it
  // can run slowly. Each tick refetches the tail (2 RPCs + a full remap of 40
  // messages) — at the old 2s cadence that alone was a multi-GB/day
  // allocation churn in the WebView.
  startLive() {
    this.stopLive();
    const session = this._session;
    debugLog(`chat-view startLive chat=${this.chat?.id}`);
    this._liveTicks = 0;
    this._syncStuckRelay();
    this._liveTimer = setInterval(() => {
      if (this._isCurrent(session) && this.chat && !document.hidden) {
        // Regular ticks reuse the incrementally maintained id cache — the
        // tail refetch stays O(40) instead of refetching every message id
        // in the chat every 20s. Every 5th tick (~100s) rebuilds the ids
        // to self-heal events dropped by the transport.
        const fresh = this._liveTicks % 5 === 4;
        this._liveTicks++;
        this.onMsgsChanged(0, { fresh });
      }
    }, 20000);
  }

  stopLive() {
    if (this._liveTimer) { clearInterval(this._liveTimer); this._liveTimer = null; }
  }

  onMsgState(chatId, msgId, state) {
    if (!this._isCurrent() || !this.chat || chatId !== this.chat.id) return;
    const item = this.msgIndex.get(msgId);
    if (item) item.msg.state = state;
    const row = this.listEl.querySelector(`[data-msgid="${msgId}"]`);
    const ticks = row?.querySelector(".msg-meta .ticks-slot");
    if (ticks) ticks.innerHTML = ticksSvg(state, "ticks");
    this._syncFail(row, msgId, state);
    this._syncStuckRelay();
  }

  // #392 cut down to a button: hidden until an own send in this chat has
  // been pending for 20s, then the same dialog as the failed bubble.
  // #856: also hidden while the platform reports no network at all
  // (navigator.onLine in the webview — web, desktop, and PWA alike). The
  // core's get_connectivity cannot be the gate: relays refusing and no
  // network both land near 1000, and relays refusing is exactly when
  // picking another relay helps. Unknown (onLine undefined) keeps it; the
  // 1s _stuckTimer below picks the flips up.
  _syncStuckRelay() {
    const btn = document.getElementById("btn-other-relay");
    if (!btn) return;
    const open = this.chat && !this.chat.isP2p;
    const stuck = open ? stuckOutgoing(this.items, Date.now()) : null;
    this._stuckMsg = stuck;
    const online = navigator.onLine !== false;
    btn.hidden = !stuck || !online;
  }

  // Failed outgoing rows carry a red reason badge in the meta row + a
  // retry/remove pair left of the bubble (see _renderMsgItem); live state
  // transitions get them from here.
  _syncFail(row, msgId, state) {
    if (!row) return;
    let badge = row.querySelector(".msg-fail-badge");
    let actions = row.querySelector(".msg-fail-actions");
    if (state !== "failed") { badge?.remove(); actions?.remove(); return; }
    const m = this.msgIndex.get(msgId)?.msg;
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "msg-fail-badge";
      badge.title = m?.error || t("Not sent");
      badge.textContent = failReason(m?.error);
      row.querySelector(".msg-meta")?.after(badge);
    }
    if (!actions) {
      actions = document.createElement("div");
      actions.className = "msg-fail-actions";
      actions.innerHTML = failActionButtons(this.chat);
      row.querySelector(".bubble")?.before(actions);
    }
  }

  // Retry a failed outgoing message: the core flips it back to OutPending,
  // re-queues it, and the usual MsgDelivered/MsgFailed events take over.
  // Issue #13: writing from an archived chat unarchives it (official-client
  // behavior). All sends route through here so none of them misses it.
  async _sendArchivedAware(chatId, data) {
    const session = this._session;
    const msg = await this.core.sendMessage(chatId, data);
    // Chat ids are per profile: after an account switch the same numeric id
    // is another profile's chat — only unarchive in the session that sent.
    if (this._isCurrent(session) && this.chat && this.chat.id === chatId && this.chat.archived) {
      try {
        await this.core.setChatFlags(chatId, { archived: false });
        this.chat.archived = false;
        this.onChatsChanged?.();
      } catch { /* core refused — keep the flag as is */ }
    }
    return msg;
  }

  async _resendMessage(m) {
    try {
      await this.core.resendMessage(m.id);
      this.onMsgState(m.chatId, m.id, "pending");
    } catch (err) {
      errToast(t("Resend failed: {why}", { why: err?.message || err }));
      diagnosticsSink.append("error", `resend ${m.id}: ${err?.message || err}`);
    }
  }

  // #394: pick another relay. Empty addr is the core's next candidate.
  // The composer button (#392) opens this same dialog for a send that has
  // been pending for 20s. The always-on tray is not this surface.
  async _retryOtherRelay(m) {
    const session = this._session;
    if (!this._isCurrent(session)) return;
    try {
      const strict = await this.core.getConfig("ui.velta.send_strict");
      if (!this._isCurrent(session)) return;
      if (String(strict || "").trim() === "1") {
        toast(t("Only the pinned relay can send."));
        return;
      }
      const [transports, states] = await Promise.all([
        this.core.listTransports(),
        this.core.listTransportStates().catch(() => []),
      ]);
      if (!this._isCurrent(session)) return;
      const choices = otherRelayChoices(transports, states, m.sentVia);
      if (!choices.length) {
        toast(t("No other relay is available."));
        return;
      }
      const body = document.createElement("div");
      body.className = "relay-retry-list";
      if (m.sentVia) {
        const hint = document.createElement("p");
        hint.className = "relay-retry-hint";
        hint.textContent = t("Failed via {addr}", { addr: m.sentVia });
        body.append(hint);
      }
      const pin = document.createElement("p");
      pin.className = "relay-retry-hint";
      pin.textContent = t("New messages also go out through the relay you pick.");
      body.append(pin);
      const modal = showModal({ title: "Retry with another relay", body, compact: true });
      const add = (label, addr) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.addEventListener("click", () => {
          modal.close();
          if (!this._isCurrent(session)) return;
          this._resendVia(m, addr);
        });
        body.append(button);
      };
      add(t("Next relay"), "");
      for (const addr of choices) add(addr, addr);
    } catch (err) {
      if (!this._isCurrent(session)) return;
      errToast(t("Resend failed: {why}", { why: err?.message || err }));
    }
  }

  async _resendVia(m, addr) {
    try {
      await this.core.resendMessageVia(m.id, addr);
      this.onMsgState(m.chatId, m.id, "pending");
    } catch (err) {
      errToast(t("Resend failed: {why}", { why: err?.message || err }));
    }
  }

  // Remove a failed outgoing message. forAll: TRUE — the failure state on our
  // side doesn't guarantee non-delivery (an oversized-media send can still
  // reach the recipient, core retries / partial delivery), so a local-only
  // delete leaves the message alive on their client. It's our own message;
  // the deletion request propagates like any other "delete for everyone".
  async _deleteFailed(m) {
    const session = this._session;
    if (!this._isCurrent(session)) return;
    if (!(await confirmModal(t("Remove message"), t("Delete this message for everyone?")))) return;
    if (!this._isCurrent(session)) return;
    this._holdDelete(session, [m.id], true);
  }

  async _lcRetryTransfer(m, memberId = null) {
    try {
      await lcRetryTransfer(m.chatId, m.id, memberId);
      toast(t("Retrying…"));
    } catch (err) {
      errToast(t("Retry failed: {why}", { why: err?.message || err }));
    }
  }

  _rowSignature(m) {
    const t = m.transfer;
    return JSON.stringify([
      m.viewtype, m.downloadState, m.text, m.state, m.edited, m.starred,
      m.reactions, m.filePath, m.fileName, m.duration, m.fwdFrom, m.quote, m.error,
      m.originalMsgId, t?.pct, t?.failed, !!t?.packing, t?.dir || "", t?.bps || 0, !!t?.cancelled, t?.members || 0,
      m.replies || 0,
      // @mention chips depend on the member list (names + codes).
      m.text?.includes("@") ? this._mentionKey || "" : "",
    ]);
  }

  // Reactions sit at index 6 of _rowSignature. A reaction must not rebuild
  // the row: that reloads images and restarts video (#33).
  // Percent and speed are indexes 14 and 18. Those tick every couple of
  // percent and about once a second; rebuilding the row blinks the card.
  _onlyReactionsChanged(prev, next) {
    let reactionsDiffer = false;
    const a = JSON.parse(this._rowSignature(prev));
    const b = JSON.parse(this._rowSignature(next));
    for (let i = 0; i < a.length; i++) {
      const same = JSON.stringify(a[i]) === JSON.stringify(b[i]);
      if (i === 6) reactionsDiffer = !same;
      else if (!same) return false;
    }
    return reactionsDiffer;
  }

  // Swap the chip row in place. Returns false when the row has no bubble,
  // so the caller falls back to a full rebuild.
  _patchReactions(row, reactions) {
    const bubble = row.querySelector?.(".bubble");
    if (!bubble) return false;
    let box = bubble.querySelector(".msg-reactions");
    if (!reactions?.length) {
      box?.remove();
      return true;
    }
    if (!box) {
      box = document.createElement("div");
      box.className = "msg-reactions";
      const track = bubble.querySelector(".msg-hover-reply-track");
      if (track) bubble.insertBefore(box, track);
      else bubble.appendChild(box);
    }
    box.innerHTML = reactionChipsHtml(reactions);
    return true;
  }

  _onlyTransferProgressChanged(prev, next) {
    const live = m => m?.transfer && !m.transfer.failed && !m.transfer.packing;
    if (!live(prev) || !live(next)) return false;
    if ((prev.transfer.dir || "") !== (next.transfer.dir || "")) return false;
    const a = JSON.parse(this._rowSignature(prev));
    const b = JSON.parse(this._rowSignature(next));
    let moved = false;
    for (let i = 0; i < a.length; i++) {
      const same = JSON.stringify(a[i]) === JSON.stringify(b[i]);
      if (i === 14 || i === 18) { if (!same) moved = true; }
      else if (!same) return false;
    }
    return moved;
  }

  // The bar and the percent line only. A missing bar means the card shape
  // changed (spinner, failure, finished file) and the caller rebuilds.
  _patchTransfer(row, transfer) {
    const bar = row.querySelector?.(".mfp-bar");
    const pctEl = row.querySelector?.(".mfp-pct");
    const spans = pctEl?.querySelectorAll?.("span");
    if (!bar || !spans || spans.length < 2) return false;
    const pct = Math.max(0, Math.min(100, transfer.pct || 0));
    const status = transfer.dir === "recv" ? t("Receiving…") : t("Sending…");
    const speed = transfer.bps > 0 ? ` · ${formatBytes(transfer.bps)}/s` : "";
    bar.value = pct;
    bar.setAttribute?.("value", String(pct));
    bar.setAttribute?.("aria-label", status);
    bar.textContent = `${pct}%`;
    spans[0].textContent = status;
    spans[1].textContent = `${pct}%${speed}`;
    return true;
  }

  // Report which render-relevant fields flip-flopped between polls — this is
  // how we catch data that alternates between fetches and loops re-renders.
  _logSignatureDiff(key, a, b) {
    try {
      const fa = JSON.parse(a), fb = JSON.parse(b);
      // Same order as _rowSignature.
      const names = ["viewtype","downloadState","text","state","edited","starred","reactions","filePath","fileName","duration","fwdFrom","quote","error","originalMsgId","transferPct","transferFailed","transferPacking","transferDir","transferBps","transferCancelled","transferMembers","replies","mentions"];
      const diffs = [];
      for (let i = 0; i < names.length; i++) {
        if (JSON.stringify(fa[i]) !== JSON.stringify(fb[i])) {
          diffs.push(`${names[i]}: ${JSON.stringify(fa[i])} -> ${JSON.stringify(fb[i])}`);
        }
      }
      // Expected one-off rebuilds (reply count, mention names, transfer
      // progress) and identical signatures are not news: log only a real
      // content flip — that is what this line exists to catch.
      const benign = /^(replies|mentions|transferPct|transferFailed|transferPacking|transferDir|transferBps|transferCancelled|transferMembers): /;
      const real = diffs.filter(d => !benign.test(d));
      if (real.length) diagnosticsSink.append("warning", `row ${key} rebuilt: ${real.join("; ")}`);
      else debugLog(`row ${key} rebuilt: ${diffs.join("; ") || "no field diff"}`);
    } catch (e) {
      diagnosticsSink.append("warning", `row ${key} rebuilt (diff failed: ${e})`);
    }
  }

  onMsgUpdated(chatId, msg) {
    if (!this._isCurrent() || !this.chat || chatId !== this.chat.id) return;
    this._eventGen = (this._eventGen || 0) + 1;
    (this._eventAt ??= new Map()).set(msg.id, this._eventGen);
    const queued = this._arrivals?.list?.find(e => e.msg?.id === msg.id);
    if (queued && !this.msgIndex.has(msg.id)) { queued.msg = msg; return; }
    const item = this.msgIndex.get(msg.id);
    // FileBegin is a new id. msgs-changed would insert it on the next 2s
    // refetch; a live card has to land now. Mail updates have no transfer.
    if (!item) {
      if (msg.transfer) { this._queueArrival(msg, msg.from === 1); this.flushArrivals(); }
      return;
    }
    msg = this._withReplies(msg); // refetched copies carry no reply count
    const sig = this._rowSignature(msg);
    const prevSig = this._rowSigCache.get(item.key);
    if (item.msg && prevSig === sig) {
      item.msg = msg; // data-only change — keep the rendered row untouched
      return;
    }
    // Reaction-only: patch the chips. A full replace reloads images and
    // restarts video (#33). No bubble (or nothing rendered yet) falls through.
    if (item.msg && prevSig !== undefined && this._onlyReactionsChanged(item.msg, msg)) {
      const live = this.listEl.querySelector(`[data-msgid="${msg.id}"]`);
      const cached = this._rowCache.get(item.key);
      const targets = [...new Set([live, cached].filter(Boolean))];
      if (targets.length && targets.every(el => this._patchReactions(el, msg.reactions))) {
        item.msg = msg;
        if (live) this._rowCache.set(item.key, live);
        this._rowSigCache.set(item.key, sig);
        if (live) this.vs?.onItemHeightDidChange?.(item);
        return;
      }
    }
    // Percent and speed only: write the bar in place. No height notify —
    // the line is one nowrap row, and a rebuild restarts video and images.
    if (item.msg && prevSig !== undefined && this._onlyTransferProgressChanged(item.msg, msg)) {
      const live = this.listEl.querySelector(`[data-msgid="${msg.id}"]`);
      const cached = this._rowCache.get(item.key);
      const targets = [...new Set([live, cached].filter(Boolean))];
      if (targets.every(el => this._patchTransfer(el, msg.transfer))) {
        item.msg = msg;
        if (live) this._rowCache.set(item.key, live);
        this._rowSigCache.set(item.key, sig);
        return;
      }
    }
    if (item.msg && prevSig !== undefined) {
      this._logSignatureDiff(item.key, prevSig, sig);
    }
    item.msg = msg;
    const row = this.listEl.querySelector(`[data-msgid="${msg.id}"]`);
    if (row) {
      const fresh = this._buildItem(item);
      row.replaceWith(fresh);
      this._rowCache.set(item.key, fresh);
      this._rowSigCache.set(item.key, sig);
      // After the swap: the scroller measures the list child. Before it, the
      // cache kept the old height and the next scroll redid layout.
      this.vs?.onItemHeightDidChange?.(item);
    } else {
      // Not mounted: drop the stale cached row so the scroller rebuilds it
      // from the updated item on next mount, and record the new signature.
      // Deleting the signature instead made every duplicate event take this
      // full "changed" path again (and re-fire onItemHeightDidChange for an
      // unmounted item, which the scroller warns about) — one duplicate fed
      // the next forever during event storms.
      this._rowCache.delete(item.key);
      this._rowSigCache.set(item.key, sig);
    }
  }

  onMsgsDeleted(chatId, ids) {
    this._releaseHolds(ids);
    // Our own committed deletes stay as compact tombstones until reopen.
    const deletedIds = new Set(ids.filter(id => !this._tombstones.has(id)));
    if (!deletedIds.size) return;
    if (!this._isCurrent() || !this.chat || chatId !== this.chat.id) return;
    this.items = this.items.filter(it => !(it.type === "msg" && deletedIds.has(it.msg.id)));
    for (const id of deletedIds) {
      this.msgIndex.delete(id);
      this._unreadIds.delete(id);
      this._rowCache.delete("m" + id);
      this._rowSigCache.delete("m" + id);
    }
    this._recountReplies(); // a deleted reply must drop off the counter
    if (this.thread) {
      if (deletedIds.has(this.thread.parentId)) this._closeThread();
      else {
        for (const id of deletedIds) this.threadReplies.querySelector(`[data-msgid="${id}"]`)?.remove();
        this._updateThreadCount();
      }
    }
  }

  /* ================= items & day chips ================= */

  _rebuildItems(messages) {
    this.items = [];
    this.msgIndex.clear();
    this._unreadIds.clear();
    this._replyCounts = new Map(); // the store restarts — counts recount via _annotateMessages
    this._insertItems(this._annotateMessages(messages));
    this._scheduleCoreReplyRefresh();
  }

  // Effective reply count for a parent. Core counts cover the whole chat
  // (parent and replies need not be loaded); the loaded-window count tops it
  // up for replies the core has not indexed yet (a reply that just landed
  // before the debounced core refresh). Without the core: window counts,
  // only when no older page is missing (they would under-count).
  _replyCountFor(id) {
    const w = this._replyCounts.get(id)?.count || 0;
    if (this._coreReplies) return Math.max(this._coreReplyCounts.get(id) || 0, w);
    return this.hasMore ? 0 : w;
  }

  // Stamp the effective count on a message object (row signature input), so
  // refetched copies (no `replies` field) do not look changed and rebuild.
  _withReplies(msg) {
    const c = this._replyCountFor(msg.id);
    return msg.replies === c ? msg : { ...msg, replies: c };
  }

  _restampReplies() {
    for (const item of this.items) {
      if (item.type !== "msg") continue;
      const c = this._replyCountFor(item.msg.id);
      if ((item.msg.replies || 0) !== c && this.chat?.id != null) {
        this.onMsgUpdated(this.chat.id, { ...item.msg, replies: c });
      } else {
        item.msg.replies = c;
      }
    }
  }

  // Full recount after deletions (incremental counting lives in
  // _annotateMessages; deletion removes messages from the store directly).
  // Scans this.items only — must NOT re-annotate, or msgIndex entries would
  // be replaced by fresh wrappers and the menu's live-item check would break.
  _recountReplies() {
    const counts = new Map();
    for (const item of this.items) {
      if (item.type !== "msg") continue;
      const qid = Number(item.msg.quote?.id || 0);
      if (!qid) continue;
      const cur = counts.get(qid);
      if (!cur || item.msg.ts >= cur.newestTs) {
        counts.set(qid, { count: (cur?.count || 0) + 1, newestId: item.msg.id, newestTs: item.msg.ts });
      } else {
        cur.count += 1;
      }
    }
    this._replyCounts = counts;
    this._restampReplies();
  }

  // Core-backed counts (Velta #14 patch): exact for every chat, no hasMore
  // guard. Debounced — bursts of inserts must not spam the RPC.
  _scheduleCoreReplyRefresh() {
    if (typeof this.core.getReplyCounts !== "function") return;
    clearTimeout(this._coreReplyTimer);
    this._coreReplyTimer = setTimeout(() => { this._refreshCoreReplyCounts(); }, 300);
  }

  // One query at a time (#249): each call holds one of the core's three DB
  // connections, so stacking them on every new message starved the account.
  // A refresh asked for while one runs is folded into a single rerun.
  async _refreshCoreReplyCounts() {
    if (this._coreReplyInFlight) { this._coreReplyAgain = true; return; }
    this._coreReplyInFlight = true;
    try {
      do {
        this._coreReplyAgain = false;
        await this._refreshCoreReplyCountsOnce();
      } while (this._coreReplyAgain);
    } finally {
      this._coreReplyInFlight = false;
    }
  }

  async _refreshCoreReplyCountsOnce() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    let counts = null;
    try { counts = await this.core.getReplyCounts(this.chat.id); } catch { return; }
    if (!counts || !this._isCurrent(session)) return;
    this._coreReplies = true;
    this._coreReplyCounts = new Map(Object.entries(counts).map(([id, n]) => [Number(id), Number(n) || 0]));
    this._restampReplies();
  }

  // "Show replies" (context menu or the round side button): opens the
  // thread panel — a bottom sheet with the parent on top and the replies
  // beneath; the composer stays visible and locked to the thread.
  async _showReplies(m) {
    await this._openThread(m);
  }

  async _openThread(m, opener = null) {
    const parentId = m.id;
    if (this.thread?.parentId !== parentId) {
      const active = opener || document.activeElement;
      this._threadReturnFocus = active && active !== document.body ? active : null;
    }
    this.thread = { parentId };
    this.threadPanel.hidden = false;
    syncChatViewState();
    this._renderThreadPanel();
    // Android BACK returns to the chat: the sheet rides a history entry
    // (same contract as modals — showModal in ui.js). LIFO with modal
    // entries for free: a modal opened over the sheet pops first.
    this._onThreadPop = () => {
      if (history.state?.velta !== "thread") this._closeThread({ fromPop: true });
    };
    if (history.state?.velta !== "thread") history.pushState({ velta: "thread" }, "");
    window.addEventListener("popstate", this._onThreadPop);
    // The chat's head buttons are covered by the sheet — hide them so the
    // header reads as context only. Selection mode owns the same toggle;
    // don't fight it.
    const headActions = document.getElementById("chat-head-actions");
    if (!this.selection?.size && headActions) headActions.style.visibility = "hidden";
    // Composer lock: while the thread is open every send quotes the parent
    // (re-locked after each send in appendOutgoing).
    const pit = this.msgIndex.get(parentId) || { type: "msg", key: "m" + parentId, msg: m };
    this._setReply(pit);
    this.threadPanel.querySelector(".thread-close")?.focus?.();
    this._threadScrollEnd();
    // Exact reply ids from the #14 core RPC when available; without it the
    // panel keeps the loaded-window replies it was rendered with.
    if (typeof this.core.getReplyIds === "function") {
      try {
        const ids = (await this.core.getReplyIds(this.chat.id, parentId)) || [];
        if (!this._isCurrent() || this.thread?.parentId !== parentId) return;
        for (const id of ids) {
          if (this._threadRendered.has(id)) continue;
          const r = await this.core.getMessage(id).catch(() => null);
          if (!r || !this._isCurrent() || this.thread?.parentId !== parentId) return;
          this._appendThreadRow({ type: "msg", key: "m" + id, msg: r });
        }
      } catch { /* panel keeps the loaded-window replies */ }
      this._updateThreadCount();
      this._threadScrollEnd();
    }
  }

  _threadScrollEnd() {
    const body = this.threadPanel.querySelector(".thread-body");
    if (body) body.scrollTop = body.scrollHeight;
  }

  _appendThreadRow(item) {
    this.threadReplies.appendChild(this._renderMsgItem(item, { inThread: true }));
    this._threadRendered.add(item.msg.id);
  }

  _renderThreadPanel() {
    const panel = this.threadPanel;
    panel.innerHTML = "";
    const parentItem = this.msgIndex.get(this.thread.parentId);
    const head = document.createElement("header");
    head.className = "thread-head";
    const titles = document.createElement("div");
    titles.className = "thread-titles";
    const title = document.createElement("h2");
    title.id = "thread-title";
    title.className = "thread-title";
    title.textContent = t("Thread") + " ";
    const count = document.createElement("span");
    count.className = "thread-count";
    title.appendChild(count);
    const orig = document.createElement("div");
    orig.className = "thread-orig";
    const pm = parentItem?.msg;
    orig.textContent = pm ? `${pm.fromContact?.name || ""}${pm.fromContact?.name ? ": " : ""}${(xferVisibleText(pm.text || "") || pm.fileName || "").split("\n")[0]}` : "";
    titles.append(title, orig);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-btn thread-close";
    // "Back", not "close": the sheet is a layer over the chat, not a dialog.
    close.setAttribute("aria-label", t("Back to chat"));
    close.title = t("Back to chat");
    close.innerHTML = ICON.chevronLeft;
    close.addEventListener("click", () => this._closeThread());
    head.append(titles, close);
    panel.appendChild(head);
    const body = document.createElement("div");
    body.className = "thread-body";
    panel.appendChild(body);
    if (parentItem) body.appendChild(this._renderMsgItem(parentItem, { inThread: true }));
    const sep = document.createElement("div");
    sep.className = "thread-sep";
    body.appendChild(sep);
    this.threadReplies = document.createElement("div");
    this.threadReplies.className = "thread-replies";
    body.appendChild(this.threadReplies);
    this._threadRendered = new Set([this.thread.parentId]);
    // replies currently in the loaded window; the core fetch tops it up
    for (const item of this.items) {
      if (item.type === "msg" && Number(item.msg.quote?.id || 0) === this.thread.parentId && !this._threadRendered.has(item.msg.id)) {
        this._threadRendered.add(item.msg.id);
        this.threadReplies.appendChild(this._renderMsgItem(item, { inThread: true }));
      }
    }
    this._updateThreadCount();
  }

  _updateThreadCount() {
    const n = this.threadReplies.children.length;
    const el = this.threadPanel.querySelector(".thread-count");
    if (el) el.textContent = "· " + (n === 1 ? t("1 reply") : t("{n} replies", { n }));
  }

  _closeThread({ fromPop = false } = {}) {
    const parentId = this.thread?.parentId;
    this.thread = null;
    this.replyTo = null;
    this.replyFragment = null;
    this._renderReplyPreview();
    this.threadPanel.hidden = true;
    syncChatViewState();
    this.threadPanel.innerHTML = "";
    // Consume the sheet's history entry — unless the BACK that fired this
    // close already popped it (fromPop).
    if (this._onThreadPop) {
      window.removeEventListener("popstate", this._onThreadPop);
      this._onThreadPop = null;
      if (!fromPop && history.state?.velta === "thread") history.back();
    }
    const headActions = document.getElementById("chat-head-actions");
    if (!this.selection?.size && headActions) headActions.style.visibility = "";
    // Focus returns to the opener (side button / bubble); when the row was
    // re-rendered meanwhile, to the parent's side button or bubble.
    // The sheet shrank the history, so the virtual scroller may have
    // unmounted the parent row; it re-mounts after the resize settles.
    const opener = this._threadReturnFocus;
    this._threadReturnFocus = null;
    const refocus = () => {
      let back = opener?.isConnected ? opener : null;
      if (!back && parentId != null) {
        const row = this.listEl.querySelector?.(`[data-msgid="${parentId}"]`);
        back = row?.querySelector(".msg-thread-btn") || null;
      }
      back?.focus?.({ preventScroll: true });
      return !!back;
    };
    if (!refocus()) setTimeout(() => {
      if (refocus() || parentId == null || !this._isCurrent()) return;
      this._jumpToMessage(parentId); // brings the parent back, then focus its button
      setTimeout(refocus, 600);
    }, 120);
  }

  // Day chips ride INSIDE the first message row of each day (dayFirst flag)
  // instead of being separate list items: the virtual scroller's diff needs
  // the entire previous items array to appear contiguously after a prepend,
  // and separator items broke that on every day-crossing batch (key
  // collisions with existing separators, seam removals) — the failed diff
  // forced a full relayout with estimated heights and no scroll restoration,
  // i.e. the scroll jumps when paging up through long histories.
  // The "Unread messages" line and the read marker ride inside their rows
  // the same way (unreadFirst / readMarker flags) — both can appear in any
  // page, including prepended ones, without breaking the prefix rule.
  _annotateMessages(messages, prevDayKey = null) {
    const out = [];
    let lastDay = prevDayKey;
    for (const m of messages) {
      const dayKey = new Date(m.ts).toDateString();
      const item = {
        type: "msg", key: "m" + m.id, msg: m, dayKey, dayFirst: dayKey !== lastDay,
        unreadFirst: m.id === this._firstUnreadId,
        readMarker: m.id === this.readMarkerId,
      };
      this.msgIndex.set(m.id, item);
      item.msg = this._withReplies(m);
      if (m.unread) this._unreadIds.add(m.id);
      const qid = Number(m.quote?.id || 0);
      if (qid) {
        const cur = this._replyCounts.get(qid);
        const count = (cur?.count || 0) + 1;
        const newestTs = !cur || m.ts >= cur.newestTs ? m.ts : cur.newestTs;
        const newestId = !cur || m.ts >= cur.newestTs ? m.id : cur.newestId;
        this._replyCounts.set(qid, { count, newestId, newestTs });
        // Stamp the count on the parent message and refresh just that row:
        // the keyed scroller ignores reference swaps, so a row-level update
        // is the only way the chip appears without a full rebuild.
        const pit = this.msgIndex.get(qid);
        const eff = this._replyCountFor(qid);
        if (pit?.type === "msg" && this.chat?.id != null && (pit.msg.replies || 0) !== eff) {
          this.onMsgUpdated(this.chat.id, { ...pit.msg, replies: eff });
        }
      }
      out.push(item);
      lastDay = dayKey;
    }
    return out;
  }

  _insertItems(newItems) {
    if (newItems.length && newItems[0]._prepend) {
      this.items = [...newItems.map(i => (delete i._prepend, i)), ...this.items];
    } else {
      this.items = [...this.items, ...newItems];
    }
    this._scheduleCoreReplyRefresh(); // new messages change reply counts
    // Thread panel: live-append replies to the open thread.
    if (this.thread && !this.threadPanel.hidden) {
      for (const item of newItems) {
        if (item.type !== "msg" || this._threadRendered.has(item.msg.id)) continue;
        if (Number(item.msg.quote?.id || 0) !== this.thread.parentId) continue;
        this._appendThreadRow(item);
        this._updateThreadCount();
        this._threadScrollEnd();
      }
    }
  }

  _setVsItems(opts) {
    this.vs?.setItems(this.items, opts);
  }

  // Day-chip continuation reads the last MESSAGE item. A non-message tail
  // item has no dayKey and must not force a spurious chip on the next batch.
  _firstMsgItem() {
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].type === "msg") return this.items[i];
    }
    return null;
  }

  _lastMsgItem() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i].type === "msg") return this.items[i];
    }
    return null;
  }

  // Merge live arrivals into this.items in canonical (ts, id) order.
  // Fast path: every arrival is >= the current tail -> plain append.
  // Backfill path (#479): rows older than the paged window wait for _loadOlder;
  // rows inside the window (or when !hasMore) merge in order and refresh day chips.
  _mergeChronoMessages(messages) {
    const first = this._firstMsgItem();
    const inWindow = (this.hasMore && first)
      ? messages.filter(m => cmpMsgChrono(m, first.msg) >= 0)
      : messages;
    if (!inWindow.length) return [];
    const sorted = inWindow.length > 1 ? [...inWindow].sort(cmpMsgChrono) : inWindow;
    const last = this._lastMsgItem();
    if (!last || cmpMsgChrono(sorted[0], last.msg) >= 0) {
      this._insertItems(this._annotateMessages(sorted, last?.dayKey ?? null));
      return sorted;
    }
    const newItems = this._annotateMessages(sorted, null);
    // Linear merge of two already-ordered sequences instead of concatenating
    // and re-sorting the whole window (O(N) merge, not O(N log N) per late batch).
    const merged = new Array(this.items.length + newItems.length);
    let i = 0, j = 0, k = 0;
    while (i < this.items.length && j < newItems.length) {
      const a = this.items[i], b = newItems[j];
      const takeOld = a.type !== "msg" || (b.type === "msg" && cmpMsgChrono(a.msg, b.msg) <= 0);
      merged[k++] = takeOld ? this.items[i++] : newItems[j++];
    }
    while (i < this.items.length) merged[k++] = this.items[i++];
    while (j < newItems.length) merged[k++] = newItems[j++];
    let lastDay = null;
    for (const it of merged) {
      if (it.type !== "msg") continue;
      const shouldBeFirst = it.dayKey !== lastDay;
      if (it.dayFirst !== shouldBeFirst) {
        it.dayFirst = shouldBeFirst;
        this._rowCache.delete(it.key);
        this._rowSigCache.delete(it.key);
        const mounted = this.listEl.querySelector?.(`[data-msgid="${it.msg.id}"]`);
        if (mounted) {
          const fresh = this._buildItem(it);
          this._rowCache.set(it.key, fresh);
          this._rowSigCache.set(it.key, this._rowSignature(it.msg));
          mounted.replaceWith(fresh);
          this.vs?.onItemHeightDidChange?.(it);
        }
      }
      lastDay = it.dayKey;
    }
    this.items = merged;
    this._scheduleCoreReplyRefresh();
    if (this.thread && !this.threadPanel.hidden) {
      for (const item of newItems) {
        if (item.type !== "msg" || this._threadRendered.has(item.msg.id)) continue;
        if (Number(item.msg.quote?.id || 0) !== this.thread.parentId) continue;
        this._appendThreadRow(item);
        this._updateThreadCount();
        this._threadScrollEnd();
      }
    }
    return sorted;
  }

  // Paging cursor: the oldest message the core still lists. Own deletes
  // stay in the window as tombstones, but the core no longer has them — an
  // unknown beforeId makes pageBounds() fall back to the newest page.
  _oldestListedMsgId() {
    const first = this.items.find(i => i.type === "msg" && !this._tombstones.has(i.msg.id));
    return first?.msg.id ?? null;
  }

  async _loadOlder() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || this.loadingMore || !this.hasMore || !this.items.length) return;
    this.loadingMore = true;
    const beforeId = this._oldestListedMsgId();
    this._loadBar(true); // same history-loading strip as open(); paging up is history loading too
    try {
      const { messages, hasMore } = await this.core.getMessages(session.chatId, { beforeId, limit: 40 });
      if (!this._isCurrent(session)) return;
      this.hasMore = hasMore;
      if (messages.length && !this._prependHistory(messages)) {
        // The page held nothing the window lacks: the same one would come
        // back on every scroll. Older history stays out of reach until the
        // chat is reopened.
        this.hasMore = false;
        diagnosticsSink.append("warning", `paging up added no rows before msg ${beforeId}; older history unreachable until reopen`);
      }
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Couldn't load older messages: ") + (err.message || err));
    } finally {
      this._loadBar(false); // unconditional: an early session-invalid return must not leave the bar on
      if (this._isCurrent(session)) this.loadingMore = false;
    }
  }

  // Pure message prefix prepend — shared by scroll-up paging (_loadOlder)
  // and the fetch-then-jump walk. Prepends must never touch existing items
  // or the scroller's diff (which needs the whole previous array contiguous)
  // fails and forces a relayout-without-scroll-restore (= jump).
  //
  // The page can hold rows the window already shows: the core pages over a
  // cached id list, and a row synced late with an older timestamp sorts
  // before the seam while it sits in the window's tail. A repeated key gives
  // the scroller one row element for two positions — the second insert moves
  // it instead of adding one, the list stays a child short per duplicate and
  // every later setItems throws ("Element with index N was not found in the
  // list of Rendered Item Elements"). Skip rows the window has, like every
  // append path. Returns the number of rows actually prepended; 0 means the
  // page did not connect and the caller must stop paging.
  _prependHistory(messages) {
    const oldFirst = this.items[0];
    const missing = messages.filter(m => !this.msgIndex.has(m.id));
    if (!missing.length) return 0;
    const out = this._annotateMessages(missing, oldFirst?.dayKey ?? null);
    this.items = [...out, ...this.items];
    this._setVsItems({ preserveScrollPositionOnPrependItems: true });
    // The previous first row loses its day chip when the batch ends on the
    // same day — rebuild it so the day isn't labelled twice.
    if (out.length && oldFirst?.type === "msg" && oldFirst.dayFirst
      && out[out.length - 1].dayKey === oldFirst.dayKey) {
      oldFirst.dayFirst = false;
      const fresh = this._buildItem(oldFirst);
      this._rowCache.set(oldFirst.key, fresh);
      this._rowSigCache.set(oldFirst.key, this._rowSignature(oldFirst.msg));
      const mounted = this.listEl.querySelector(`[data-msgid="${oldFirst.msg.id}"]`);
      if (mounted) mounted.replaceWith(fresh);
      this.vs?.onItemHeightDidChange?.(oldFirst);
    }
    return out.length;
  }

  /* ================= virtual scroller ================= */

  _createScroller({ initialScrollPosition } = {}) {
    this.vs = new VirtualScroller(this.listEl, this.items, (item) => this._renderItem(item), {
      getScrollableContainer: () => this.scrollEl,
      getItemId: (item) => item.key,
      updateItemElement: (_node, item, previousItem) => item === previousItem,
      getEstimatedItemHeight: () => 48,
      // Bottom opens: start at the tail instead of mounting window 0 and
      // dragging the pin down (see the _createScroller call in open()).
      ...(initialScrollPosition != null ? { initialScrollPosition } : {}),
      // Default 1 prerenders one viewport of rows (~10 messages) past the
      // visible area; 3 gives ~30 for smoother fast-scroll reach-back.
      getPrerenderMarginRatio: () => 3,
      // Same-turn unmount+remount (setItems) keeps playing. A row still
      // detached after this turn drops its decoder; the LRU keeps the element.
      onItemUnmount: (el) => { queueMicrotask(() => { if (!el?.isConnected) parkMedia(el); }); },
    });
    // Media components (velta-video poster reservation) report row height
    // changes that happened after mount — keep the scroller's math fresh.
    // Delegated: component re-renders swap innerHTML, replacing the inner elements.
    if (!this._rowResizedBound) {
      this._rowResizedBound = true;
      // First hover on a row builds its hover track (Reply + ⋮) lazily via
      // _ensureHoverTrack — freshly rendered rows carry no per-bubble
      // buttons. The same pass measures the track for the reply-gutter
      // narrow-bubble rule: a one-word bubble is narrower than Reply + ⋮,
      // and the track grows left from the right edge, so the hover covers
      // the text. Park it in the gutter only then; a wide bubble keeps the
      // corner (the leftover 10% is not enough for the pill, and the text
      // is still readable).
      this.listEl.addEventListener("pointerover", (e) => {
        const row = e.target?.closest?.(".msg-row");
        if (!row || row.contains(e.relatedTarget)) return;
        const bubble = row.querySelector(".bubble");
        const track = this._ensureHoverTrack(row);
        if (!bubble || !track) return;
        row.classList.toggle("reply-gutter", bubble.clientWidth < track.offsetWidth + 32);
      });
      this.listEl.addEventListener("velta-row-resized", e => {
        const row = e.target?.closest?.(".msg-row");
        const item = row && this.msgIndex.get(Number(row.dataset.msgid));
        if (item) this.vs?.onItemHeightDidChange?.(item);
      });
    }
    // Debug: trace what drives the scroller (re-render loop investigation).
    window.__vs = this.vs;
    // "Element with index N was not found in the list of Rendered Item
    // Elements": the scroller's rendered rows no longer match its items —
    // a list whose keys are not unique (see _prependHistory) leaves the
    // container a child short per duplicate. Keep that known rejection
    // from escaping unhandled; it is prevented, not recovered from, here.
    // The same error also leaves setItems synchronously, which no promise
    // catch can see.
    const self = this;
    const wrap = (name, orig) => function (...args) {
      if (debugLog.enabled) debugLog(`vs.${name} n=${args[0]?.length ?? ""} t=${Date.now() % 100000}`);
      const st = self._openStats;
      if (st && !st.done) {
        if (name === "onItemHeightDidChange") st.heightChanges++;
        else if (name === "setItems" || name === "update" || name === "rerender") st.vsUpdates++;
      }
      const r = orig.apply(this, args);
      if (r && typeof r.catch === "function") {
        r.catch(err => {
          if (String(err?.message || "").includes("was not found in the list of Rendered Item Elements")) {
            debugLog(`vs.${name} desync race swallowed: ${err.message}`);
            return undefined;
          }
          throw err;
        });
      }
      return r;
    };
    for (const name of ["setItems", "onItemHeightDidChange", "update", "renderItem", "rerender", "stop", "start"]) {
      if (typeof this.vs[name] === "function") this.vs[name] = wrap(name, this.vs[name]);
    }
  }

  _renderItem(item) {
    // Reuse already-rendered rows across setItems calls — rebuilding a row
    // recreates its <video>/<audio> element, which resets playback (the
    // "flickering player"). Invalidate the cache entry when content changes.
    const cached = this._rowCache.get(item.key);
    // Flags catch a stale day/unread/marker chip. The signature catches a
    // reaction or edit that landed while this chat was closed (#93).
    const sig = item.type === "msg" ? this._rowCacheSig(item) : null;
    if (cached && cached._veltaFlags === this._itemFlags(item)
        && (sig == null || this._rowSigCache.get(item.key) === sig)) {
      unparkMedia(cached);
      // A Dash card whose fetch finished while the row was recycled repaints
      // BEFORE the scroller measures the mount — the stale "Receiving…"
      // state never shows (#519).
      paintXferIn(cached);
      cached.querySelector?.(".webxdc-widget")?._wxPaint?.();
      this._healCachedImage(cached);
      if (cached.querySelector?.("video")) {
        debugLog(`render: CACHED video row ${item.key} t=${Date.now() % 100000}`);
      }
      return cached;
    }
    const el = this._buildItem(item);
    this._rowCache.set(item.key, el);
    // Record the rendered content's signature so the first onMsgUpdated can
    // compare against it instead of treating "no known signature" as a
    // change (which silently rebuilt the row on every duplicate event).
    if (sig != null) this._rowSigCache.set(item.key, sig);
    return el;
  }

  _holdKey(id) {
    const key = this._deleteByMsg.get(id);
    return key == null ? "" : String(key);
  }

  // Re-run a cached image row's terminal handlers (_imgReveal / _imgFail,
  // parked on the img in _renderMsgItem): a load or error that landed while
  // the chat was not current never applied, and cached reuse alone does not
  // rebind. The handlers re-check alive(), which is true here — the row is
  // rendering back into the current chat.
  _healCachedImage(el) {
    const img = el.querySelector?.(".msg-image")?.querySelector("img");
    if (!img || !img.complete || !img.getAttribute("src")) return;
    if (img.naturalWidth) {
      if (!img.closest(".img-wrap")?.dataset.ready) img._imgReveal?.();
    } else if (!img.dataset.fallback) {
      img._imgFail?.();
    }
  }

  _rowCacheSig(item) {
    const hold = this._holdKey(item.msg.id) || (this._tombstones.has(item.msg.id) ? "t" : "");
    const sig = this._rowSignature(item.msg);
    return hold ? sig + "\n" + hold : sig;
  }

  _itemFlags(item) {
    return `${item.dayFirst ? 1 : 0}${item.unreadFirst ? 1 : 0}${item.readMarker ? 1 : 0}`;
  }

  _buildItem(item) {
    const el = this._renderMsgItem(item);
    el._veltaFlags = this._itemFlags(item);
    return el;
  }

  _unreadSepEl() {
    const el = document.createElement("div");
    el.className = "unread-sep";
    el.textContent = t("Unread messages");
    return el;
  }

  // The manual read marker: a line under the marked message; its button
  // removes the marker.
  _readMarkerEl() {
    const el = document.createElement("div");
    el.className = "read-marker";
    el.innerHTML = `<span>${escapeHtml(t("Read up to here"))}</span><button type="button" class="read-marker-x" title="${escapeHtml(t("Remove read marker"))}" aria-label="${escapeHtml(t("Remove read marker"))}">${CLOSE_SVG}</button>`;
    el.querySelector("button").addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._isCurrent() && this.chat) this._clearReadMarker();
    });
    return el;
  }

  // Join/leave notices: the involved contacts become profile chips
  // (serviceChipsHtml escapes everything and falls back to plain text).
  _chipServiceRow(row, m, alive) {
    const bubble = row.querySelector(".service-msg");
    if (!bubble) return;
    const text = String(m.text || "");
    const full = bubble.textContent || "";
    const at = full.lastIndexOf(text);
    if (!text || at < 0) return;
    const html = serviceChipsHtml(text, m.people);
    if (!html.includes("svc-chip")) return;
    bubble.innerHTML = escapeHtml(full.slice(0, at)) + html + escapeHtml(full.slice(at + text.length));
    bubble.addEventListener("click", e => {
      const chip = e.target?.closest?.(".svc-chip");
      if (!chip || !alive()) return;
      e.stopPropagation();
      const id = Number(chip.dataset.contactId);
      const person = m.people.find(p => p.id === id);
      if (person) avatarProfileOpener?.({ contactId: id, name: person.name });
    });
  }

  // Webxdc info notice (an app's sendUpdate({info})): small app icon in
  // front, tap/Enter opens the parent app instance at the update's href,
  // like Delta Chat.
  _webxdcInfoRow(row, m, alive) {
    const bubble = row.querySelector(".service-msg");
    if (!bubble) return;
    const parentId = Number(m.parentId);
    bubble.classList.add("webxdc-info");
    bubble.setAttribute("role", "button");
    bubble.tabIndex = 0;
    bubble.title = t("Open app");
    const img = document.createElement("img");
    img.className = "webxdc-info-icon";
    img.alt = "";
    img.hidden = true;
    img.addEventListener("error", () => { img.hidden = true; });
    img.addEventListener("load", () => { img.hidden = false; });
    this._webxdcSenderChip(bubble, m, alive);
    bubble.prepend(img);
    const setIcon = info => {
      if (info?.icon && alive()) img.src = appIconUrl(parentId, info.icon);
    };
    const cached = infoFor(parentId);
    if (cached?.name) setIcon(cached);
    else loadInfoWithRetry(parentId, { alive }).then(setIcon).catch(() => {});
    const open = e => {
      if (e.target?.closest?.(".svc-chip, .diag-copy-btn") || !alive()) return;
      e.stopPropagation();
      const name = infoFor(parentId)?.name || "Webxdc app";
      const parent = this.msgIndex?.get(parentId)?.msg;
      this._rememberApp(name, parent?.filePath, parent?.fileName);
      openWebxdc(parentId, name, { href: m.webxdcHref || "", chatId: this.chat?.id });
    };
    bubble.addEventListener("click", open);
    bubble.addEventListener("keydown", e => {
      if (e.target?.closest?.(".svc-chip")) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(e); }
    });
  }

  // #265: the sender as a profile chip ("You" for own). A leading copy of
  // the name in the app's text becomes the chip instead of repeating it.
  _webxdcSenderChip(bubble, m, alive) {
    const s = m.webxdcSender;
    const own = s?.id === 1; // own: a plain "You" chip, there is no self profile to open
    const name = own ? t("You") : String(s?.name || "").trim();
    if (!s || !name) return;
    const text = String(m.text || "");
    const full = bubble.textContent || "";
    const at = full.lastIndexOf(text);
    if (!text || at < 0) return;
    const real = String(s.name || "").trim();
    const lead = !!real && text.startsWith(real) && !/^[\p{L}\p{N}]/u.test(text.slice(real.length));
    const rest = lead ? text.slice(real.length) : " " + text;
    const chip = own ? `<span class="svc-chip is-self">${escapeHtml(name)}</span>` : `<button type="button" class="svc-chip" data-contact-id="${Number(s.id)}" aria-label="${escapeAttr(t("Open profile of {name}", { name }))}">${escapeHtml(name)}</button>`;
    bubble.innerHTML = escapeHtml(full.slice(0, at)) + chip + escapeHtml(rest) + escapeHtml(full.slice(at + text.length));
    bubble.addEventListener("click", e => {
      if (!e.target?.closest?.("button.svc-chip") || !alive()) return;
      e.stopPropagation();
      avatarProfileOpener?.({ contactId: s.id, name });
    });
  }

  _dayChipEl(item) {
    const el = document.createElement("time");
    el.className = "day-chip";
    el.textContent = formatDay(item.msg.ts);
    stampTime(el, item.msg.ts, { day: true });
    return el;
  }

  // Text-only mode (#300): compact placeholder for a covered attachment.
  // The only interactive element is the reveal button (data-act="reveal",
  // handled in the row click delegation) — no download/open/lightbox paths.
  _hiddenCard(m) {
    const kindLabel = { image: t("Photo"), gif: t("Photo"), sticker: t("Sticker"), video: t("Video"),
      audio: t("Audio"), voice: t("Voice message"), webxdc: t("Webxdc app"), file: t("File"), vcard: t("Contact") }[m.viewtype] || t("File");
    const act = m.downloadState === "Done" ? t("Show") : t("Download and show");
    return `<div class="msg-file msg-textonly">
      <div class="file-ico">${ICO.shield}</div>
      <div><div class="file-name">${escapeHtml(m.fileName || kindLabel)}</div><div class="file-size">${escapeHtml(t("Hidden — Text-only mode"))}</div></div>
      <button type="button" class="btn-text" data-act="reveal">${escapeHtml(act)}</button>
    </div>`;
  }

  _renderMsgItem(item, { inThread = false } = {}) {
    const raw = item.msg;
    // #310: attachment-shaped rows without any file metadata are plain text;
    // never invent a hidden/downloadable attachment for them.
    const m = COVERED_VIEWTYPES.has(raw.viewtype) && !hasAttachmentMetadata(raw)
      ? { ...raw, viewtype: "text" } : raw;
    let threadBtn = "";
    const chatId = this.chat.id;
    // Handlers below live on cached rows that survive close()/open() — the
    // build-time session would be stale after any chat switch and silently
    // kill every click (lightbox, avatar profile, context menu, reply pill).
    // Validate at EVENT time instead: current session (account epoch per the
    // isolation contract) AND the row's chat still open. Rows are per-chat
    // (message ids are per-account; the cache is cleared on account change),
    // so this cannot leak actions across chats or accounts.
    const alive = () => this._isCurrent() && this.chat?.id === chatId;
    const liveItem = () => (alive() ? this.msgIndex.get(m.id) : null);
    if (m.kind === "service") {
      // The copy button belongs to the diagnostics chat only (#642): other
      // service rows render without one, and the button is hover-injected
      // (wireDiagCopy), so no row carries it in the DOM.
      const row = diagnosticRow(m, { copy: chatId === DIAGNOSTICS_CHAT_ID });
      if (m.people?.length) this._chipServiceRow(row, m, alive);
      if (isWebxdcInfoMsg(m)) this._webxdcInfoRow(row, m, alive);
      if (!item.dayFirst && !item.unreadFirst && !item.readMarker) {
        row.dataset.msgid = m.id;
        return row;
      }
      const wrap = document.createElement("div");
      wrap.className = "msg-row day-first";
      wrap.dataset.msgid = m.id;
      if (item.dayFirst) wrap.append(this._dayChipEl(item));
      if (item.unreadFirst) wrap.append(this._unreadSepEl());
      wrap.append(row);
      if (item.readMarker) wrap.append(this._readMarkerEl());
      return wrap;
    }
    const out = m.from === 1;
    const showAvatar = !out && (this.chat.kind === "group");
    // Text-only mode (#300): covered media/preview content stays hidden until
    // the user reveals this one item. Computed once per render; isItemRevealed
    // makes a revealed message survive virtual-scroll row reuse.
    const covered = coversMessage(m, this.chat)
      && !isItemRevealed(itemKey(this.core.accountId, m.id));
    // Event-driven inserts (onIncoming) can carry rows before decoration —
    // never let a missing fromContact kill the whole render pass.
    const fc = m.fromContact || { id: m.from, name: t("Unknown"), color: "#888" };
    const row = document.createElement("div");
    row.className = "msg-row" + (out ? " out" : "") + (showAvatar ? " with-avatar" : "") + (m.originalMsgId ? " has-original" : "");
    row.dataset.msgid = m.id;
    if (m.from != null) row.dataset.from = m.from;
    if (this.selection.size) row.classList.add("selectable");
    if (this.selection.has(m.id)) row.classList.add("selected");

    let inner = "";
    // Day chip rides inside the first row of the day (see _annotateMessages).
    if (item.dayFirst) inner += timeTag(m.ts, formatDay(m.ts), { day: true, className: "day-chip" });
    if (item.unreadFirst) inner += `<div class="unread-sep">${escapeHtml(t("Unread messages"))}</div>`;
    if (this.selection.size) {
      inner += `<input type="checkbox" class="msg-checkbox" aria-label="${escapeHtml(t("Select message"))}"${this.selection.has(m.id) ? " checked" : ""}>`;
    }
    if (showAvatar) {
      inner += `<velta-avatar name="${escapeHtml(fc.name)}" color="${fc.color}" size="42" contact-id="${fc.id ?? ""}" addr="${escapeAttr(fc.addr || "")}"${fc.avatar ? ` avatar="${escapeAttr(fileUrl(fc.avatar))}"` : ""}></velta-avatar>`;
    }

    const holdKey = this._deleteByMsg.get(m.id);
    if (holdKey == null && this._tombstones.has(m.id)) {
      inner += `<div class="bubble msg-deleted is-compact"><div class="msg-deleted-label">${escapeHtml(t("Message deleted"))}</div></div>`;
      row.innerHTML = inner;
      if (item.readMarker) row.append(this._readMarkerEl());
      return row;
    }
    if (holdKey != null) {
      const batch = this._deleteBatches.get(holdKey);
      const elapsed = batch ? Math.min(batch.ms, Math.max(0, Date.now() - batch.started)) : 0;
      const undo = batch && !batch.committing
        ? `<button type="button" class="msg-undo" data-undo>${escapeHtml(t("Undo"))}<span class="msg-undo-bar" style="animation-duration:${batch.ms}ms;animation-delay:-${elapsed}ms"></span></button>`
        : "";
      // While Undo is offered the tombstone keeps the original bubble's
      // height, so the list doesn't jump and Undo restores in place.
      const keepH = batch?.heights.get(m.id) || 0;
      const hold = keepH ? ` style="min-height:${keepH}px"` : "";
      inner += `<div class="bubble msg-deleted"${hold}><div class="msg-deleted-label">${escapeHtml(t("This message was deleted"))}</div>${undo}</div>`;
      row.innerHTML = inner;
      if (item.readMarker) row.append(this._readMarkerEl());
      row.querySelector("[data-undo]")?.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!alive()) return;
        this._undoDelete(m.id);
      });
      return row;
    }

    let bubble = "";
    // Saved copy: round chevron back to the message in its own chat (#19).
    // Same control as the desktop shortcut menu, kept visible so a touch
    // can hit it. Hangs off the bubble into the gap .has-original reserves.
    if (m.originalMsgId) {
      bubble += `<button type="button" class="msg-show-in-chat" data-act="show-original" title="${escapeHtml(t("Show in chat"))}" aria-label="${escapeHtml(t("Show in chat"))}">${ICON.chevronRight}</button>`;
    }
    if (showAvatar) bubble += `<div class="msg-sender" style="${senderColorVars(fc.color)}">${escapeHtml(fc.name)}</div>`;
    if (m.fwdFrom) bubble += `<div class="msg-fwd">${escapeHtml(t(FWD_LABELS[FWD_NOUN(m.viewtype)]))}</div>`;
    if (m.quote) {
      const qname = m.quote.fromContact?.name || "";
      bubble += `<div class="msg-quote" data-quote="${m.quote.id}">
        ${qname ? `<span class="q-name">${escapeHtml(qname)}</span>` : ""}
        <span class="q-text">${escapeHtml(xferVisibleText(m.quote.text || ""))}</span></div>`;
    }
    if (m.transfer) {
      const pct = Math.max(0, Math.min(100, m.transfer.pct || 0));
      const head = `<div class="mfp-name">${escapeHtml(m.fileName || t("File"))}</div>`;
      if (m.transfer.failed) {
        // A cancelled receive has nothing to retry (the sender re-sends).
        const why = m.transfer.cancelled ? t("Transfer cancelled") : t("Transfer interrupted");
        const retry = m.transfer.dir === "recv" ? "" : `<button type="button" class="btn-text" data-act="lc-retry">${escapeHtml(t("Retry"))}</button>`;
        bubble += `<div class="msg-transfer is-failed">${head}<div class="mfp-fail">${escapeHtml(why)}</div>${retry}</div>`;
      } else if (m.transfer.packing) {
        bubble += `<div class="msg-transfer">${head}<div class="mfp-wait"><span class="mfp-spin" aria-hidden="true"></span><span>${escapeHtml(t("Preparing file…"))}</span></div></div>`;
      } else {
        // #454: speed next to the percentage, and Cancel on 1:1 transfers
        // (group sends keep their per-member rows).
        const speed = m.transfer.bps > 0 ? ` · ${formatBytes(m.transfer.bps)}/s` : "";
        const status = m.transfer.dir === "recv" ? t("Receiving…") : t("Sending…");
        const cancel = this.chat?.isP2p && !this.chat?.isP2pGroup && !m.transfer.members
          ? `<button type="button" class="btn-text" data-act="lc-cancel">${escapeHtml(t("Cancel"))}</button>` : "";
        bubble += `<div class="msg-transfer">${head}<progress class="mfp-bar" max="100" value="${pct}" aria-label="${escapeHtml(status)}">${pct}%</progress><div class="mfp-pct"><span>${escapeHtml(status)}</span><span>${pct}%${escapeHtml(speed)}</span></div>${cancel}</div>`;
      }
    } else if (covered && COVERED_VIEWTYPES.has(m.viewtype)) {
      // Text-only mode (#300): the placeholder replaces the whole media branch
      // (no <img>/<audio>/<velta-video>, no download/open actions — only the
      // explicit reveal button), so no media URL is ever assigned. The reveal
      // handler is in the row click delegation below ("reveal").
      bubble += this._hiddenCard(m);
    } else if (m.viewtype === "image" || m.viewtype === "gif" || m.viewtype === "sticker") {
      // Demo stickers are emoji placeholders, not files — render the emoji.
      if (m.viewtype === "sticker" && typeof m.filePath === "string" && m.filePath.startsWith("mock:")) {
        bubble += `<div class="msg-image"><div class="sticker-emoji">${escapeHtml(m.filePath.slice(5))}</div></div>`;
      } else if (m.downloadState === "Done" && m.filePath) {
        // Animated loading: the placeholder reserves the final box (height
        // capped, width follows the image's aspect ratio) so the row height
        // is stable while the image decodes.
        const dw = m.dimensionsWidth > 0 ? m.dimensionsWidth : 0;
        const dh = m.dimensionsHeight > 0 ? m.dimensionsHeight : 0;
        // Stickers stay compact (official Android DC renders stickers inside
        // a 175dp square — media_bubble_sticker_dimens) instead of the
        // 45vh/450px photo cap.
        const sticker = m.viewtype === "sticker";
        const capPx = sticker ? 175 : 450;
        const cap = sticker ? "175px" : "45vh, 450px";
        const maxWidthPx = sticker ? 175 : 480;
        // Core dimensions win; else the remembered decode shape (below).
        const dims = (dw && dh) ? [dw, dh] : mediaDims(this.core.accountId, m.id);
        // Width-first box (#27): a px-only width — never a % term, Safari
        // collapses percentages inside the shrink-to-fit bubble during
        // intrinsic sizing (the macOS sliver bug) — with the height derived
        // from aspect-ratio. The formula reproduces the intended
        // min(natural, bubble, maxHeight × ratio) box: portrait shots get
        // cappedHeight × their ratio, landscape ones the 480px bubble cap.
        // The reserve IS the final box, so the decode causes no jump.
        // --img-w / --img-r / --img-cap feed the Chromium rule that swaps the
        // 480px cap for 100% once the bubble width is definite. Safari does
        // not use them.
        const box = dims && dims[0] && dims[1]
          ? ` style="--img-w:${Math.min(dims[0], maxWidthPx)}px;--img-r:${(dims[0] / dims[1]).toFixed(4)};--img-cap:${capPx}px;width:min(${dims[0]}px, ${maxWidthPx}px, calc(min(${cap}) * ${(dims[0] / dims[1]).toFixed(4)})); aspect-ratio:${dims[0]} / ${dims[1]}; max-width:100%"`
          : "";
        const land = dims && dims[0] > dims[1] ? " is-land" : "";
        const wrapCls = `${m.viewtype === "sticker" ? " sticker" : ""}${box ? "" : " no-dims"}${land}`;
        bubble += `<div class="msg-image"><div class="img-wrap${wrapCls}"${box}><div class="img-ph"><div class="img-ph-ico">${ICO.photo}</div></div><img data-src="image" decoding="async" draggable="false" alt=""></div></div>`;
      } else {
        const size = m.fileSize ? formatBytes(m.fileSize) : "";
        const busy = m.downloadState === "InProgress";
        bubble += `<div class="msg-file download-btn"${busy ? ' aria-busy="true"' : ""} role="button" data-act="download">
          <div class="file-ico">${busy ? attachmentRingHtml(t("Receiving…")) : ICO.download}</div>
          <div><div class="file-name">${escapeHtml(m.fileName || t("Photo"))}</div><div class="file-size">${escapeHtml(m.downloadState === "InProgress" ? this._inProgressLabel(m) : size || t("Tap to download"))}</div></div>
        </div>`;
      }
    } else if (m.viewtype === "video") {
      if (m.downloadState === "Done" && m.filePath) {
        // Click-to-load: <velta-video> renders a static placeholder; the real
        // <video> (decoder + media requests) is only created on tap. `file`
        // carries the raw path for poster extraction; `src` is served.
        const size = m.fileSize ? formatBytes(m.fileSize) : "";
        // Known dimensions (same source as images): width-first aspect box
        // (#27, see the image reserve — px-only width, no % term), height
        // capped like photos. No dimensions: CSS falls back to the fixed
        // 260px band.
        const dw = m.dimensionsWidth > 0 ? m.dimensionsWidth : 0;
        const dh = m.dimensionsHeight > 0 ? m.dimensionsHeight : 0;
        const vBox = dw && dh ? ` style="width:min(${dw}px, 480px, calc(min(var(--vh) * .45, 260px) * ${(dw / dh).toFixed(4)})); aspect-ratio:${dw} / ${dh}; max-width:100%"` : "";
        bubble += `<div class="msg-video"${vBox}><velta-video src="${escapeAttr(fileUrl(m.filePath))}" file="${escapeAttr(m.filePath)}" size="${escapeAttr(size)}" duration="${m.duration || ""}" name="${escapeHtml(m.fileName || t("Video"))}"></velta-video></div>`;
      } else {
        const size = m.fileSize ? formatBytes(m.fileSize) : "";
        const busy = m.downloadState === "InProgress";
        bubble += `<div class="msg-file download-btn"${busy ? ' aria-busy="true"' : ""} role="button" data-act="download">
          <div class="file-ico">${busy ? attachmentRingHtml(t("Receiving…")) : ICO.download}</div>
          <div><div class="file-name">${escapeHtml(m.fileName || t("Video"))}</div><div class="file-size">${escapeHtml(m.downloadState === "InProgress" ? this._inProgressLabel(m) : size || t("Tap to download"))}</div></div>
        </div>`;
      }
    } else if (m.viewtype === "audio" || m.viewtype === "voice") {
      if (m.downloadState === "Done" && m.filePath) {
        // Own bar, not native controls: see audio-player.js (header-less
        // MediaRecorder voice notes made the native control a 0:00 pill).
        bubble += `<div class="msg-audio">${audioPlayerHtml({ label: m.viewtype === "voice" ? "Voice message" : "Audio", duration: m.duration })}<audio data-src="audio" preload="metadata" hidden></audio></div>`;
      } else {
        const label = m.viewtype === "voice" ? t("Voice message") : t("Audio");
        const busy = m.downloadState === "InProgress";
        bubble += `<div class="msg-file download-btn"${busy ? ' aria-busy="true"' : ""} role="button" data-act="download">
          <div class="file-ico">${busy ? attachmentRingHtml(t("Receiving…")) : ICO.download}</div>
          <div><div class="file-name">${escapeHtml(m.fileName || label)}</div><div class="file-size">${escapeHtml(m.downloadState === "InProgress" ? this._inProgressLabel(m) : t("Tap to download"))}</div></div>
        </div>`;
      }
    } else if (m.viewtype === "webxdc") {
      // Webxdc mini-app: an app card (icon + name + summary hydrate async
      // from the app manifest); tapping opens the app in the webxdc overlay.
      const builtin = builtinAppCard(m.fileName);
      const appName = builtin?.name || (m.fileName || "app.xdc").replace(/\.xdc$/i, "");
      bubble += `<div class="msg-webxdc" role="button" data-act="open-webxdc">
        <div class="webxdc-ico"><img data-webxdc-icon="${m.id}" alt="" decoding="async"${builtin ? ` src="${escapeAttr(builtin.iconUrl)}" style="display:block"` : ""}><span class="webxdc-ico-letter" hidden></span><span class="webxdc-ico-glyph"${builtin ? " hidden" : ""}>${ICO.webxdc || ICO.download}</span></div>
        <div><div class="file-name">${escapeHtml(appName)}</div><div class="file-sub"><span class="webxdc-summary">${escapeHtml(t("Webxdc app"))}</span></div></div>
        <div class="webxdc-actions"><button type="button" class="webxdc-pin-card" data-act="pin-webxdc">${escapeHtml(t("Pin"))}</button><button type="button" class="webxdc-start" data-act="open-webxdc">${escapeHtml(t("Start"))}</button></div>
      </div>`;
    } else if (m.viewtype === "file") {
      bubble += fileChipHtml(m, m.downloadState === "InProgress" ? this._inProgressLabel(m) : "");
    } else if (m.viewtype === "vcard") {
      // Shared contact card, styled like the invite cards: avatar on the
      // left, name/address hydrate async from the vCard attachment
      // (_hydrateVcardCard below); the tap imports the contact and opens
      // the DM chat. Re-sharing a contact is the message context menu's
      // Forward.
      bubble += `<span class="invite-card vcard-card">` +
        `<span class="vcard-avatar" data-vcard-avatar></span>` +
        `<button type="button" class="invite-main" data-vcard-open>` +
          `<span class="invite-line">${t("Chat with {name}", { name: `<b data-vcard-name>${escapeHtml(m.text || t("contact"))}</b>` })}</span>` +
          `<span class="invite-sub" data-vcard-sub hidden></span>` +
        `</button>` +
      `</span>`;
    }

    if (m.text) {
      // "Show Full Message…" (the official client's label): the core stores
      // the original body whenever the mail simplifier touched the message
      // (hasHtml = core's mime_modified, mapped in rpc-core). Gate on hasHtml
      // alone — the original can differ from the simplified bubble even
      // without the " [...]" cut marker (HTML mails). Forwarded copies carry
      // no stored original (hasHtml false): no button, because it could open
      // nothing.
      const fullMsg = m.hasHtml === true;
      // Language card (lang-cards.js): device chat + device sender only.
      const langCard = langCardCode(m.text, { trusted: this.chat?.kind === "device" && m.fromDevice === true });
      const bodyText = langCard ? stripLangLink(m.text) : m.text;
      // #470: first render of an iroh file card kicks its fetch (incoming)
      // or the sender's email-out (peer asked for the email copy).
      ensureXfer(this);
      xferNoteCard(m.chatId, bodyText, m.from === 1 || m.out === true);
      // lang drives CSS hyphenation (hyphens: auto) per message, EN or RU.
      bubble += `<div class="msg-text" lang="${detectTextLang(m.text, uiLang())}">${renderMarkdown(bodyText, { mentions: this._mentionMembers })}`;
      if (langCard) bubble += langCardHtml(langCard, { esc: escapeHtml });
      // Velta invite links (proxy / relay / tunnel) → action cards; the
      // links themselves render as token-free chips (invite-cards.js).
      bubble += inviteCardsHtml(m.text, { sender: m.from === 1 ? "" : (m.overrideSenderName || m.fromContact?.name || ""), lang: uiLang() });
      bubble += cryptexCardHtml(m.text, { canFetch: largeFileAvailable() });
      if (m.fromContact?.bot) { // bot flag rides the sender contact (mock + core)
        const cmds = extractBotCommands(m.text);
        if (cmds.length) {
          bubble += `<div class="msg-cmds">${cmds.map((c) => `<button type="button" class="msg-cmd" data-cmd="${escapeAttr(c)}">${escapeHtml(c)}</button>`).join("")}</div>`;
        }
      }
      if (fullMsg) bubble += `<div style="margin-top:6px"><button type="button" class="btn-text" data-fullmsg style="padding:4px 8px;font-size:13px">${escapeHtml(t("Show Full Message…"))}</button></div>`;
      // Settings export: Saved Messages, own original only. Header gate is
      // cheap; settings-transfer.js (lazy) parses strictly on Apply.
      if (this.chat?.kind === "saved" && m.from === 1 && !m.fwdFrom && !m.originalMsgId
        && looksLikeSettings(m.text)) {
        bubble += `<div class="msg-settings-act"><button type="button" class="btn-text" data-apply-settings>${escapeHtml(t("Apply these settings"))}</button></div>`;
      }
      // Plain text with a link only. A baked sender preview is an image, and
      // fetching its caption would put the recipient's IP on that site (#88).
      if (receiveFetchesPreview(m.viewtype, m.text) && firstLinkOf(m.text)) bubble += `<div class="msg-link-preview" data-lp hidden></div>`;
    } else if (m.viewtype === "call") {
      // Issue #8: call messages render as a Velta call card — direction,
      // state and duration come from core call_info (hydrated below); the
      // message text is just a stock string used as the fallback label.
      const callOut = m.from === 1;
      bubble += `<div class="call-card${callOut ? " call-out" : " call-in"}" data-call-card><span class="call-card-ico">${ICON.phone}</span><span class="call-card-main"><span class="call-card-label" data-call-label>${escapeHtml(m.text || (callOut ? t("Outgoing call") : t("Incoming call")))}</span><span class="call-card-sub" data-call-sub></span></span></div>`;
    } else bubble += `<div class="msg-text">`;
    const edited = m.edited ? `<span class="edited">${escapeHtml(t("edited"))}</span>` : "";
    // Bot chip in the meta row's right corner (same slot as "edited"): the
    // sender contact carries the core's isBot flag (rpc-core + mock). The
    // desktop hover-reply pill sticks along the bubble's right edge, so the
    // chip stays in the meta row where it never fights it. Sticker bubbles carry no meta.
    const botChip = m.kind === "msg" && !out && m.viewtype !== "sticker" && m.fromContact?.bot
      ? `<span class="bot-chip" title="${escapeHtml(t("Sent by a bot"))}">${escapeHtml(t("bot"))}</span>` : "";
    // #177: admin chip on the group admin's messages (own ones too), after the bot chip.
    const adminChip = m.kind === "msg" && m.viewtype !== "sticker" && isAdminGroup(this.chat) && m.from === this.chat.groupAdminId
      ? adminChipHtml() : "";
    // #659: "sent from Velta" hint before the timestamp, incoming only. The
    // core sets it from the encrypted Chat-Velta-Client header; a hint, not a
    // verified badge, so it takes the timestamp's color and no chip frame.
    const veltaMark = m.kind === "msg" && !out && m.viewtype !== "sticker" && m.fromVelta
      ? `<span class="velta-mark" title="${escapeAttr(t("Sent from Velta"))}">${labelled(VELTA_MARK_SVG, t("Sent from Velta"))}</span>` : "";
    const star = m.starred ? labelled(svg(P.star, "star-ico"), t("Starred")).replace("<path ", '<path fill="currentColor" ') : "";
    const ticks = out ? `<span class="ticks-slot">${ticksSvg(m.state, "ticks")}</span>` : "";
    // Failed sends: a small red reason badge in the meta row (floats left,
    // against the right-floating timestamp) plus retry/remove buttons to the
    // LEFT of the bubble — the old in-bubble resend icon was too small a
    // target for the primary action.
    let failActions = "";
    let failBadge = "";
    if (out && m.state === "failed") {
      failActions = `<div class="msg-fail-actions">${failActionButtons(this.chat)}</div>`;
      const reason = failReason(m.error);
      failBadge = `<span class="msg-fail-badge" title="${escapeAttr(m.error || t("Not sent"))}">${escapeHtml(reason)}</span>`;
    }
    // "N replies" chip: with the #14 core patch the counts are core-exact;
    // otherwise only when the whole older history is loaded (pages still
    // ahead would silently under-count).
    const replyN = this._replyCountFor(m.id);
    // Passive count after the timestamp ("03:25 · 1 reply"), every screen
    // size. Not a tap target — the side button and the menu open threads.
    const repliesChip = replyN > 0
      ? `<span class="msg-replies-count"><span aria-hidden="true">· </span>${escapeHtml(replyN === 1 ? t("1 reply") : t("{n} replies", { n: replyN }))}</span>`
      : "";
    if (replyN >= THREAD_BUTTON_MIN_REPLIES && replyN > 0 && !inThread) {
      const label = escapeHtml(replyN === 1 ? t("Show 1 reply") : t("Show {n} replies", { n: replyN }));
      threadBtn = `<button type="button" class="msg-thread-btn" data-act="thread" aria-label="${label}" title="${label}">${ICO.thread}</button>`;
    }
    // A Dash card (#519) carries its own foot row: the status sentence sits
    // beside the timestamp, so the meta fills the card's slot instead of
    // floating at the bubble's end. Every other message keeps the float.
    const metaInner = `${edited}${star}${botChip}${adminChip}${veltaMark}${timeTag(m.ts, formatTime(m.ts))}${ticks}${repliesChip}`;
    if (bubble.includes("xfer-meta-slot")) {
      bubble = bubble.replace('<span class="xfer-meta-slot"></span>', `<span class="msg-meta">${metaInner}</span>`);
      bubble += `${failBadge}</div>`;
    } else {
      bubble += `<span class="msg-meta">${metaInner}</span>${failBadge}</div>`;
    }
    if (m.reactions?.length) {
      bubble += `<div class="msg-reactions">${reactionChipsHtml(m.reactions)}</div>`;
    }
    const bubbleHtml = `<div class="bubble${m.viewtype === "sticker" ? " sticker" : ""}">${bubble}</div>`;
    // Side button sits on the open side: right of incoming, left of outgoing.
    // The row itself wraps (day chip, unread line). A nowrap pair is what
    // keeps the button on the bubble's line; min-width:0 on the bubble does
    // not, because the wrap is decided before the bubble can shrink.
    if (!threadBtn) inner += failActions;
    inner += threadBtn
      ? `<div class="msg-thread-line">${out ? failActions + threadBtn + bubbleHtml : bubbleHtml + threadBtn}</div>`
      : bubbleHtml;
    if (threadBtn) row.className += " has-thread";
    row.innerHTML = inner;
    if (item.readMarker) row.append(this._readMarkerEl());
    this._hydrateChatRefChips(row);
    if (m.viewtype === "vcard" && m.filePath) this._hydrateVcardCard(row, m);
    if (m.viewtype === "call") this._hydrateCallCard(row, m);
    let onAvatar = null;
    if (showAvatar) {
      // Delegated: the row click handler below routes velta-avatar taps here.
      onAvatar = () => {
        // The sender's avatar opens their profile — not row selection/menus.
        if (!alive()) return;
        avatarProfileOpener?.({ contactId: fc.id, name: fc.name, contact: { addr: fc.addr }, online: fc.online, lastSeen: fc.lastSeen, color: fc.color });
      };
    }

    // One-click reply (desktop hover, issue #26) and the ⋮ action chip are
    // NOT built here: _ensureHoverTrack creates the track lazily on the
    // row's first pointerover (delegated listener in _createScroller), so a
    // freshly rendered list carries no per-bubble buttons. Clicks resolve
    // through the row delegation in ev.click below.

    // Wire up real local file URLs for images / video / audio. When media
    // can't load, show a clear placeholder instead of a broken element.
    // Media rows change height when their content loads (image decodes,
    // video metadata sets the aspect ratio) — the virtual scroller must be
    // told about each change, otherwise its layout math goes stale and the
    // list jitters while scrolling ("Item index N height changed
    // unexpectedly" console warnings).
    const notifyHeight = () => { const it = liveItem(); if (it) this.vs?.onItemHeightDidChange?.(it); };
    // Link preview hydration: only plain-text first-link messages carry the
    // slot; failed/off settings resolve null and the slot stays hidden.
    const lpSlot = row.querySelector("[data-lp]");
    const hydrateLp = () => {
      if (!lpSlot || lpSlot.dataset.lpDone === "1") return;
      lpSlot.dataset.lpDone = "1";
      linkPreview(m.text, chatId, this.core.accountId).then((p) => {
        if (!p || !alive() || !lpSlot.isConnected) return;
        lpSlot.innerHTML = linkPreviewCardHtml(p, firstLinkOf(m.text));
        lpSlot.hidden = false;
        notifyHeight();
        // loading=lazy: the card grows again when the image decodes.
        const lpImg = lpSlot.querySelector("img");
        if (lpImg && !lpImg.complete) {
          const onLpImg = () => { if (lpSlot.isConnected) notifyHeight(); };
          lpImg.addEventListener("load", onLpImg, { once: true });
          lpImg.addEventListener("error", onLpImg, { once: true });
        }
      });
    };
    if (lpSlot && linkPreviewMode(chatId, this.core.accountId) === "fetch") {
      if (covered) {
        // Text-only mode (#300): no preview fetch (cached or not) before an
        // explicit reveal; the button carries the IP consequence.
        lpSlot.hidden = false;
        lpSlot.innerHTML = `<span class="lp-hidden-note">${escapeHtml(t("Link preview hidden — Text-only mode"))}</span><button type="button" class="btn-text" data-lp-reveal title="${escapeHtml(t(LINK_PREVIEW_IP_WARNING))}">${escapeHtml(t("Load preview"))}</button>`;
        lpSlot.querySelector("[data-lp-reveal]")?.addEventListener("click", () => {
          if (!alive()) return;
          revealItem(itemKey(this.core.accountId, m.id));
          hydrateLp();
        });
      } else hydrateLp();
    }
    // A cached row (virtual scroller / chat re-open) keeps its call card but
    // the old wiring stopped with the previous chat session: wire it again.
    const cachedCall = row.querySelector(".msg-groupcall");
    if (cachedCall) cachedCall._gcRefresh?.();
    const webxdcCard = row.querySelector('.msg-webxdc[data-act="open-webxdc"]');
    if (webxdcCard && webxdcCard.dataset.wired !== "1") {
      webxdcCard.dataset.wired = "1";
      webxdcCard.addEventListener("click", (e) => {
        if (!alive()) return;
        const name = webxdcCard.querySelector(".file-name")?.textContent || "Webxdc app";
        this._rememberApp(name, m.filePath, m.fileName);
        const chatId = this.chat?.id;
        if (e.target.closest("[data-act=pin-webxdc]")) {
          openWebxdc(m.id, name, { dock: true, chatId });
          return;
        }
        openWebxdc(m.id, name,
          { panel: /^send-direct(-\d+)?\.xdc$/i.test(m.fileName || ""), chatId });
      });
      const builtin = builtinAppCard(m.fileName);
      const appName = (m.fileName || "app.xdc").replace(/\.xdc$/i, "");
      // Manifest data (name/icon/summary) applies to the card; an app with no
      // icon (or one that fails to load) gets a letter tile instead of the
      // generic glyph — the official client always shows the app name, never
      // the .xdc filename. The built-in Velta Beam keeps its bundled name/icon.
      const hydrateWebxdcCard = (info) => {
        if (!info || !alive()) return;
        const name = webxdcCard.querySelector(".file-name");
        const summary = webxdcCard.querySelector(".webxdc-summary");
        const shown = builtin?.name || info.name;
        if (shown && name) name.textContent = shown;
        if (summary) summary.textContent = info.summary || t("App");
        const title = String(shown || appName).trim();
        const iconImg = webxdcCard.querySelector("img[data-webxdc-icon]");
        const glyph = webxdcCard.querySelector(".webxdc-ico-glyph");
        const letter = webxdcCard.querySelector(".webxdc-ico-letter");
        const showLetter = () => {
          if (iconImg) iconImg.style.display = "none";
          if (!letter) return;
          letter.textContent = (title[0] || "A").toUpperCase();
          letter.hidden = false;
          if (glyph) glyph.hidden = true;
        };
        if (builtin) return;
        if (info.icon && iconImg) {
          iconImg.onerror = showLetter;
          iconImg.src = appIconUrl(m.id, info.icon);
          iconImg.style.display = "block"; // beats the CSS `display: none` default
          if (glyph) glyph.hidden = true;
          if (letter) letter.hidden = true;
        } else showLetter();
      };
      // Gate on the chat only, not isConnected: the virtual scroller detaches
      // cached rows, and a detached row used to abort hydration for good, so
      // a forwarded app card stayed "app" + placeholder glyph.
      loadInfoWithRetry(m.id, { alive: () => alive() })
        .then(hydrateWebxdcCard).catch(() => {});
      // #1020: native widget from the newest payload.veltaWidget. A group-call
      // file is replaced by the call card below, so it never grows a widget.
      if (!GROUP_CALL_FILE_RE.test(m.fileName || "")) {
        mountWebxdcWidget(webxdcCard, this.core.accountId, m.id, this.core, {
          alive: () => alive(),
          onHeight: notifyHeight,
          limits: () => {
            const info = infoFor(m.id) || {};
            return { interval: info.sendUpdateInterval ?? 1000, maxSize: info.sendUpdateMaxSize || 0 };
          },
        });
      }
      // Group calls: the TRUSTED built-in app becomes a call card (creator,
      // name, who's in, Join / You're in + Leave / ended). The file name only
      // picks the candidates; trust is the bundle hash (isGroupCallApp).
      if (GROUP_CALL_FILE_RE.test(m.fileName || "")) {
        isGroupCallApp(m.id).then((ok) => {
          if (!ok || !alive()) return;
          const fc = m.fromContact || { name: "", color: "" };
          const avatarHtml = `<velta-avatar name="${escapeAttr(fc.name || "?")}" color="${escapeAttr(fc.color || "")}" size="40" contact-id="${fc.id ?? ""}"${fc.avatar ? ` avatar="${escapeAttr(fileUrl(fc.avatar))}"` : ""}></velta-avatar>`;
          const holder = document.createElement("div");
          holder.innerHTML = cardHtml({ msgId: m.id, avatarHtml, esc: escapeHtml });
          const card = holder.firstElementChild;
          webxdcCard.replaceWith(card);
          this._wireGroupCallCard(card, m);
          notifyHeight();
        }).catch(() => {});
      }
    }
    if (m.fromContact?.bot) { // bot flag rides the sender contact (mock + core)
      row.querySelectorAll(".msg-cmd[data-cmd]").forEach((cmdBtn) => {
        cmdBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const input = document.getElementById("composer-input");
          if (!input) return;
          input.value = cmdBtn.dataset.cmd;
          input.focus();
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      });
    }
    const mediaImg = row.querySelector('.msg-image img[data-src]');
    if (mediaImg) {
      const wrap = mediaImg.closest(".img-wrap");
      // Fade the loaded image in over the shimmer placeholder. When the core
      // had no dimensions for this message the placeholder used a 4/3 guess,
      // so snap the wrap to the image's true geometry (the same
      // natural-size-capped box the CSS used to produce) before revealing.
      const reveal = () => {
        if (!alive()) return;
        if (mediaImg.naturalWidth && mediaImg.naturalHeight && wrap && wrap.classList.contains("no-dims")) {
          // Stable heights: the reserved box is final. An unknown-size image
          // stays in the fixed 4/3 placeholder (object-fit: contain, see
          // .img-wrap.no-dims) — resizing here made rows change height after
          // they were shown. Only remember the shape for the next render.
          if (!(m.dimensionsWidth > 0)) rememberMediaDims(this.core.accountId, m.id, mediaImg.naturalWidth, mediaImg.naturalHeight);
        }
        if (wrap && !wrap.dataset.ready) {
          wrap.dataset.ready = "1";
          wrap.classList.add("ready");
          setTimeout(() => wrap.querySelector(".img-ph")?.remove(), 400);
        }
        notifyHeight();
      };
      if (mediaImg.complete && mediaImg.naturalWidth) reveal();
      mediaImg.addEventListener("load", reveal);
      // Assign after the listeners: even cached/data-URL images fire `load`
      // asynchronously, but this order makes the reveal race-free.
      // Bubble loads use the shell's downscaled thumbnail (?w=720); the
      // lightbox below re-requests the original so full-screen shows full
      // resolution. Stickers are the exception: they load the ORIGINAL so
      // animated stickers play in-chat like official Android, and they are
      // small files anyway (the 720px thumbnail is a static JPEG that would
      // kill the animation and its bytes are negligible at ≤175px display).
      mediaImg.src = m.viewtype === "sticker"
        ? fileUrl(m.filePath)
        : fileUrl(m.filePath, { thumb: true });
      mediaImg.addEventListener("click", e => {
        e.stopPropagation();
        if (!alive()) return;
        // Received sticker: official-client behavior — tap asks to add it to
        // the user's sticker collection (misc_save_sticker), then opens the
        // lightbox either way (desktop parity: viewer + add-to-collection).
        // Ask first: the modal layer sits below the lightbox, so a modal
        // opened after it would render underneath.
        if (m.viewtype === "sticker" && m.from !== 1 && m.filePath) {
          confirmModal(t("Add sticker"), t("Add this sticker to your sticker collection?"), t("Add"), false)
            .then(ok => {
              if (ok) {
                this.core.saveSticker(m.id).then(() => toast(t("Sticker saved to your collection")))
                  .catch(err => errToast(t("Couldn't save: ") + (err?.message || err)));
              }
              openImageLightbox(fileUrl(m.filePath), m.fileName || "sticker");
            });
          return;
        }
        // Own stickers: lightbox unconditionally. The bubble loads the
        // (static) thumbnail, which on Android can still be decoding when
        // the tap lands — the old naturalWidth gate made those taps die
        // silently. The lightbox loads the original, where animated
        // stickers play.
        if (m.viewtype === "sticker" && m.filePath) {
          openImageLightbox(fileUrl(m.filePath), m.fileName || "sticker");
          return;
        }
        // Original, not the bubble thumbnail: full-screen shows full resolution.
        if (mediaImg.naturalWidth) openImageLightbox(fileUrl(m.filePath), m.fileName || "photo", { from: mediaImg });
      });
      const onImgError = () => {
        if (!alive()) return;
        rustLog(`media img error src=${redactMediaUrl(mediaImg.src)} original=${m.filePath}`);
        // One-shot swap to the legacy chain (media HTTP server / asset
        // protocol) before giving up.
        const fb = mediaFallbackUrl(m.filePath);
        if (fb && mediaImg.dataset.fallback !== "1" && mediaImg.src !== fb) {
          mediaImg.dataset.fallback = "1";
          mediaImg.src = fb;
          return;
        }
        diagnosticsSink.append("error", `img ${m.id} failed to load`);
        const box = mediaImg.closest(".msg-image");
        // AVIF is a File to the core: a WebView that can't decode it shows
        // the plain file chip (open/save with another app), not a broken photo.
        if (box && isAvifAttachment(m)) {
          const holder = document.createElement("div");
          holder.innerHTML = fileChipHtml(m);
          box.replaceWith(holder.firstElementChild);
          notifyHeight();
          return;
        }
        if (box && !box.dataset.failed) {
          box.dataset.failed = "1";
          box.innerHTML = `<div class="media-fail"><div class="media-fail-ico">${ICO.photo}</div><div>${escapeHtml(t("Couldn't load image"))}</div></div>`;
          notifyHeight();
        }
      };
      mediaImg.onerror = onImgError;
      // Both handlers gate on alive(), but the row cache reuses a rendered
      // row without rebinding — a load/error that lands while this chat is
      // not current is swallowed and the row keeps the pre-reveal state
      // forever (invisible image in the reserved box until restart). Park
      // the handlers on the img so reuse can re-run them (_healCachedImage).
      mediaImg._imgReveal = reveal;
      mediaImg._imgFail = onImgError;
    }
    const mediaAudio = row.querySelector('.msg-audio audio[data-src]');
    if (mediaAudio) {
      mountAudioPlayer(mediaAudio.closest(".msg-audio"), mediaAudio, {
        duration: m.duration,
        decodeDuration: () => decodeAudioDuration(mediaAudio.src || fileUrl(m.filePath)),
      });
      mediaAudio.src = fileUrl(m.filePath);
      mediaAudio.onerror = () => {
        // parkMedia clears src and load()s; that fires error. Not a failure.
        if (mediaAudio.dataset.parkedSrc || !mediaAudio.getAttribute("src")) return;
        if (!alive()) return;
        rustLog(`media audio error src=${redactMediaUrl(mediaAudio.src)} original=${m.filePath}`);
        const fb = mediaFallbackUrl(m.filePath);
        if (fb && mediaAudio.dataset.fallback !== "1" && mediaAudio.src !== fb) {
          mediaAudio.dataset.fallback = "1";
          mediaAudio.src = fb;
          return;
        }
        const box = mediaAudio.closest(".msg-audio");
        if (box && !box.dataset.failed) {
          box.dataset.failed = "1";
          box.innerHTML = `<div class="media-fail"><div class="media-fail-ico">${ICO.mic}</div><div>${escapeHtml(t("Audio can't be played"))}</div></div>`;
          notifyHeight();
        }
      };
    }

    // Row gestures are delegated (fix 3): one listener per event type on the
    // list / thread containers (_wireRowDelegation) finds the row with
    // closest(".msg-row") and calls its entry in row._rowEvents. The
    // handlers keep their per-row state in this closure, as before, but a
    // cached row no longer pins ~10 registered listeners.
    const ev = row._rowEvents = {};
    ev.selectstart = e => {
      // #121: long-press starts a native selection beside the message menu.
      // Touch blocks it until Select text. A fine pointer keeps mouse selection.
      if (this._textSelect?.row === row) return;
      if (!this._offerSelectText()) return;
      e.preventDefault();
    };
    ev.contextmenu = e => {
      // Alt+right-click passes through to the WebView default menu
      // (Inspect / devtools) for debugging.
      const it = liveItem();
      if (e.altKey || !it) return;
      e.preventDefault();
      // Select-text mode owns the bubble: the menu stays closed until Close.
      if (this._textSelect) return;
      // #161: a right-click landing on a link targets that link's URL.
      const href = e.target.closest?.("a[href]")?.getAttribute("href") || "";
      this._msgContextMenu(it, e.clientX, e.clientY, href, e.target);
    };
    let pressTimer;
    let swipe = null;
    const endReplySwipe = (commit) => {
      clearTimeout(pressTimer);
      const s = swipe;
      swipe = null;
      this._replySwipe = false;
      if (!s?.on) return;
      this._swipedAt = Date.now();
      noteGestureSwipe();
      s.bubble.style.transition = "transform .16s ease-out";
      s.bubble.style.transform = "";
      const tidy = () => { s.bubble.style.transition = ""; };
      s.bubble.addEventListener?.("transitionend", tidy, { once: true });
      if (commit && s.dx >= 48) {
        const it = liveItem();
        if (it) this._setReply(it);
      }
    };
    ev.touchstart = e => {
      // A second finger (pinch / two-finger swipe) never means long-press,
      // and the WebView can abort the whole gesture with touchcancel once
      // it claims it — without this listener the timer would survive.
      if (e.touches.length > 1 || this._textSelect) {
        clearTimeout(pressTimer);
        if (swipe?.on) {
          swipe.bubble.style.transform = "";
          swipe.bubble.style.transition = "";
        }
        swipe = null;
        this._replySwipe = false;
        return;
      }
      // #161: the anchor is read at touchstart (finger position), not at timer
      // fire — long-press has no event target of its own.
      const pressHref = e.target.closest?.("a[href]")?.getAttribute("href") || "";
      const pressTarget = e.target;
      pressTimer = setTimeout(() => { const it = liveItem(); if (it) this._msgContextMenu(it, innerWidth / 2, innerHeight / 2, pressHref, pressTarget); }, 500);
      swipe = null;
      if (!this._mobileGestures() || this.readOnly || this.selection.size || this._backSwipe) return;
      const bubble = e.target.closest?.(".bubble");
      if (!bubble || gestureSkipTarget(e.target)) return;
      const t = e.touches[0];
      swipe = { x: t.clientX, y: t.clientY, bubble, dx: 0, on: false, haptic: false };
    };
    ev.touchmove = e => {
      clearTimeout(pressTimer);
      if (!swipe || this._backSwipe || e.touches.length !== 1) {
        if (swipe?.on) {
          swipe.bubble.style.transform = "";
          swipe.bubble.style.transition = "";
        }
        swipe = null;
        this._replySwipe = false;
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - swipe.x;
      const dy = t.clientY - swipe.y;
      if (!swipe.on) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) { swipe = null; return; }
        if (dx < 12 || Math.abs(dx) < Math.abs(dy)) return;
        swipe.on = true;
        this._replySwipe = true;
        swipe.bubble.style.transition = "none";
      }
      swipe.dx = Math.max(0, Math.min(dx, 64));
      swipe.bubble.style.transform = swipe.dx ? `translateX(${swipe.dx}px)` : "";
      // Tick once when the drag crosses the reply-commit threshold (48px);
      // re-armed if the finger retreats below it.
      if (swipe.dx >= 48) {
        if (!swipe.haptic) { swipe.haptic = true; hapticTick(); }
      } else {
        swipe.haptic = false;
      }
      if (e.cancelable) e.preventDefault();
    };
    ev.touchend = () => endReplySwipe(true);
    ev.touchcancel = () => endReplySwipe(false);
    ev.click = e => {
      // Formerly own listeners on the avatar and hover chips, which stopped
      // propagation before the row saw the click. The hover track is built
      // lazily (_ensureHoverTrack), so the item resolves here from the row.
      const hoverBtn = e.target.closest?.(".msg-hover-reply");
      if (hoverBtn) {
        e.stopPropagation();
        const it = liveItem();
        if (!it) return;
        if (hoverBtn.dataset.hoverAct === "more") {
          if (this._textSelect) return;
          // Already open for this message: the bar anchors right over this
          // chip, so a click here means the user missed it — do nothing,
          // not flicker.
          if (this._barFor === it.msg.id && this._barCleanup) return;
          this._msgContextMenu(it, 0, 0, "");
        } else if (this._quoteSel?.msgId === m.id) {
          // A live selection inside this bubble turns the pill into a
          // fragment quote (it reads "Reply with quote" — _ensureHoverTrack).
          this._setReplyFragment(m.id, this._quoteSel.fragment);
        } else {
          this._setReply(it);
        }
        return;
      }
      if (onAvatar && e.target.closest?.("velta-avatar")) { e.stopPropagation(); onAvatar(); return; }
      if (!alive()) return;
      if (this.selection.size) {
        if (e.target.closest?.(".msg-checkbox")) e.preventDefault();
        this._toggleSelect(m.id, row);
        return;
      }
      // Bubble anchors (markdown links, link-preview cards): delegated, not
      // per-anchor wiring — the preview card's <a> is inserted ASYNC after
      // row build, so per-anchor wiring never sees it. Android WebView drops
      // target=_blank → openHttp → openInAppBrowser; desktop opens in the SYSTEM
      // browser via the opener plugin (window.open is silently swallowed by
      // wry's new-window handling — it is NOT a working fallback path).
      const link = e.target.closest("a[href]");
      if (link) {
        // A swipe that began on a link (inline or preview card) must not also open it
        // if the WebView still synthesises a click when the finger lifts.
        if (Date.now() - (this._swipedAt || 0) < 400) { e.preventDefault(); e.stopPropagation(); return; }
        const href = link.getAttribute("href") || "";
        if (/^https?:/i.test(href)) {
          e.preventDefault();
          e.stopPropagation();
          openHttp(href);
        }
        return; // non-http hrefs: browser default, never row selection
      }
      // Dash card actions (preview, Open, Show in folder, Retry, Ask): a
      // swipe may start on these buttons. Swallow the synthesised click in
      // the same 400ms window as links and hashtags. Otherwise return
      // without stopPropagation so the document-level data-xfer-* listener
      // performs the action (#519).
      if (e.target.closest("[data-xfer-open], [data-xfer-view], [data-xfer-folder], [data-xfer-save], [data-xfer-share], [data-xfer-retry], [data-xfer-ask]")) {
        if (Date.now() - (this._swipedAt || 0) < 400) { e.stopPropagation(); return; }
        return;
      }
      // #134: tapping a #hashtag searches for it in this chat (app.js
      // listens and opens the chat search prefilled with the tag).
      const tagBtn = e.target.closest("button[data-hashtag]");
      if (tagBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - (this._swipedAt || 0) < 400) return;
        window.dispatchEvent(new CustomEvent("velta-hashtag", { detail: { tag: tagBtn.dataset.hashtag } }));
        return;
      }
      // #924: tap a "#V<8hex>" message mention to jump to that message in
      // this chat.
      const refBtn = e.target.closest("button[data-msg-ref]");
      if (refBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - (this._swipedAt || 0) < 400) return;
        this._jumpToMessageRef(refBtn.dataset.msgRef);
        return;
      }
      // #1161: tap a "#C<8hex>" group mention to open that group.
      const chatRefBtn = e.target.closest("button[data-chat-ref]");
      if (chatRefBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - (this._swipedAt || 0) < 400) return;
        this._jumpToChatRef(chatRefBtn.dataset.chatRef);
        return;
      }
      // #156: tap a `code` span to copy its text.
      const copyBtn = e.target.closest("button[data-copy-code]");
      if (copyBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - (this._swipedAt || 0) < 400) return;
        navigator.clipboard?.writeText(copyBtn.textContent)
          .then(() => toast(t("Copied"))).catch(() => errToast(t("Couldn't copy")));
        return;
      }
      const chip = e.target.closest("[data-react]");
      if (chip) { e.stopPropagation(); if (!this.chat?.isP2p) this._toggleReaction(this.chat.id, m.id, chip.dataset.react); return; }
      const quote = e.target.closest("[data-quote]");
      if (quote) { const qid = Number(quote.dataset.quote); if (qid > 0) this._jumpToMessage(qid); return; }
      const mediaAction = e.target.closest("[data-act]");
      if (mediaAction) {
        e.stopPropagation();
        if (mediaAction.dataset.act === "download" && m.downloadState !== "InProgress") this._downloadMedia(m.id);
        else if (mediaAction.dataset.act === "download" && Date.now() - inProgressSince(this.core?.accountId, m.id) > EMAIL_STALL_MS) {
          toast(t("The full file has not arrived. It was probably too large for email: ask the sender to send it again with Velta Dash while you are both online."), 6000);
        }
        else if (mediaAction.dataset.act === "open") this._openFile(m.filePath, m.fileName);
        else if (mediaAction.dataset.act === "resend") this._resendMessage(m);
        else if (mediaAction.dataset.act === "resend-via") this._retryOtherRelay(m);
        else if (mediaAction.dataset.act === "fail-del") this._deleteFailed(m);
        else if (mediaAction.dataset.act === "lc-retry") this._lcRetryTransfer(m);
        else if (mediaAction.dataset.act === "lc-cancel") {
          lcCancelTransfer(m.chatId, m.id).catch(err => errToast(String(err?.message || err)));
        }
        else if (mediaAction.dataset.act === "reveal") {
          // Text-only mode (#300): an explicit user action reveals exactly
          // this item, then rebuilds the row in place. Content that is not
          // downloaded yet goes through the normal download flow only now.
          revealItem(itemKey(this.core.accountId, m.id));
          if (m.downloadState && m.downloadState !== "Done" && m.downloadState !== "InProgress") this._downloadMedia(m.id);
          const it = liveItem();
          if (!it) return;
          const fresh = this._buildItem(it);
          row.replaceWith(fresh);
          this._rowCache.set(it.key, fresh);
          this.vs?.onItemHeightDidChange?.(it);
        }
        else if (mediaAction.dataset.act === "show-original") this._showOriginal(m);
        else if (mediaAction.dataset.act === "thread") this._openThread(m, mediaAction);
        return;
      }
      const vcardBtn = e.target.closest("[data-vcard-open]");
      if (vcardBtn) {
        e.stopPropagation();
        if (Date.now() - (this._swipedAt || 0) < 400) return;
        this._openVcardContact(m);
        return;
      }
      const applyBtn = e.target.closest("[data-apply-settings]");
      if (applyBtn) {
        e.stopPropagation();
        window.dispatchEvent(new CustomEvent("velta-apply-settings", { detail: { text: m.text, msgId: m.id, chatKind: this.chat?.kind } }));
        return;
      }
      const langBtn = e.target.closest("[data-lang-card]");
      if (langBtn && this.chat?.kind === "device" && m.fromDevice === true) {
        e.stopPropagation();
        const code = langCardCode(m.text, { trusted: true });
        if (code) { markLangCardDone(); setLang(code); location.reload(); }
        return;
      }
      const cxBtn = e.target.closest("[data-cryptex-dl]");
      if (cxBtn) { e.stopPropagation(); this._fetchCryptex(m, cxBtn); return; }
      const readMore = e.target.closest("[data-fullmsg]");
      if (readMore) { e.stopPropagation(); this._showFullMessage(m); return; }
    };
    return row;
  }

  // "Show Full Message…": render the original, unsimplified mail in the same
  // isolated overlay as HTML attachments — sandboxed srcdoc iframe, opaque
  // origin, scripts run but can touch nothing of ours. Remote images stay
  // blocked by the page CSP (srcdoc inherits it) — matches the zero-remote-
  // content privacy stance; loading them needs a deliberate exception later.
  async _showFullMessage(m) {
    let html = null;
    try {
      html = await this.core.getMessageHtml(m.id);
    } catch {
      html = null;
    }
    if (!html) {
      errToast(t("The full version isn't available for this message"));
      return;
    }
    this._openHtmlOverlay(t("Full message"), { html });
  }

  // Fill a call card's label and sub-line from the core's call state
  // (issue #8). Fire-and-forget with a fallback to the stock message text;
  // the card is height-stable, so no scroller notification is needed.
  async _hydrateCallCard(row, m) {
    let state = null;
    try {
      state = await memoCardRpc(this._callMemo, `${this.core.accountId}:${m.id}`, () => this.core.callState?.(m.id) ?? null) ?? null;
    } catch { return; } // not a call / backend without calls — keep fallback text
    if (!state || !row.isConnected) return;
    const card = row.querySelector(".call-card");
    if (!card) return;
    const label = card.querySelector("[data-call-label]");
    const sub = card.querySelector("[data-call-sub]");
    const kind = state.kind || state;
    if (kind === "Completed") {
      if (label) label.textContent = m.from === 1 ? t("Outgoing call") : t("Incoming call");
      if (sub) sub.textContent = t("Ended · {duration}", { duration: formatDuration(state.duration || 0) });
    } else if (kind === "Missed") {
      if (label) label.textContent = t("Missed call");
      card.classList.add("missed");
    } else if (kind === "Declined") {
      if (label) label.textContent = t("Call declined");
      card.classList.add("missed");
    } else if (kind === "Canceled") {
      if (label) label.textContent = t("Call canceled");
    } else if (kind === "Active" || kind === "Alerting") {
      if (label) label.textContent = t("Call in progress…");
    }
  }

  // True when the event target is the selected text or the in-bubble bar.
  // Walks parents so the headless test DOM (no Element.closest) agrees with
  // the WebView. A tap there adjusts the native handles or presses Reply /
  // Copy / Close; anything else leaves the mode.
  _pointerInTextSelect(target) {
    let el = target;
    while (el && el !== document && el !== document.body) {
      const name = el.className;
      if (typeof name === "string") {
        const cls = name.split(/\s+/);
        if (cls.includes("msg-select-bar") || cls.includes("text-selecting")) return true;
      }
      el = el.parentElement || el.parent || null;
    }
    return false;
  }

  _selectionInside(target, sel) {
    if (!target || !sel?.rangeCount) return false;
    const node = sel.getRangeAt(0).commonAncestorContainer;
    let el = node?.nodeType === 3 ? node.parentElement : node;
    while (el) {
      if (el === target) return true;
      el = el.parentElement || el.parent || null;
    }
    return false;
  }

  // The span the user currently has selected, or the whole bubble when the
  // WebView has no Selection (select-all on entry still covers that case).
  _selectionText() {
    const target = this._textSelect?.target;
    let raw = "";
    try {
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && this._selectionInside(target, sel)) raw = sel.toString();
    } catch { /* headless */ }
    if (!raw && target) raw = target.textContent || "";
    return raw.replace(/\s+/g, " ").trim();
  }

  _dropSelection() {
    let sel;
    try { sel = window.getSelection?.(); } catch { return; }
    if (!sel) return;
    try { sel.removeAllRanges(); } catch {}
    try { sel.empty?.(); } catch {}
  }

  // Android WebView draws selection handles outside the page. removeAllRanges
  // only dismisses them while the node is still user-select:text. Flipping
  // to none first leaves the handles on screen after the bar is gone.
  _clearNativeSelection(target) {
    let sel;
    try { sel = window.getSelection?.(); } catch { return; }
    if (!sel) return;
    this._dropSelection();
    try {
      if (target && typeof document.createRange === "function") {
        const range = document.createRange();
        const anchor = target.firstChild || target;
        range.setStart(anchor, 0);
        range.collapse(true);
        sel.addRange(range);
        this._dropSelection();
      }
    } catch { /* headless */ }
  }

  _leaveTextSelection() {
    const state = this._textSelect;
    if (!state) return;
    this._textSelect = null;
    this._selectSnap = null;
    document.removeEventListener("pointerdown", state.exit, true);
    const target = state.target;
    this._clearNativeSelection(target);
    // none, then one more clear, then drop the inline override so the
    // touch CSS (user-select:none without .text-selecting) owns it.
    try {
      if (target?.style) {
        target.style.webkitUserSelect = "none";
        target.style.userSelect = "none";
      }
    } catch {}
    this._dropSelection();
    target?.classList.remove("text-selecting");
    state.bar?.remove();
    try {
      if (target?.style) {
        target.style.webkitUserSelect = "";
        target.style.userSelect = "";
      }
    } catch {}
    this._dropSelection();
    try { requestAnimationFrame(() => this._dropSelection()); } catch {}
    try { if (document.activeElement === target) target.blur?.(); } catch {}
    const item = this.msgIndex.get(Number(state.row?.dataset?.msgid));
    if (item) this.vs?.onItemHeightDidChange?.(item);
  }

  _replyToSelection() {
    const msgId = Number(this._textSelect?.row?.dataset?.msgid);
    const fragment = (this._selectSnap || this._selectionText()).slice(0, 800);
    if (!fragment) return;
    this._leaveTextSelection();
    this._setReplyFragment(msgId, fragment);
  }

  _copySelection() {
    const text = this._selectSnap || this._selectionText();
    if (!text) return;
    this._leaveTextSelection();
    navigator.clipboard?.writeText(text);
    toast(t("Copied"));
  }

  _selectMessageText(msgId) {
    const row = this.listEl?.querySelector?.(`[data-msgid="${msgId}"]`);
    if (row) this._enterBubbleTextSelection(row);
  }

  // Issue #35. Mobile is the overlay column (max-width 720px) without a
  // fine pointer. A missing matchMedia (some node tests) does not invent
  // a phone — those tests opt in by stubbing matchMedia.
  _mobileGestures() {
    try {
      return matchMedia("(max-width: 720px)").matches
        && !matchMedia("(hover: hover) and (pointer: fine)").matches;
    } catch {
      return false;
    }
  }

  // Desktop already selects with the mouse and quotes through the hover
  // Reply pill. Same gate as the touch user-select:none rule. A missing
  // matchMedia (the node tests) still offers the item.
  _offerSelectText() {
    try {
      return !matchMedia("(hover: hover) and (pointer: fine)").matches;
    } catch {
      return true;
    }
  }

  // Select text (context menu, #36): native selection for this one bubble,
  // plus Reply / Copy / Close inside it. Touch keeps user-select:none until
  // .text-selecting (see the touch CSS near .bubble). The next pointerdown
  // outside the text and the bar exits. Re-entry tears the previous listener
  // down first so two bubbles are never selecting at once.
  _enterBubbleTextSelection(row) {
    this._leaveTextSelection();
    const target = row.querySelector(".msg-text");
    const bubble = row.querySelector(".bubble");
    if (!target || !bubble) return;
    target.classList.add("text-selecting");
    const bar = document.createElement("div");
    bar.className = "msg-select-bar";
    const addBtn = (label, onClick, keepSelection) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "msg-select-btn";
      b.textContent = label;
      b.addEventListener("pointerdown", e => {
        e.stopPropagation();
        // Reply and Copy read the span on click, so the tap must not
        // collapse it. Close must NOT preventDefault: that is what keeps
        // Android's selection handles up after the bar is gone.
        if (!keepSelection) return;
        this._selectSnap = this._selectionText();
        e.preventDefault();
      });
      b.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); onClick(); });
      bar.appendChild(b);
    };
    if (!this.readOnly) addBtn(t("Reply"), () => this._replyToSelection(), true);
    addBtn(t("Copy"), () => this._copySelection(), true);
    addBtn(t("Close"), () => this._leaveTextSelection(), false);
    bubble.insertBefore(bar, bubble.children?.[0] || null);
    const exit = (e) => {
      if (this._pointerInTextSelect(e.target)) return;
      this._leaveTextSelection();
    };
    this._textSelect = { row, target, bar, exit };
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch { /* headless/odd webview — the class still enables manual selection */ }
    document.addEventListener("pointerdown", exit, true);
    const item = this.msgIndex.get(Number(row.dataset.msgid));
    if (item) this.vs?.onItemHeightDidChange?.(item);
  }

  // Fill a shared-contact card's avatar, name and address from its vCard
  // attachment. Fire-and-forget: the card already shows the message summary.
  // Guarded at continuation time against account epoch and chat identity —
  // rows are cached across chat switches, so build-time sessions go stale.
  _hydrateVcardCard(row, m) {
    memoCardRpc(this._vcardMemo, `${this.core.accountId}:${m.id}`, () => this.core.parseVcard(m.filePath)).then(([c]) => {
      if (!this._isCurrent() || this.chat?.id !== m.chatId || !c) return;
      const card = row.querySelector(".vcard-card");
      const nameEl = row.querySelector("[data-vcard-name]");
      const subEl = row.querySelector("[data-vcard-sub]");
      const avEl = row.querySelector("[data-vcard-avatar]");
      if (!card) return;
      card.dataset.name = c.displayName || "";
      card.dataset.addr = c.addr || "";
      if (nameEl && c.displayName) nameEl.textContent = c.displayName;
      if (subEl && c.addr) { subEl.textContent = c.addr; subEl.hidden = false; }
      if (avEl) {
        if (c.profileImage) {
          // Base64 PHOTO sniffing: JPEG streams start "/9j/", PNG "iVBOR".
          const mime = c.profileImage.startsWith("iVBOR") ? "png" : "jpeg";
          const img = new Image();
          img.alt = "";
          img.src = `data:image/${mime};base64,${c.profileImage}`;
          avEl.replaceChildren(img);
        } else {
          avEl.textContent = (c.displayName || c.addr || "?").trim().charAt(0).toUpperCase();
          avEl.style.background = c.color || "#777";
        }
      }
    }).catch(() => {});
  }

  // #548: Copy image — the decrypted bytes as an image/png on the system
  // clipboard (the browser clipboard only accepts PNG, so non-PNG sources
  // are re-encoded through a canvas; photos are ≤2k since #509).
  async _copyImage(m) {
    const invoke = tauriInvoke();
    try {
      if (!m.filePath) throw new Error(t("This attachment isn't available yet"));
      if (isAndroid() && invoke) {
        // The WebView clipboard can't take images: the shell unseals the
        // attachment into a cache copy and clips it through the FileProvider.
        await invoke("copy_image_to_clipboard", { src: m.filePath, name: m.fileName || null, mime: m.fileMime || null });
        toast(t("Image copied"));
        return;
      }
      const blob = await (await fetch(fileUrl(m.filePath))).blob();
      let png = blob;
      if (blob.type !== "image/png") {
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext("2d").drawImage(bmp, 0, 0);
        bmp.close();
        png = await new Promise((resolve, reject) => canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("canvas encode failed"))), "image/png"));
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast(t("Image copied"));
    } catch (err) {
      errToast(t("Couldn't copy image: ") + (err?.message || err));
    }
  }

  // Tap on a shared-contact card: import the vCard and open the DM chat.
  async _openVcardContact(m) {
    try {
      const contactIds = await this.core.importVcard(m.filePath);
      const contactId = contactIds?.[0];
      if (!contactId) { toast(t("This contact card is empty")); return; }
      const chatId = await this.core.createChatByContactId(contactId);
      this.onOpenChat?.(Number(chatId));
    } catch (err) {
      errToast(t("Couldn't add contact: ") + (err?.message || err));
    }
  }

  /* ================= message actions ================= */

  _msgContextMenu(item, x, y, linkHref = "", target = null) {
    // The in-bubble select bar is up: long-press and right-click stay shut.
    if (this._textSelect) return;
    const session = this._session;
    if (!this._isCurrent(session) || this.msgIndex.get(item.msg.id) !== item) return;
    const m = item.msg;
    if (m.kind === "service") return;
    const chatRefBtn = target?.closest?.("button[data-chat-ref]");
    if (chatRefBtn) { this._chatRefMenu(chatRefBtn, x, y); return; }
    // Text-only mode (#300): covered content keeps no Download / Save sticker /
    // Show in folder actions (the reveal button on the bubble is the only path).
    const covered = coversMessage(m, this.chat) && !isItemRevealed(itemKey(this.core.accountId, m.id));
    const touch = this._offerSelectText();
    // Deleted (held for undo, or committing): nothing to reply to, forward,
    // download or resend. Delete commits it now instead of waiting for undo.
    if (this._tombstones.has(m.id)) return; // already deleted: nothing to act on
    const heldKey = this._deleteByMsg.get(m.id);
    if (heldKey != null) {
      const held = deletedMessageActions({
        onSelect: () => this._enterSelection(m.id),
        onInfo: () => this._showInfo(item),
        onDelete: () => this._commitDelete(heldKey),
      }).map(action => ({ ...action, onClick: () => { if (this._isCurrent(session)) return action.onClick(); } }));
      if (!touch) { this._showActionBar(item, "", held, false, session); return; }
      showMessageSheet({ reactions: [], items: held, ...this._sheetAnchor(m.id) });
      return;
    }
    const items = [];
    // #161: the gesture landed on a link — its URL gets the first actions.
    // Copy/open use the same cleaned URL a click would open (#89); Open rides
    // openHttp for strip + undo. Share is a phone gesture (the sheet's row) —
    // desktop copies.
    if (/^https?:/i.test(linkHref)) {
      const href = trackingStripEnabled() ? stripTrackingUrl(linkHref) : linkHref;
      const webShare = typeof navigator.share === "function" ? o => navigator.share(o) : null;
      items.push({ label: "Copy link", pair: "text", icon: ICO.copy, onClick: async () => {
        try { await copyLink(href, { clipboard: navigator.clipboard }); toast(t("Copied")); }
        catch (err) { errToast(t("Couldn't copy: ") + (err?.message || err)); }
      } });
      if (touch && canShareLink({ ua: navigator.userAgent, hasInvoke: !!tauriInvoke(), hasWebShare: !!webShare })) {
        items.push({ label: "Share link", pair: "text", icon: ICO.share, onClick: async () => {
          try { await shareLink(href, { ua: navigator.userAgent, invoke: tauriInvoke(), webShare }); }
          catch (err) { errToast(t("Couldn't share: ") + (err?.message || err)); }
        } });
      }
      items.push({ label: "Open link", pair: "text", icon: ICO.openLink, onClick: () => openHttp(linkHref) });
    }
    // No reply without a composer (read-only chats).
    if (!this.readOnly) items.push({ label: "Reply", pair: "send", icon: ICO.reply, onClick: () => this._setReply(item) });
    const replyN = this._replyCountFor(m.id);
    if (replyN > 0) items.push({ label: "Show replies", icon: ICO.thread, onClick: () => this._showReplies(m) });
    // Core mirrors these guards (own + plain text + non-empty); the menu just
    // hides the entry where the core would refuse. P2P chats keep a separate
    // message store — no edit there yet.
    if (canEditMsg(m, this.chat)) items.push({ label: "Edit", pair: "own", icon: ICO.edit, onClick: () => this._setEdit(item) });
    if (!covered && !this.chat?.isP2p && m.viewtype === "sticker" && m.from !== 1 && m.filePath) {
      items.push({
        label: "Save sticker", short: t("Sticker"), pair: "file", icon: ICO.download,
        onClick: () => {
          this.core.saveSticker(m.id).then(() => toast(t("Sticker saved"))).catch((err) => errToast(t("Couldn't save: ") + (err.message || err)));
        },
      });
    }
    // Image, video, and file bubbles. Stickers keep Save sticker. A file that
    // is still on the server (downloadState not Done) is fetched first.
    // Images say "Save image" (the user reads the menu, not transports) and
    // get Copy image (#548): the decrypted bytes go to the clipboard as PNG
    // through the blobfile URL — desktop only, the PWA has no image
    // clipboard write on http.
    // Android's WebView clipboard only carries text — the bytes go through
    // the native copy_image_to_clipboard command (ClipData over the
    // FileProvider) instead of navigator.clipboard.
    const canCopyImage = isAndroid() ? !!tauriInvoke()
      : typeof navigator !== "undefined" && !!navigator.clipboard?.write;
    if (!covered && m.viewtype === "image" && tauriInvoke() && canCopyImage
      && m.filePath && (!m.downloadState || m.downloadState === "Done")) {
      items.push({
        label: "Copy image", short: t("Copy"), pair: "file", icon: ICO.copy, menuId: "copy-image",
        onClick: () => this._copyImage(m),
      });
    }
    if (!covered && m.viewtype === "image"
      && (m.filePath || (m.downloadState && m.downloadState !== "Done"))) {
      items.push({
        label: "Save image", short: t("Save"), pair: "file", icon: ICO.download, menuId: "save-image",
        onClick: () => this._saveAttachment(m.id),
      });
    }
    if (!covered && (m.viewtype === "video" || m.viewtype === "file")
      && (m.filePath || (m.downloadState && m.downloadState !== "Done"))) {
      items.push({
        label: "Download", short: t("Download"), pair: "file", icon: ICO.download, menuId: "download",
        onClick: () => this._saveAttachment(m.id),
      });
    }
    // #279: desktop only, downloaded files only.
    if (!covered && (m.viewtype === "image" || m.viewtype === "video" || m.viewtype === "file")
      && m.filePath && (!m.downloadState || m.downloadState === "Done") && canShowInFolder()) {
      items.push({
        label: "Show in folder", short: t("Folder"), pair: "file", icon: ICO.folder,
        onClick: () => showAttachmentInFolder(m.filePath, m.fileName, { mime: m.fileMime || null }),
      });
    }
    // #454: a received folder zip (p2p chats send folders this way) — extract
    // next to the archive via the shell, honoring the stored relative paths.
    if (!covered && this.chat?.isP2p && m.viewtype === "file"
      && m.filePath && (!m.downloadState || m.downloadState === "Done")
      && String(m.fileName || "").toLowerCase().endsWith(".zip")
      && tauriInvoke()) {
      items.push({
        label: "Extract here", short: t("Extract"), pair: "file", icon: ICO.folder,
        onClick: () => this._extractFolderZip(m),
      });
    }
    // Local P2P groups: no pin / forward / save / react / delete (relay-core
    // features the mesh engine has no equivalent for).
    const p2pg = !!this.chat?.isP2pGroup;
    if (this.core.pinMessage && !p2pg && !this.readOnly && adminCaps(this.chat).canPin) {
      items.push({
        label: m.pinned ? t("Unpin") : t("Pin"),
        pair: "keep",
        icon: ICO.pin,
        onClick: () => {
          this.core.pinMessage(m.id, !m.pinned)
            .then(() => { m.pinned = !m.pinned; return this._refreshPinnedBar(); })
            .catch((err) => errToast((m.pinned ? t("Couldn't unpin: ") : t("Couldn't pin: ")) + (err.message || err)));
        },
      });
    }
    // Captions count: any bubble with text can enter selection mode. Copy
    // text stays whole-message and plain-text only. Touch only — desktop
    // uses the mouse and the floating Reply chip.
    if (m.viewtype === "text" && m.text) items.push({ label: "Copy text", short: t("Copy"), pair: "text", icon: ICO.copy, onClick: () => { navigator.clipboard?.writeText(xferVisibleText(m.text)); toast(t("Copied")); } });
    // #924: "#V<8hex>" message mention. Core answers null when the message
    // has no Message-ID; the copy then reports it. Local P2P chats keep
    // their own store without Message-IDs.
    if (!this.chat?.isP2p && typeof this.core.getMessageRef === "function" && !m.isInfo) {
      items.push({ label: "Copy message link", pair: "text", icon: ICO.copy, onClick: () => this._copyMessageMention(m) });
    }
    if (m.text && touch) items.push({ label: "Select text", pair: "text", icon: ICO.selectText, onClick: () => this._selectMessageText(m.id) });
    if (!p2pg) items.push(
      { label: "Forward", pair: "send", icon: ICO.forward, onClick: () => this._forward([m.id]) },
    );
    // Resend: re-queues the own message through the pipeline (core
    // resend_messages flips it back to OutPending and retransmits —
    // recipients get a duplicate). The core rejects info/drafts/pending
    // messages with an error, which _resendMessage toasts. P2P chats retry
    // through their own engine paths, not the core.
    if (!this.chat?.isP2p && m.from === 1) items.push({ label: "Resend", pair: "own", icon: ICO.resend, onClick: () => this._resendMessage(m) });
    if (!this.chat?.isP2p && m.from === 1 && m.state === "failed") {
      items.push({
        label: "Retry with another relay", pair: "own", icon: ICO.otherRelay,
        onClick: () => this._retryOtherRelay(m),
      });
    }
    if (!p2pg) items.push(
      { label: "Save to Saved Messages", short: t("Save"), pair: "keep", icon: ICO.star, onClick: async () => {
        try {
          await this.core.starMessages(session.chatId, [m.id]);
          if (!this._isCurrent(session)) return;
          toast(t("Saved"));
          this.onChatsChanged();
        } catch (err) {
          if (this._isCurrent(session)) errToast(t("Couldn't save message: ") + (err.message || err));
        }
      } },
    );
    // Reactions live at the top of the desktop menu (the row the mobile
    // sheet shows) and in the touch sheet's own row — no React item either way.
    const canReact = !this.chat?.isP2p; // local chats carry no reactions
    items.push({ label: "Select", pair: "meta", icon: ICO.select, onClick: () => this._enterSelection(m.id) });
    items.push({ label: "Info", pair: "meta", icon: ICO.info, onClick: () => this._showInfo(item) });
    // Touch sheet: Delete turns into Cancel / Delete for me / for everyone in
    // place (inlineConfirm); the desktop bar keeps the modal (onClick).
    if (!p2pg) items.push("-", {
      label: "Delete", icon: ICO.trash, danger: true, onClick: () => this._delete([m.id]),
      inlineConfirm: { canForAll: this._canDeleteForAll([m.id]), onChoose: (choice) => this._applyDeleteChoice(session, [m.id], choice) },
    });
    const guarded = items.map(action => action === "-" ? action : {
      ...action, onClick: () => { if (this._isCurrent(session)) return action.onClick(); },
    });
    if (!touch) {
      this._showActionBar(item, linkHref, guarded, canReact, session);
      return;
    }
    const buckets = new Map(SHEET_PAIRS.map(k => [k, []]));
    const tail = [];
    for (const action of guarded) {
      if (action === "-") continue;
      (action.pair && buckets.has(action.pair) ? buckets.get(action.pair) : tail).push(action);
    }
    // Every link the bubble renders (markdown, bare domains), tracker-stripped
    // and deduped, for the sheet's "Show links" list. renderMarkdown builds
    // anchors as `<a href="…">`, so the hrefs come straight off that string —
    // no DOM needed. The single pressed link skips the list: its items are
    // already above.
    const links = [];
    if (m.text) {
      for (const mm of renderMarkdown(m.text).matchAll(/<a href="([^"]*)"/g)) {
        const raw = unescapeHtml(mm[1]);
        if (!/^https?:/i.test(raw)) continue;
        const clean = trackingStripEnabled() ? stripTrackingUrl(raw) : raw;
        if (!links.includes(clean)) links.push(clean);
      }
    }
    const pressedClean = /^https?:/i.test(linkHref || "")
      ? (trackingStripEnabled() ? stripTrackingUrl(linkHref) : linkHref) : "";
    const allowNote = canReact && this.chat?.chatType !== "OutBroadcast" && this.chat?.chatType !== "InBroadcast";
    showMessageSheet({
      reactions: canReact ? SHEET_REACTIONS : [],
      selected: myReaction(m.reactions),
      selectedNote: myReactionNote(m.reactions),
      allowNote,
      onReact: (emoji, note) => { if (this._isCurrent(session)) return this._toggleReaction(session.chatId, m.id, emoji, note); },
      items: [...SHEET_PAIRS.flatMap(k => buckets.get(k)), ...tail],
      links: links.length && !(links.length === 1 && links[0] === pressedClean) ? links : [],
      onOpenLink: (url) => openHttp(url),
      ...this._sheetAnchor(m.id),
    });
  }

  // Tablet popover anchor (ui.js wantsMessagePop): the bubble rect and the
  // chat pane's visible list area — right of the chat list, under the header,
  // above the composer (the glass composer overlaps the list, so its top wins).
  // With CSS anchor positioning only the bubble is passed: main.css anchors
  // the popover to it and clamps to #chat-view / #history-scroll /
  // #main-composer by anchor name, so nothing is measured here.
  _sheetAnchor(msgId) {
    const rowEl = this.listEl?.querySelector?.(`[data-msgid="${msgId}"]`);
    const bubble = rowEl?.querySelector?.(".bubble");
    if (bubble && this.scrollEl && anchorPositioningSupported()) {
      return { anchorEl: bubble, own: rowEl.classList?.contains?.("out") || false };
    }
    const anchor = bubble?.getBoundingClientRect?.() || null;
    const list = this.scrollEl?.getBoundingClientRect?.();
    if (!anchor || !list) return {};
    const pane = document.getElementById("chat-view")?.getBoundingClientRect?.() || list;
    const comp = document.getElementById("main-composer");
    const compTop = comp && !comp.hidden ? comp.getBoundingClientRect?.()?.top : null;
    const bottom = compTop > list.top ? Math.min(list.bottom, compTop) : list.bottom;
    return {
      anchor,
      bounds: { left: Math.max(pane.left, list.left), right: Math.min(pane.right, list.right), top: list.top, bottom },
      own: rowEl.classList?.contains?.("out") || false,
    };
  }

  // Desktop message menu as the bubble action bar: chips anchored above the
  // bubble (⋮ hover chip and right-click both land here). Touch keeps the
  // sheet. The bar closes on any outside tap, another popup, chat switch, or
  // scroll — it does not follow the bubble while scrolling.
  _showActionBar(item, linkHref, guarded, canReact, session) {
    const m = item.msg;
    this._barCleanup?.();
    this._barFor = m.id;
    // Reply stays on the hover pill beside the ⋮ — a second one in the bar
    // (visible whenever the bar is open) is noise.
    const barItems = guarded.filter(a => a === "-" || a.label !== "Reply");
    const rowEl = this.listEl?.querySelector(`[data-msgid="${m.id}"]`);
    const anchor = rowEl?.querySelector(".bubble")?.getBoundingClientRect() || null;
    // The bar anchors right over this row's hover chips — hide them until
    // it closes, or it swallows their clicks.
    rowEl?.classList.add("bar-open");
    const allowNote = canReact && this.chat?.chatType !== "OutBroadcast" && this.chat?.chatType !== "InBroadcast";
    const close = showActionBar({
      items: barItems,
      reactions: canReact ? SHEET_REACTIONS : [],
      selected: myReaction(m.reactions),
      selectedNote: myReactionNote(m.reactions),
      allowNote,
      onReact: (emoji, note) => { if (this._isCurrent(session)) return this._toggleReaction(session.chatId, m.id, emoji, note); },
      anchor,
      own: rowEl?.classList.contains("out") || false,
      scrollEl: this.scrollEl,
      onClosed: () => { rowEl?.classList.remove("bar-open"); this._barCleanup = null; },
    });
    this._barCleanup = close;
  }

  // Own-reaction toggle with optimistic chips. Same emoji removes ours
  // (send_reaction []), another replaces it. On error the chips roll back.
  async _toggleReaction(chatId, msgId, emoji, note = null) {
    const session = this._session;
    const item = this.msgIndex.get(msgId);
    const before = item?.msg;
    const plan = reactionToggle(before?.reactions, emoji, note);
    const live = () => this._isCurrent(session) && this.chat?.id === chatId && this.msgIndex.get(msgId)?.msg;
    if (before) this.onMsgUpdated(chatId, { ...before, reactions: plan.reactions });
    try {
      if (this.core.setReaction) {
        if (plan.note) await this.core.setReaction(chatId, msgId, plan.send, plan.note);
        else await this.core.setReaction(chatId, msgId, plan.send);
      } else if (plan.removing) await this.core.clearReaction(msgId);
      else if (plan.note) await this.core.addReaction(chatId, msgId, emoji, plan.note);
      else await this.core.addReaction(chatId, msgId, emoji);
    } catch (err) {
      const cur = live();
      if (before && cur) this.onMsgUpdated(chatId, { ...cur, reactions: before.reactions });
      if (this._isCurrent(session)) errToast((plan.removing ? t("Couldn't remove reaction: ") : t("Couldn't react: ")) + (err?.message || err));
    }
    return plan;
  }

  _showInfo(item) {
    const m = item.msg;
    const grp = !!this.chat?.isP2pGroup;
    // Seen is the recipient MDN (outgoing) or this device having opened it (incoming).
    let state = messageInfoState(m);
    if (m.state === "failed" && m.error) state += `: ${failReason(m.error)}`;
    // Local groups: who has it, per member ("Bob ✓  Cal ✗").
    const deliveryRows = Array.isArray(m.delivery) && m.delivery.length
      ? `<div class="info-row"><span class="k">${escapeHtml(t("Delivered"))}</span><span class="v">${escapeHtml(t("{n} of {total}", { n: m.delivery.filter(d => d.delivered).length, total: m.delivery.length }))}</span></div>`
        + m.delivery.map(d => `<div class="info-row"><span class="k" style="padding-left:12px">${escapeHtml(d.name)}</span><span class="v">${d.delivered ? `${ICON.tick1} ${escapeHtml(t("received"))}` : d.sending ? `… ${escapeHtml(t("sending"))}` : `${ICON.close} ${escapeHtml(t("not yet"))}`}${d.retryable ? ` <button type="button" class="btn-text" data-retry-member="${escapeAttr(d.id)}">${escapeHtml(t("Retry"))}</button>` : ""}</span></div>`).join("")
        + (m.delivery.some(d => d.retryable) ? `<div class="info-row"><span class="k">${escapeHtml(t("Files"))}</span><span class="v">${escapeHtml(t("go only to members who are online when you send. Retry sends it again to that member."))}</span></div>` : "")
      : "";
    const info = showModal({
      title: "Message info",
      body: `
      <div class="info-row"><span class="k">${escapeHtml(t("Type"))}</span><span class="v">${escapeHtml(m.viewtype)}</span></div>
      <div class="info-row"><span class="k">${escapeHtml(t("From"))}</span><span class="v">${escapeHtml(m.fromContact?.name || "")}</span></div>
      <div class="info-row"><span class="k">${escapeHtml(t("Sent"))}</span><span class="v">${escapeHtml(formatDateTime(m.sentTs || m.ts))}</span></div>
      <div class="info-row"><span class="k">${escapeHtml(t("Received"))}</span><span class="v">${escapeHtml(m.receivedTs ? formatDateTime(m.receivedTs) : "—")}</span></div>
      ${m.viewtype === "webxdc" ? `<div class="info-row"><span class="k">${escapeHtml(t("Last app update"))}</span><span class="v">${escapeHtml(m.receivedTs ? formatDateTime(m.receivedTs) : "—")}</span></div>` : ""}
      <div class="info-row"><span class="k">${escapeHtml(t("State"))}</span><span class="v">${escapeHtml(state)}</span></div>
      ${m.sentVia ? `<div class="info-row"><span class="k">${escapeHtml(t("Sent via"))}</span><span class="v">${escapeHtml(m.sentVia)}</span></div>` : ""}
      <div class="info-reacts" data-reacts hidden></div>
      ${deliveryRows}
      ${lufiUploadFor(this.core.accountId, m.id) || cryptexUploadFor(this.core.accountId, m.id) ? `<div data-largefile hidden></div>` : ""}
      <div class="info-row"><span class="k">${escapeHtml(t("Database ID"))}</span><span class="v">#${escapeHtml(m.id)}</span></div>
      <div class="info-row wrap"><span class="k">Message-ID</span><span class="v" data-mid>…</span></div>
      <div class="info-row wrap"><span class="k">${escapeHtml(t("Server URL"))}</span><span class="v" data-servers>…</span></div>`,
    });
    // Lazy (fix 5): large-file.js (+ lufi.js, sjcl) only when this message
    // carries one of our uploads.
    if (lufiUploadFor(this.core.accountId, m.id)) import("./large-file.js").then((lf) => {
      const slot = info.modal.querySelector("[data-largefile]");
      if (!slot || !info.modal.isConnected) return;
      slot.insertAdjacentHTML("afterend", lf.largeFileInfoHtml(lufiUploadFor(this.core.accountId, m.id)));
      slot.remove();
      lf.wireLargeFileInfo(info.modal, this.core.accountId, m.id);
    }).catch(() => {});
    else if (cryptexUploadFor(this.core.accountId, m.id)) import("./large-file.js").then((lf) => {
      const slot = info.modal.querySelector("[data-largefile]");
      if (!slot || !info.modal.isConnected) return;
      slot.insertAdjacentHTML("afterend", lf.cryptexInfoHtml(cryptexUploadFor(this.core.accountId, m.id)));
      slot.remove();
      lf.wireCryptexInfo(info.modal, this.core.accountId, m.id);
    }).catch(() => {});
    const reactBox = info.modal.querySelector("[data-reacts]");
    const paintReactions = (payload) => {
      if (!reactBox || !info.modal.isConnected) return;
      const html = messageInfoReactions(payload);
      reactBox.hidden = !html;
      reactBox.innerHTML = html;
      reactBox.querySelectorAll("[data-react]").forEach(chip => chip.addEventListener("click", () => {
        if (this.chat && !this.chat.isP2p) this._toggleReaction(this.chat.id, m.id, chip.dataset.react);
      }));
    };
    const fromMsg = m.reactions?.length
      ? { reactions: m.reactions.map(r => ({ emoji: r.emoji, count: r.count, isFromSelf: !!r.mine })), reactionsByContact: {} }
      : null;
    if (grp || this.chat?.isP2p || !this.core.getMessageReactions) paintReactions(fromMsg);
    else this.core.getMessageReactions(m.id).then(paintReactions).catch(() => paintReactions(fromMsg));
    info.modal.querySelectorAll("[data-retry-member]").forEach(btn => btn.addEventListener("click", () => {
      btn.disabled = true;
      btn.textContent = t("Retrying…");
      this._lcRetryTransfer(m, btn.dataset.retryMember);
    }));
    const midEl = info.modal.querySelector("[data-mid]");
    const urlEl = info.modal.querySelector("[data-servers]");
    const paintInfo = (extra) => {
      if (!info.modal.isConnected) return;
      if (midEl) midEl.textContent = extra?.rfc724Mid || "—";
      const lines = (extra?.serverUrls || []).map(formatServerUrl).filter(Boolean);
      if (urlEl) urlEl.textContent = lines.join("\n") || "—";
    };
    // Local chats have no IMAP row. Demo core has no getMessageInfo.
    if (this.chat?.isP2p || !this.core.getMessageInfo) { paintInfo(null); return; }
    this.core.getMessageInfo(m.id).then(paintInfo).catch(() => paintInfo(null));
  }

  async _delete(ids) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    // Mirror the official Delta Chat desktop dialog: "Delete for everyone"
    // is offered only when the core can honor it — self-sent messages in an
    // encrypted chat that isn't self-talk (delete_messages_for_all rules).
    const choice = await confirmDeleteMessagesModal(ids.length, this._canDeleteForAll(ids));
    this._applyDeleteChoice(session, ids, choice);
  }

  _canDeleteForAll(ids) {
    const msgs = ids.map(id => this.msgIndex.get(id)?.msg).filter(Boolean);
    return msgs.length === ids.length
      && this.chat?.kind !== "saved"
      && this.chat?.encrypted !== false
      && msgs.every(m => adminCaps(this.chat).canDeleteForAll(m.from));
  }

  // Shared by the modal and the phone sheet's inline Delete row.
  _applyDeleteChoice(session, ids, choice) {
    if (!choice || !this._isCurrent(session)) return;
    this._holdDelete(session, ids, choice === "everyone");
    if (this._isCurrent(session)) this.exitSelection();
  }

  // Swap the bubble for a same-height tombstone. The core delete waits until
  // the undo bar finishes, so a mis-tap can put the message back. One batch
  // shares one clock: Undo on any of them restores all of them.
  _holdDelete(session, ids, forAll) {
    ids = ids.filter(id => this.msgIndex.has(id) && !this._deleteByMsg.has(id));
    if (!ids.length || !this._isCurrent(session)) return;
    const key = ++this._deleteSeq;
    const batch = {
      key, ids, forAll: !!forAll, session,
      chatId: session.chatId,
      accountId: session.accountId,
      ms: this.deleteUndoMs,
      started: Date.now(),
      heights: new Map(),
      committing: false,
      timer: null,
    };
    for (const id of ids) {
      const h = this._bubbleHeight(id);
      if (h) batch.heights.set(id, h);
      this._deleteByMsg.set(id, key);
    }
    this._deleteBatches.set(key, batch);
    batch.timer = setTimeout(() => { this._commitDelete(key); }, batch.ms);
    this._repaintMsgs(ids);
  }

  _bubbleHeight(id) {
    const bubble = this.listEl?.querySelector?.(`[data-msgid="${id}"]`)?.querySelector?.(".bubble");
    const h = bubble?.getBoundingClientRect?.().height || 0;
    return h > 0 ? Math.round(h) : 0;
  }

  _undoDelete(id) {
    const key = this._deleteByMsg.get(id);
    const batch = key == null ? null : this._deleteBatches.get(key);
    if (!batch || batch.committing) return;
    const ids = batch.ids;
    this._forgetBatch(key);
    this._repaintMsgs(ids);
  }

  // A committing batch keeps its key (for the RPC) but its rows render as
  // tombstones: drop the per-message hold so _renderMsgItem picks the
  // compact branch.
  _forgetBatchHolds(batch) {
    for (const id of batch.ids) if (this._deleteByMsg.get(id) === batch.key) this._deleteByMsg.delete(id);
  }

  // Held (original-height) tombstone -> compact row. Height animates
  // ~180 ms (none under prefers-reduced-motion); the scroller is told once,
  // after the final height. A row above the viewport collapses instantly
  // with a matching scrollTop shift so the visible content doesn't move.
  _collapseTombstones(ids) {
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const id of ids) {
      const item = this.msgIndex.get(id);
      if (!item) continue;
      const oldRow = this.listEl?.querySelector?.(`[data-msgid="${id}"]`);
      const fromH = oldRow?.getBoundingClientRect?.().height || 0;
      const above = !!(oldRow && this.scrollEl
        && oldRow.getBoundingClientRect().bottom <= this.scrollEl.getBoundingClientRect().top);
      this._rowCache.delete(item.key);
      this._rowSigCache.delete(item.key);
      if (!oldRow) continue; // not mounted: it renders compact when it is
      const fresh = this._buildItem(item);
      oldRow.replaceWith(fresh);
      this._rowCache.set(item.key, fresh);
      this._rowSigCache.set(item.key, this._rowCacheSig(item));
      const toH = fresh.getBoundingClientRect?.().height || 0;
      const done = () => this.vs?.onItemHeightDidChange?.(item);
      if (above) {
        if (this.scrollEl && fromH > toH) this.scrollEl.scrollTop -= fromH - toH;
        done();
        continue;
      }
      if (reduce || !(fromH > toH) || typeof fresh.animate !== "function") { done(); continue; }
      fresh.style.overflow = "hidden";
      const anim = fresh.animate([{ height: `${fromH}px` }, { height: `${toH}px` }], { duration: 180, easing: "ease-out" });
      let settled = false;
      const finish = () => { if (settled) return; settled = true; fresh.style.overflow = ""; done(); };
      anim.onfinish = finish;
      anim.oncancel = finish;
    }
  }

  _forgetBatch(key) {
    const batch = this._deleteBatches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    this._deleteBatches.delete(key);
    for (const id of batch.ids) {
      if (this._deleteByMsg.get(id) === key) this._deleteByMsg.delete(id);
    }
  }

  // A remote or ephemeral delete drops the hold so we don't delete twice.
  _releaseHolds(ids) {
    const keys = new Set();
    for (const id of ids) {
      const key = this._deleteByMsg.get(id);
      if (key == null) continue;
      this._deleteByMsg.delete(id);
      keys.add(key);
    }
    for (const key of keys) {
      const batch = this._deleteBatches.get(key);
      if (!batch) continue;
      batch.ids = batch.ids.filter(id => this._deleteByMsg.get(id) === key);
      if (!batch.ids.length) this._forgetBatch(key);
    }
  }

  _repaintMsgs(ids) {
    for (const id of ids) {
      const item = this.msgIndex.get(id);
      if (!item) continue;
      this._rowCache.delete(item.key);
      this._rowSigCache.delete(item.key);
      const row = this.listEl?.querySelector?.(`[data-msgid="${id}"]`);
      if (!row) continue;
      const fresh = this._buildItem(item);
      row.replaceWith(fresh);
      this._rowCache.set(item.key, fresh);
      this._rowSigCache.set(item.key, this._rowCacheSig(item));
      this.vs?.onItemHeightDidChange?.(item);
    }
  }

  // Leaving the chat commits a confirmed delete. The RPC captures accountId
  // at call time, so this must run before the account id changes.
  _flushPendingDeletes() {
    for (const key of [...this._deleteBatches.keys()]) {
      const batch = this._deleteBatches.get(key);
      if (!batch || batch.committing) continue;
      clearTimeout(batch.timer);
      this._commitDelete(key);
    }
  }

  async _commitDelete(key) {
    const batch = this._deleteBatches.get(key);
    if (!batch || batch.committing) return;
    if (String(this.core.accountId) !== String(batch.accountId)) {
      this._forgetBatch(key);
      return;
    }
    batch.committing = true;
    clearTimeout(batch.timer);
    // Undo window over: collapse to the compact one-line row.
    for (const id of batch.ids) this._tombstones.add(id);
    this._forgetBatchHolds(batch);
    this._collapseTombstones(batch.ids);
    try {
      await this.core.deleteMessages(batch.chatId, batch.ids, { forAll: batch.forAll });
    } catch (err) {
      const ids = batch.ids;
      this._forgetBatch(key);
      for (const id of ids) this._tombstones.delete(id);
      this._repaintMsgs(ids);
      if (String(this.core.accountId) === String(batch.accountId)) {
        errToast(t("Couldn't delete messages: ") + (err.message || err), 4500);
      }
      return;
    }
    const ids = batch.ids;
    this._forgetBatch(key);
    if (this._isCurrent(batch.session)) {
      this.exitSelection();
      this.onChatsChanged();
    }
    // The rows stay as compact tombstones for this session (onMsgsDeleted
    // keeps tombstoned ids); reopening the chat no longer lists them.
  }

  _forward(ids) {
    this.onForward(ids);
  }

  /* ================= selection mode ================= */

  _enterSelection(msgId) {
    this.selection.add(msgId);
    this._applySelectionUI();
  }

  _toggleSelect(msgId, row) {
    if (this.selection.has(msgId)) this.selection.delete(msgId);
    else this.selection.add(msgId);
    row?.classList.toggle("selected", this.selection.has(msgId));
    const box = row?.querySelector(".msg-checkbox");
    if (box) box.checked = this.selection.has(msgId);
    if (!this.selection.size) this.exitSelection();
    else document.getElementById("sel-count").textContent = this.selection.size;
  }

  _applySelectionUI() {
    document.getElementById("selection-bar").hidden = this.selection.size === 0;
    // Local P2P groups: no forward / save / delete (see the context menu).
    const noGroupActs = !!this.chat?.isP2pGroup;
    for (const act of ["forward", "star", "delete"]) {
      const b = document.querySelector(`.sel-actions [data-sel="${act}"]`);
      if (b) b.hidden = noGroupActs;
    }
    document.getElementById("chat-head-actions").style.visibility = this.selection.size ? "hidden" : "";
    document.getElementById("sel-count").textContent = this.selection.size;
    for (const row of this.listEl.querySelectorAll(".msg-row[data-msgid]")) {
      const id = Number(row.dataset.msgid);
      row.classList.add("selectable");
      row.classList.toggle("selected", this.selection.has(id));
      if (!row.querySelector(".msg-checkbox")) {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "msg-checkbox";
        cb.setAttribute("aria-label", t("Select message"));
        cb.checked = this.selection.has(id);
        // Insert beside the message, never at the row top: a prepend puts
        // the checkbox on the day chip's line, and the 100%-wide chip wraps
        // to the line below it — the checkmark then floats over the previous
        // message and the row grows past the scroller's height cache. The
        // fresh-render path builds chip, unread-sep, checkbox, avatar, bubble
        // in that order; this in-place path must match it. Service rows ride
        // inside a block .msg-row.day-first wrapper — target the inner row.
        // Direct children only: insertBefore throws NotFoundError on a deeper
        // descendant (e.g. the velta-avatar inside a group-call card in .bubble).
        const inner = (row.classList.contains("day-first")
          && [...row.children].find(c => c.classList?.contains("msg-row"))) || row;
        const anchor = [...inner.children].find(el =>
          el.tagName === "VELTA-AVATAR" || el.classList.contains("bubble") || el.classList.contains("service-msg")
        ) || null;
        inner.insertBefore(cb, anchor);
      }
    }
  }

  exitSelection() {
    this.selection.clear();
    document.getElementById("selection-bar").hidden = true;
    document.getElementById("chat-head-actions").style.visibility = "";
    for (const row of this.listEl.querySelectorAll(".msg-row")) {
      row.classList.remove("selectable", "selected");
      row.querySelector(".msg-checkbox")?.remove();
    }
  }

  _bindSelectionBar() {
    document.getElementById("btn-sel-close").addEventListener("click", () => this.exitSelection());
    document.querySelector(".sel-actions").addEventListener("click", async e => {
      const session = this._session;
      if (!this._isCurrent(session) || !this.chat) return;
      const btn = e.target.closest("[data-sel]");
      if (!btn) return;
      const ids = [...this.selection];
      const act = btn.dataset.sel;
      if (act === "reply") {
        const item = this.msgIndex.get(ids[0]);
        if (item) this._setReply(item);
        this.exitSelection();
      } else if (act === "forward") this._forward(ids);
      else if (act === "copy") {
        const texts = ids.map(id => xferVisibleText(this.msgIndex.get(id)?.msg.text || "")).filter(Boolean);
        navigator.clipboard?.writeText(texts.join("\n"));
        toast(t("Copied {n} messages", { n: texts.length }));
        this.exitSelection();
      } else if (act === "star") {
        try {
          await this.core.starMessages(session.chatId, ids);
          if (!this._isCurrent(session)) return;
          toast(t("Saved to Saved Messages"));
          this.exitSelection();
          this.onChatsChanged();
        } catch (err) {
          if (this._isCurrent(session)) errToast(t("Couldn't save messages: ") + (err.message || err));
        }
      } else if (act === "delete") this._delete(ids);
      else if (act === "info") {
        const item = this.msgIndex.get(ids[0]);
        if (item) this._showInfo(item);
      }
    });
  }

  /* ================= reply ================= */

  _setReply(item) {
    if (this.readOnly) return;
    if (!this._isCurrent() || this.msgIndex.get(item.msg.id) !== item) return;
    this.replyTo = item.msg;
    this.replyFragment = null;
    this._renderReplyPreview();
    document.getElementById("composer-input").focus();
  }

  async _setEdit(item) {
    if (!this._isCurrent() || this.msgIndex.get(item.msg.id) !== item) return;
    // A staged attachment would make _send() post new media instead of the
    // edit; caption edits keep the ORIGINAL attachment (core edits text only).
    if (this.pendingMedia || !canEditMsg(item.msg, this.chat)) return;
    let full = null;
    if (item.msg.textTruncated) {
      // Fetch full DB text on demand — never prefill the [...] preview.
      const token = (this._editPrefillToken || 0) + 1;
      this._editPrefillToken = token;
      const session = this._session;
      try {
        full = typeof this.core.getMessageFullText === "function"
          ? await this.core.getMessageFullText(item.msg.id)
          : null;
      } catch {
        full = null;
      }
      if (token !== this._editPrefillToken || !this._isCurrent(session) || this.msgIndex.get(item.msg.id) !== item || this.pendingMedia) return;
      if (typeof full !== "string" || !full) {
        toast(t("Couldn't load."));
        return;
      }
    }
    this.replyTo = null;
    this.replyFragment = null;
    this.editingMsg = item.msg;
    this._renderReplyPreview();
    const input = document.getElementById("composer-input");
    input.value = editPrefillText(item.msg, full);
    input.dispatchEvent(new Event("input", { bubbles: true })); // regrow textarea
    input.focus();
  }

  // Fragment quote: reply referencing only the selected span of a bubble's
  // text. Travels in native MessageData.quoted_text (core set_quote_text →
  // m.quote JustText on both sides). "> " lines in body get a leading blank
  // line from mimefactory's user-quote guard, so they stay in m.text with
  // m.quote = null instead of populating native quote metadata.
  _setReplyFragment(msgId, fragment) {
    if (this.readOnly) return;
    const item = this.msgIndex.get(msgId) || this.items.find(i => i.type === "msg" && i.msg.id === msgId);
    if (!item || !this._isCurrent()) return;
    this.replyTo = item.msg;
    this.replyFragment = fragment;
    this._renderReplyPreview();
    document.getElementById("composer-input").focus();
  }

  _renderReplyPreview() {
    const bar = document.getElementById("reply-preview");
    if (!this.replyTo && !this.editingMsg) { bar.hidden = true; syncChatViewState(); return; }
    bar.hidden = false;
    syncChatViewState();
    // Thread mode locks the composer: the quote-bar X hides (the exit is the
    // panel's "Back to chat", which clears the quote with it).
    document.getElementById("btn-reply-close").hidden = !!this.thread;
    if (this.editingMsg) {
      document.getElementById("reply-name").textContent = t("Editing message");
      document.getElementById("reply-text").textContent = this.editingMsg.text || "";
      return;
    }
    document.getElementById("reply-name").textContent = this.replyTo.fromContact?.name || t("You");
    document.getElementById("reply-text").textContent = this.replyFragment
      ? "“" + this.replyFragment + "”"
      : xferVisibleText(this.replyTo.text || this.replyTo.viewtype);
  }

  // The hover track (Reply pill + ⋮ action chip) is built lazily on a row's
  // first pointerover (delegated listener in _createScroller) instead of at
  // render: a freshly rendered list carries no per-bubble buttons. Once
  // mounted, the track stays with the (virtual-scroller managed, LRU-cached)
  // row. Clicks are delegated through the row's ev.click.
  _ensureHoverTrack(row) {
    const bubble = row?.querySelector?.(".bubble");
    if (!bubble) return null;
    const mounted = bubble.querySelector(".msg-hover-reply-track");
    if (mounted) return mounted;
    // Selection mode and Select-text mode own the bubble — no hover chrome
    // (the .selectable / chat-read-only CSS rules stay as the fallback for
    // tracks mounted before the mode started).
    if (this.selection.size || this._textSelect) return null;
    const track = document.createElement("div");
    track.className = "msg-hover-reply-track";
    if (!this.readOnly) {
      // The pill sits on a full-height track so it sticks for the whole
      // bubble (issue #26). A live selection inside this bubble turns it
      // into a fragment quote ("Reply with quote", _setReplyFragment).
      const hoverReply = document.createElement("button");
      hoverReply.type = "button";
      hoverReply.className = "msg-hover-reply";
      const label = this._quoteSel?.msgId === Number(row.dataset.msgid) ? t("Reply with quote") : t("Reply");
      hoverReply.title = label;
      hoverReply.innerHTML = `${ICO.reply}<span>${escapeHtml(label)}</span>`;
      hoverReply.dataset.hoverAct = "reply"; // delegated: see the row click handler
      track.appendChild(hoverReply);
    }
    // The ⋮ chip rides the same track in every chat (read-only included):
    // it toggles the bubble action bar, the only mouse/keyboard path to the
    // message menu (right-click needs a mouse).
    const hoverMore = document.createElement("button");
    hoverMore.type = "button";
    hoverMore.className = "msg-hover-reply msg-hover-more";
    hoverMore.title = t("Message actions");
    hoverMore.setAttribute("aria-label", t("Message actions"));
    hoverMore.innerHTML = ICO.dots;
    hoverMore.dataset.hoverAct = "more"; // delegated: see the row click handler
    track.appendChild(hoverMore);
    bubble.appendChild(track);
    return track;
  }

  // Flip a mounted Reply pill between plain Reply and "Reply with quote" as
  // the in-bubble selection comes and goes.
  _refreshHoverReply(row) {
    const btn = row?.querySelector?.(".msg-hover-reply");
    if (!btn || btn.dataset?.hoverAct !== "reply") return;
    const label = this._quoteSel?.msgId === Number(row.dataset.msgid) ? t("Reply with quote") : t("Reply");
    if (btn.title === label) return;
    btn.title = label;
    const span = btn.querySelector("span");
    if (span) span.textContent = label;
  }

  // Selection → quote-aware hover Reply: watches text selections anchored in
  // a bubble's text and remembers the selected fragment, so that bubble's
  // hover Reply pill quotes just that span (_setReplyFragment). The pill is
  // the only desktop affordance — touch quotes through the in-bubble "Select
  // text" bar instead (whose Reply button does the same).
  _bindQuoteSelection() {
    let raf = 0;
    document.addEventListener("selectionchange", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        this._updateQuoteSel();
      });
    });
  }

  _updateQuoteSel() {
    let next = null;
    const sel = window.getSelection?.();
    // The in-bubble Select-text bar already has its own Reply — a selection
    // inside it must not also arm the hover pill.
    if (!this._textSelect && sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startNode = range.startContainer?.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
      const row = startNode?.closest?.(".msg-text")?.closest(".msg-row");
      const fragment = sel.toString().replace(/\s+/g, " ").trim().slice(0, 800);
      if (row && this.listEl.contains?.(row) && row.dataset.msgid && fragment) {
        next = { msgId: Number(row.dataset.msgid), fragment };
      }
    }
    const prev = this._quoteSel;
    if (prev?.msgId === next?.msgId && prev?.fragment === next?.fragment) return;
    this._quoteSel = next;
    // Repaint the pill of the row losing the selection and of the row
    // gaining it (usually the same row, or none while nothing is mounted).
    const ids = new Set([prev?.msgId, next?.msgId]);
    ids.delete(undefined);
    for (const id of ids) this._refreshHoverReply(this.listEl.querySelector?.(`[data-msgid="${id}"]`));
  }

  /* ================= composer ================= */

  _bindComposer() {
    const input = document.getElementById("composer-input");
    const send = document.getElementById("btn-send");
    const other = document.getElementById("btn-other-relay");
    other?.addEventListener("click", () => {
      if (this._stuckMsg) this._retryOtherRelay(this._stuckMsg);
    });
    this._stuckTimer = setInterval(() => this._syncStuckRelay(), 1000);
    this._stuckTimer.unref?.();
    const grow = () => sizeComposer(input);
    input.autocapitalize = "sentences";
    input.autocomplete = "off";
    input.enterKeyHint = localStorage?.getItem("velta-send-enter") !== "0" ? "send" : "enter";
    input.addEventListener("input", () => { grow(); this._scheduleLinkPreview(); });
    // Typing hint (local chats only; core.sendTyping is a no-op when the
    // setting is off). Empty box = stopped.
    input.addEventListener("input", () => {
      if (!this.chat?.isP2p || this.chat.readOnly) return;
      if (input.value.trim()) this._typingFor(this.chat.id).ping();
      else this._typingStop();
    });
    // #135 recent "/" commands popup (anchored in #main-composer).
    this._recentCmds = attachRecentCommands(input, document.getElementById("main-composer"),
      () => (this.chat && this.core ? { accountId: this.core.accountId, chatId: this.chat.id } : null));
    // @mention picker (groups/channels only: _mentionMembers is [] elsewhere).
    this._mentions = attachMentionPicker(input, document.getElementById("main-composer"),
      () => (this.chat && !this.chat.readOnly ? this._mentionMembers : null), m => this._mentionAvatar(m),
      () => !!this._mentionLoading && !!this.chat && !this.chat.readOnly);
    input.addEventListener("keydown", e => {
      if (this._mentions.handleKey(e)) return;
      if (this._recentCmds.handleKey(e)) return;
      // Send on Enter is a setting (drawer, default on). Off: Enter falls
      // through to the textarea's native newline insert, whose input event
      // runs grow() — every line stays visible. Shift+Enter is always a
      // newline; Enter during IME composition never sends. With the setting
      // off, Ctrl/Cmd+Enter still sends (#56).
      const sendOnEnter = localStorage.getItem("velta-send-enter") !== "0";
      const chordSend = !sendOnEnter && (e.ctrlKey || e.metaKey);
      // Ctrl/Cmd+Shift+Enter: "Send later" (scheduled messages).
      if (e.key === "Enter" && e.shiftKey && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); this._sendLater(); return; }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && (sendOnEnter || chordSend)) { e.preventDefault(); this._send(); }
    });
    input.addEventListener("paste", e => {
      const session = this._session;
      if (!this._isCurrent(session) || !this.chat) return;
      const items = [...(e.clipboardData?.items || [])];
      let file = items.find(i => i.kind === "file" && i.type.startsWith("image/"))?.getAsFile();
      if (!file) file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith("image/"));
      if (file) {
        e.preventDefault();
        this._setPendingMedia("image", file);
        return;
      }
      // A pasted video stages with its preview; the File stays disk-backed
      // (the preview streams it through a blob: URL).
      const vid = items.find(i => i.kind === "file" && i.type.startsWith("video/"))?.getAsFile()
        || [...(e.clipboardData?.files || [])].find(f => f.type.startsWith("video/"));
      if (vid) {
        e.preventDefault();
        this._setPendingMedia("video", vid, null, vid.name || null);
        return;
      }
      const pasted = e.clipboardData?.getData?.("text/plain") || "";
      const { text, changed } = stripTrackingText(pasted);
      if (!changed) return;
      e.preventDefault();
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      if (input.setRangeText) input.setRangeText(text, start, end, "end");
      else {
        input.value = input.value.slice(0, start) + text + input.value.slice(end);
        input.selectionStart = input.selectionEnd = start + text.length;
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      let used = false;
      toast(t("Tracking removed from link"), 6000, {
        undo() {
          if (used) return;
          used = true;
          if (input.value.slice(start, start + text.length) !== text) return;
          if (input.setRangeText) input.setRangeText(pasted, start, start + text.length, "end");
          else input.value = input.value.slice(0, start) + pasted + input.value.slice(start + text.length);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        },
      });
    });
    send.addEventListener("click", e => {
      if (this._sendLongPressed) { this._sendLongPressed = false; e.preventDefault(); return; }
      this._send();
    });
    // Right-click / long-press (and the ContextMenu key / Shift+F10, which
    // fire contextmenu too) on Send: "Send later" (scheduled messages).
    send.addEventListener("contextmenu", e => { e.preventDefault(); this._sendLater(); });
    {
      let timer = 0;
      const clear = () => { clearTimeout(timer); timer = 0; };
      send.addEventListener("pointerdown", e => {
        if (e.pointerType !== "touch") return;
        clear();
        timer = setTimeout(() => { timer = 0; this._sendLongPressed = true; this._sendLater(); }, 500);
      });
      for (const ev of ["pointerup", "pointercancel", "pointerleave"]) send.addEventListener(ev, clear);
    }
    // Apps/Commands/Send later moved to the attach menu (appendAttachLists +
    // the Send later row below); Send later also stays on the Send
    // long-press/context menu and Ctrl/Cmd+Shift+Enter.
    this._bindFileDrop();
    document.getElementById("btn-media-close").addEventListener("click", () => this._clearPendingMedia());
    // Replace: the same picker again; cancelling keeps the staged file.
    // Every staged kind can be swapped (image/video/file — #557 follow-up).
    document.getElementById("btn-media-replace").addEventListener("click", () => {
      const pm = this.pendingMedia;
      if (pm) this._sendAttachment(pm.kind);
    });
    // WebP / 2k chips: the #509 send-time photo settings, on the strip where
    // the attachment is staged. Same keys as Settings (on = key unset,
    // off = "0"), so both surfaces stay in sync; "0"→unset restores default.
    for (const [id, key] of [["btn-media-webp", PHOTO_KEYS.webp], ["btn-media-2k", PHOTO_KEYS.resize2k]]) {
      document.getElementById(id).addEventListener("click", () => {
        try {
          if (localStorage.getItem(key) === "0") localStorage.removeItem(key);
          else localStorage.setItem(key, "0");
        } catch {}
        this._renderMediaPreview();
        // A chip flip can change the as-is verdict — recompute the note.
        const cur = this.pendingMedia;
        this._photoSkipNote(cur).then((note) => {
          if (cur && this.pendingMedia === cur) { cur.photoNote = note; this._renderMediaRoute(); }
        });
      });
    }
    // Video chip: this attachment only (the default follows the route —
    // video-compress.js). Cancel stops a running compression; the video
    // stays staged with the chip off, so the next Send sends the original.
    document.getElementById("btn-media-shrink").addEventListener("click", () => {
      const pm = this.pendingMedia;
      if (!pm || pm.kind !== "video" || pm.stage === "compress") return;
      pm.shrink = !this._videoPlan(pm).on;
      this._renderMediaPreview();
    });
    document.getElementById("btn-media-stop").addEventListener("click", () => this.pendingMedia?.compressAbort?.abort());
    document.getElementById("btn-media-crop").addEventListener("click", async () => {
      const pm = this.pendingMedia;
      if (!pm || pm.kind !== "image" || !pm.blob) return;
      const cropped = await openImageCropper(pm.url).finally(() => {}); // pm.url still alive — cropped replaces it
      if (cropped) this._setPendingMedia("image", cropped, null, pm.name); // cropped bytes need writing
    });
    document.getElementById("btn-reply-close").addEventListener("click", () => { this.replyTo = null; this.replyFragment = null; this.editingMsg = null; this._renderReplyPreview(); this._scheduleLinkPreview(); });
    document.getElementById("btn-voice-cancel")?.addEventListener("click", () => this._stopVoice(false));
    document.getElementById("btn-voice-send")?.addEventListener("click", () => this._stopVoice(true));
    document.getElementById("btn-lp-dismiss")?.addEventListener("click", () => {
      if (this._lpPreview?.url) this._lpDismissed = this._lpPreview.url;
      this._lpPreview = null;
      this._lpSeq++;
      const bar = document.getElementById("link-preview-draft");
      if (bar) bar.hidden = true;
      syncChatViewState();
    });
    bindMenuToggle(document.getElementById("btn-attach"), e => {
      const session = this._session;
      if (!this._isCurrent(session) || !this.chat) return;
      // Anchored to the attach button: bottom edge 10px above its top,
      // growing upward.
      const anchor = e.currentTarget;
      const r = anchor.getBoundingClientRect();
      const x = Math.min(e.currentTarget.getBoundingClientRect().left, window.innerWidth - 220);
      const attachItems = [
        { label: "Photo", icon: ICO.photo, onClick: () => this._sendAttachment("image") },
        { label: "Video", icon: ICO.video, onClick: () => this._sendAttachment("video") },
        { label: "File", icon: ICO.file, onClick: () => this._sendAttachment("file") },
      ];
      // Stickers live here only (#278 originally made it a drawer option;
      // the composer button and that pref are gone). Local groups have no
      // sticker send — same gate as before.
      if (!this.chat?.isP2pGroup) {
        attachItems.push({ label: "Stickers", icon: ICO.sticker, onClick: () => this._toggleStickerPicker() });
      }
      // #454: whole folder as one p2p transfer — zip on pick (STORE), the
      // engine streams it like any file. Local chats only: relay chats have
      // the per-file flow and Lufi for big media.
      if (this.chat?.isP2p && largeFileAvailable()) {
        attachItems.push({ label: "Send folder…", icon: ICON.folder, onClick: () => this._sendFolder() });
      }
      // #138: encrypted upload to a Lufi server, the chat gets the link.
      // Shell-only (proxy-aware sockets); local chats send files directly.
      if (largeFileAvailable() && !this.chat?.isP2p) {
        attachItems.push({ label: "Large file", icon: ICO.fileL, onClick: () => this._sendLargeFile() });
        // #138 part 2: built-in webxdc that streams a file peer to peer over
        // the instance's realtime channel (iroh gossip) — webxdc runs in the
        // Tauri shell only.
        attachItems.push({ label: "Velta Beam", icon: ICO.beam, onClick: () => this._sendDirectApp() });
      }
      if (!window.__TAURI__ && isAndroid()) {
        attachItems.splice(1, 0, { label: "Camera", icon: ICO.camera, onClick: () => this._sendAttachment("camera") });
      }
      // Group audio calls (docs/agents/group-calls.md): group chats only, every
      // shell (the PWA signals over status updates).
      if (this.chat?.kind === "group" && !this.chat?.isP2p) {
        attachItems.push({ label: "Velta Circle", icon: ICO.circle, onClick: () => this._startGroupCall() });
      }
      // Voice messages are not supported in local chat — hide the item there.
      if (!this.chat?.isP2p) {
        attachItems.push({ label: "Voice message", icon: ICO.mic, onClick: () => this._sendAttachment("voice") });
      }
      // Scheduled messages: the keyboard/screen-reader route to "Send later".
      if (!this.chat?.isP2p && this.scheduled && sendLaterEnabled()) {
        attachItems.push({ label: "Send later", icon: ICO.clock, onClick: () => this._sendLater() });
      }
      const menu = showContextMenu(attachItems.map(action => ({ ...action, onClick: () => { if (this._isCurrent(session)) return action.onClick(); } })), x, 8,
        { anchorEl: anchor, area: "above-start" });
      appendAttachLists(menu, {
        apps: recentApps(this.core.accountId),
        commands: recentCommands(this.core.accountId, session.chatId),
        onApp: (app) => { closeAllPopups(); this._resendStoredApp(session, app); },
        onCommand: (cmd) => {
          closeAllPopups();
          if (!input) return;
          input.value = cmd + " ";
          try { input.selectionStart = input.selectionEnd = input.value.length; } catch {}
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        },
        onBrowse: () => openAppBrowser({
          showModal, toast,
          alive: () => this._isCurrent(session) && !!this.chat,
          getBytes: (url, ms) => this.core.getHttpResponse(url, ms).then(r => r.bytes),
          sendApp: (app, bytes) => this._sendCatalogApp(session, app, bytes),
        }),
      });
      menu.classList.add("attach-pop");
      // Anchored (CSS anchor positioning): main.css places it above the
      // button and caps it at the room above; no measuring.
      if (menu.classList.contains("anchored")) return menu;
      menu.style.top = "auto";
      menu.style.bottom = (window.innerHeight - r.top + 10) / uiZoom() + "px";
      menu.style.left = x / uiZoom() + "px";
      // The menu grows upward from the attach button: cap it at the space
      // that actually exists above, so details toggles scroll inside the
      // popup instead of clipping at the viewport top.
      menu.style.maxHeight = Math.max(180, r.top - 12) / uiZoom() + "px";
      return menu;
    });
  }

  // Sticker picker: anchored above the composer; a picked sticker sends
  // immediately as a Sticker-viewtype message (transparent bubble).
  _toggleStickerPicker() {
    if (document.querySelector(".sticker-pop")) { closeAllPopups(); return; }
    const session = this._session;
    showStickerPicker({
      getStickers: () => this.core.getStickers(),
      onPick: (path) => {
        if (!this._isCurrent(session) || !this.chat) return;
        this._sendArchivedAware(session.chatId, { viewtype: "sticker", file: path, ...this._quoteFields() })
          .then((msg) => { if (this._isCurrent(session)) { this.appendOutgoing(msg); this.onChatsChanged(); } })
          .catch((err) => { if (this._isCurrent(session)) errToast(t("Couldn't send sticker: ") + (err.message || err)); });
      },
    });
  }

  // Paint the strip now. Copy + seal (and, on Android, the content:// copy)
  // finish behind the thumb spinner; Send awaits `staging` via `planning`.
  _queueStagedMedia(src, name, viewtype, content = false) {
    const invoke = tauriInvoke();
    const staging = (async () => {
      const dest = content
        ? await invoke("resolve_content_uri", { uri: src, filename: String(Date.now()), encrypt: true })
        : await resolveAttachmentPath(src, name);
      const size = invoke ? await invoke("xfer_file_size", { path: dest }).catch(() => null) : null;
      const stagedName = String(dest || name).replace(/\\/g, "/").split("/").pop() || name;
      return {
        corePath: dest,
        url: viewtype === "video" ? fileUrl(dest) : null,
        size: size != null ? Number(size) : null,
        viewtype,
        name: content ? stagedName : null,
      };
    })();
    this._setPendingMedia(viewtype === "video" ? "video" : "file", null, null, name, { staging, viewtype });
  }

  // Pending attachment (official-client pattern): the picked media shows as a
  // strip above the composer input, the caption IS the composer text, Send
  // sends both. src is a Blob (paste/crop — object URL owned by us) or an
  // already-resolved URL string (videos — never read big files into RAM);
  // corePath is the core-readable path when one exists (picker), else null
  // (clipboard blobs are written to the uploads directory on send).
  _setPendingMedia(kind, src, corePath = null, name = null, { size = null, viewtype = null, staging = null } = {}) {
    this._clearPendingMedia();
    const owned = src != null && typeof src !== "string";
    const pm = this.pendingMedia = {
      kind, blob: owned ? src : null,
      url: owned && kind !== "file" ? URL.createObjectURL(src) : owned ? null : src,
      corePath, name, size, viewtype, staging,
    };
    // A big pick stages in the background (copy + seal): the strip shows at
    // once with a spinner, and the route check runs when the bytes land.
    pm.planning = (async () => {
      if (staging) {
        let r;
        try { r = await staging; } catch (e) {
          if (this.pendingMedia === pm) {
            this._clearPendingMedia();
            errToast(t("Could not send file: ") + (e?.message || e), 4000);
          }
          return;
        }
        if (this.pendingMedia !== pm) return;
        pm.corePath = r.corePath ?? pm.corePath;
        pm.url = r.url ?? pm.url;
        pm.size = r.size ?? pm.size;
        pm.viewtype = r.viewtype ?? pm.viewtype;
        if (r.name) pm.name = r.name;
        pm.staging = null;
        this._renderMediaPreview();
      }
      if (pm.kind === "video") pm.vcSupported = await webCodecsSupported();
      pm.photoNote = await this._photoSkipNote(pm);
      if (this.pendingMedia === pm) this._renderMediaRoute();
      await this._planPendingRoute(pm);
    })();
    this._renderMediaPreview();
    this._scheduleLinkPreview();
    document.getElementById("composer-input").focus(); // caption = input (#5)
  }

  _clearPendingMedia() {
    this.pendingMedia?.probe?.cancel();
    this.pendingMedia?.compressAbort?.abort();
    if (this.pendingMedia?.blob && this.pendingMedia.url) URL.revokeObjectURL(this.pendingMedia.url);
    this.pendingMedia = null;
    this._renderMediaPreview();
    this._scheduleLinkPreview();
  }

  _renderMediaPreview() {
    const bar = document.getElementById("media-preview");
    const thumb = document.getElementById("media-preview-thumb");
    const name = document.getElementById("media-preview-name");
    const crop = document.getElementById("btn-media-crop");
    const replace = document.getElementById("btn-media-replace");
    const webpChip = document.getElementById("btn-media-webp");
    const k2Chip = document.getElementById("btn-media-2k");
    const shrinkChip = document.getElementById("btn-media-shrink");
    const stopBtn = document.getElementById("btn-media-stop");
    const pm = this.pendingMedia;
    this._renderMediaRoute();
    const vp = pm?.kind === "video" ? this._videoPlan(pm) : null;
    const compressing = pm?.stage === "compress";
    shrinkChip.hidden = !vp?.offer || compressing;
    if (!shrinkChip.hidden) {
      shrinkChip.textContent = vp.chip;
      shrinkChip.setAttribute("aria-pressed", String(vp.on));
    }
    stopBtn.hidden = !compressing;
    thumb.classList.remove("ph-word", "is-video");
    if (pm?.staging) thumb.setAttribute("aria-busy", "true"); else thumb.removeAttribute("aria-busy");
    if (!pm) { bar.hidden = true; thumb.replaceChildren(); name.textContent = ""; crop.hidden = true; replace.hidden = true; webpChip.hidden = true; k2Chip.hidden = true; }
    else {
      bar.hidden = false;
    thumb.replaceChildren();
    if (pm.kind === "file") {
      // #519: the type icon map, not the extension's first letter — the
      // composer thumb keeps its 30px glyph box.
      const glyph = document.createElement("span");
      glyph.className = "xfer-glyph";
      glyph.setAttribute("aria-hidden", "true");
      glyph.innerHTML = svg(P[{ video: "video", audio: "mic", image: "photo", archive: "archive", file: "file" }[fileKind(pm.name)] || "file"]);
      thumb.append(glyph);
      if (pm.staging) { const sp = document.createElement("span"); sp.className = "mp-spinner"; sp.setAttribute("aria-hidden", "true"); thumb.append(sp); }
    } else if (pm.kind === "video") {
      thumb.classList.add("is-video");
      if (pm.url) {
        thumb.append(this._composerVideoCard(pm));
      } else {
        // Still staging (copy + seal running): kind glyph + spinner until
        // the file URL exists; the video card needs it for the first frame.
        const glyph = document.createElement("span");
        glyph.className = "xfer-glyph";
        glyph.setAttribute("aria-hidden", "true");
        glyph.innerHTML = svg(P.video);
        const sp = document.createElement("span");
        sp.className = "mp-spinner";
        sp.setAttribute("aria-hidden", "true");
        thumb.append(glyph, sp);
      }
    } else {
      const media = document.createElement("img");
      media.src = pm.url; media.alt = "";
      thumb.append(media);
    }
    name.textContent = pm.name || (pm.kind === "video" ? t("Video") : pm.kind === "file" ? t("File") : t("Photo"));
    crop.hidden = pm.kind !== "image";
    replace.hidden = pm.stage === "compress";
    // The photo chips only mean something for an image attachment; the
    // pressed state mirrors the send path (image-compress policy keys).
    webpChip.hidden = k2Chip.hidden = pm.kind !== "image";
    if (!webpChip.hidden) {
      webpChip.setAttribute("aria-pressed", String(photoSettingOn(PHOTO_KEYS.webp)));
      k2Chip.setAttribute("aria-pressed", String(photoSettingOn(PHOTO_KEYS.resize2k)));
    }
    }
    // A staged file arms the arrow even with an empty caption (a file with
    // a blank caption already sends on tap).
    syncComposerState(document.getElementById("composer-input"));
    syncChatViewState();
  }

  // Staged video: a button that plays it in Velta's own lightbox player,
  // with the first frame as its poster, the duration, and a loader while the
  // frame is painted. The file streams over its range-capable URL
  // (composer-video.js) — never read into memory, Dash-sized files too.
  _composerVideoCard(pm) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "mp-video";
    card.setAttribute("aria-busy", "true");
    card.innerHTML = `<span class="mp-video-glyph">${svg(P.video)}</span>`
      + `<span class="mp-spinner" aria-hidden="true"></span>`
      + `<span class="mp-play" aria-hidden="true">${svg(P.previewPlay)}</span>`
      + `<span class="mp-dur" aria-hidden="true" hidden></span>`;
    const label = (dur) => {
      card.setAttribute("aria-label", playLabel(t, pm.name, dur));
      card.title = t("Preview video");
    };
    label("");
    card.addEventListener("click", () => {
      if (this.pendingMedia !== pm) return;
      openVideoLightbox(pm.playUrl || pm.url, pm.name || t("Video"));
    });
    if (!pm.probe) {
      const urls = [pm.url];
      if (pm.corePath) urls.push(mediaFallbackUrl(pm.corePath));
      pm.probe = probeVideo(urls);
    }
    pm.probe.promise.then((r) => {
      if (this.pendingMedia !== pm) return;
      const hadDuration = pm.duration > 0;
      if (r.duration > 0) pm.duration = r.duration;
      if (!card.isConnected) return;
      pm.playUrl = r.src;
      // The duration feeds the compression estimate (chip + route line).
      if (!hadDuration && pm.duration > 0) queueMicrotask(() => { if (this.pendingMedia === pm) this._renderMediaPreview(); });
      card.setAttribute("aria-busy", "false");
      card.classList.add("ready");
      if (r.poster) {
        r.poster.className = "mp-poster";
        r.poster.setAttribute("aria-hidden", "true");
        card.querySelector(".mp-video-glyph").replaceWith(r.poster);
      } else {
        diagnosticsSink.append("warning", `composer video: no poster frame for ${pm.name || "video"}`);
      }
      const dur = r.duration > 0 ? formatDuration(r.duration) : "";
      const badge = card.querySelector(".mp-dur");
      badge.textContent = dur;
      badge.hidden = !dur;
      label(dur);
    });
    return card;
  }

  // #470: which way the pending attachment will go, shown before Send —
  // Velta Dash to this contact, email (with its size cap), or blocked when
  // it is too big for email and Dash cannot deliver right now. Send waits
  // on this, so every wait here is bounded: a stalled call (dead network,
  // a core lock) must not turn the send button into a no-op.
  // Why a staged photo will leave as-is despite the WebP/2k chips: the part
  // of the #509/#560 policy that is already certain at stage time, one level
  // above the send-time Diagnostics row. Uncertain verdicts (a WebP that may
  // miss the 10% saving bar) stay silent — the send decides those.
  async _photoSkipNote(pm) {
    if (pm?.kind !== "image" || !pm.blob) return "";
    try {
      const ic = await import("./image-compress.js"); // lazy (fix 5)
      const webp = ic.compressEnabled(), resize = ic.resizeEnabled();
      if (!webp && !resize) return ""; // both chips off on purpose
      const bytes = new Uint8Array(await pm.blob.arrayBuffer());
      const info = ic.sniffImage(bytes);
      const { maxBytes } = ic.coreLimits(mediaQualitySetting());
      if (info.animated || info.format === "gif") return t("Animated — sends as is");
      if (info.format === "avif") return ""; // always converted to WebP
      if (!info.format) return t("Unsupported format — sends as is");
      if (bytes.length <= Math.min(ic.MIN_BYTES, maxBytes)) return t("Under 256 KB — sends as is");
      if (bytes.length > ic.MAX_INPUT_BYTES) return t("Over 64 MB — sends as is");
      let over2k = null;
      try {
        const bmp = await createImageBitmap(pm.blob);
        over2k = Math.max(bmp.width, bmp.height) > ic.RESIZE_MAX_SIDE;
        bmp.close?.();
      } catch { return ""; } // no dimensions here: the send-time verdict stands
      if (resize) {
        if (!over2k) return t("Already within 2k — sends as is");
        if (info.format === "heic" && !webp) return t("HEIC needs WebP on to resize — sends as is");
        return ""; // over 2k: png/webp are rescued (alpha kept), jpeg transcodes
      }
      if (info.alpha) return t("Has transparency — sends as is");
      if (info.format === "png" && bytes.length <= maxBytes) return t("Lossless PNG — sends as is");
      return "";
    } catch { return ""; }
  }

  // The compression verdict for a staged video (pure policy + this chip).
  _videoPlan(pm) {
    return planVideoCompression({
      kind: pm?.kind, size: pm?.size, duration: pm?.duration, route: pm?.plan?.route,
      isP2p: !!this.chat?.isP2p, supported: !!pm?.vcSupported, choice: pm?.shrink ?? null,
      quality: mediaQualitySetting(),
    });
  }

  // Re-encode the staged video in a worker; the strip shows the progress and
  // a Cancel button. "ok" leaves pm.compressed = { path, name, size } and a
  // fresh route plan for the new size; "failed" leaves the original staged
  // (toast + Diagnostics row); "canceled" keeps it staged with the chip off.
  async _compressPendingVideo(pm, vp) {
    const abort = pm.compressAbort = new AbortController();
    pm.stage = "compress";
    pm.compressPct = 0;
    this._renderMediaPreview();
    let r;
    try {
      r = await compressVideo({
        blob: pm.blob || null,
        urls: pm.blob ? [] : [pm.playUrl, pm.url, pm.corePath ? mediaFallbackUrl(pm.corePath) : null],
        plan: vp, signal: abort.signal,
        onProgress: (p) => {
          if (this.pendingMedia !== pm) return;
          pm.compressPct = p;
          this._renderMediaRoute();
        },
      });
    } catch (e) { r = { ok: false, reason: e?.message || String(e) }; }
    pm.compressAbort = null;
    pm.stage = null;
    if (this.pendingMedia !== pm) return "canceled";
    if (!r.ok && r.reason === "canceled") {
      pm.shrink = false;
      diagnosticsSink.append("info", "media: video compression canceled");
      this._renderMediaPreview();
      return "canceled";
    }
    if (!r.ok) {
      diagnosticsSink.append("warning", `media: video sent as is (${r.reason})`);
      toast(t("Couldn't compress the video, so the original is sent"), 5000);
      this._renderMediaPreview();
      return "failed";
    }
    try {
      const base = String(pm.name || "").replace(/\.[^.]*$/, "") || "video";
      const path = await this._writeBlobForSend(`video-${Date.now()}.mp4`, new Uint8Array(await r.blob.arrayBuffer()));
      pm.compressed = { path, name: `${base}.mp4`, size: r.to };
      pm.size = r.to;
      diagnosticsSink.append("info", `media: video compressed ${r.from} → ${r.to} bytes, ${r.width}x${r.height}, ${r.ms} ms`);
    } catch (e) {
      diagnosticsSink.append("warning", `media: compressed video not written (${e?.message || e}), sending the original`);
      this._renderMediaPreview();
      return "failed";
    }
    pm.plan = undefined;
    this._renderMediaPreview();
    await this._planPendingRoute(pm); // the new size picks its own route
    return "ok";
  }

  async _planPendingRoute(pm) {
    pm.checking = true;
    if (this.pendingMedia === pm) this._renderMediaRoute();
    try {
      const chat = this.chat;
      let size = pm.size ?? pm.blob?.size ?? null;
      const invoke = tauriInvoke();
      if (size == null && pm.corePath && invoke) size = await withTimeout(invoke("xfer_file_size", { path: pm.corePath }), PLAN_TIMEOUT_MS, "xfer_file_size").catch(() => null);
      if (this.pendingMedia !== pm) return;
      if (size != null) pm.size = Number(size);
      if (size == null || !chat || chat.isP2p) return; // Loop chats have their own transport
      ensureXfer(this);
      const plan = await withTimeout(xferPlanSend({
        size: pm.size, oneToOne: chat.chatType === "Single",
        contactId: chat.contactId ?? null, peerName: chat.name || "",
      }), PLAN_TIMEOUT_MS, "attachment route").catch((e) => {
        diagnosticsSink.append("warning", `attachment route check timed out: ${e?.message || e}`);
        return null;
      });
      if (this.pendingMedia !== pm) return;
      pm.plan = plan || undefined; // unchecked = no plan: Send tries Dash first
      diagnosticsSink.append("info", `attachment route: ${pm.plan?.route || "unchecked"} (${pm.plan?.reason || "timeout"}, ${pm.size} bytes)`);
    } catch (e) {
      diagnosticsSink.append("warning", `attachment route check failed: ${e?.message || e}`);
    } finally {
      pm.checking = false;
      if (this.pendingMedia === pm) this._renderMediaRoute();
    }
  }

  // One line under the file name: the size, then how it will be sent.
  _renderMediaRoute() {
    const el = document.getElementById("media-route");
    if (!el) return;
    const pm = this.pendingMedia;
    const plan = pm?.plan;
    // Size unknown yet (xfer_file_size still reading a sealed upload): the
    // check is running all the same, so say so.
    const checking = pm?.checking && (pm.size == null || Number(pm.size) > XFER_THRESHOLD);
    const stage = pm?.staging ? t("Preparing file…") : pm?.stage === "dash" ? t("Preparing for Velta Dash…")
      : pm?.stage === "compress" ? t("Compressing video… {percent}%", { percent: Math.round((pm.compressPct || 0) * 100) }) : "";
    // A video the chip will shrink: the estimate, and "fits email" in place
    // of the too-big-for-email verdict when the shrink makes it deliverable.
    const vp = pm?.kind === "video" && !pm.compressed ? this._videoPlan(pm) : null;
    const fits = vp?.on && plan?.route === "blocked" && vp.fitsEmail;
    const routeText = fits ? "" : plan?.text;
    const vNote = vp?.on && vp.estimate && !stage
      ? t(fits ? "About {size} after compression, fits email" : "About {size} after compression", { size: formatBytes(vp.estimate) }) : "";
    // A video the plan refuses outright says why in the strip (photos already
    // do via photoNote) — a silent no-offer reads as broken (#655 follow-up).
    const vSkip = vp && !vp.offer && VIDEO_SKIP_NOTE[vp.reason]
      ? t(VIDEO_SKIP_NOTE[vp.reason]) : "";
    el.textContent = [pm?.size != null ? formatBytes(pm.size) : "", stage || routeText || (checking ? t("Checking how to send…") : ""), vNote, vSkip, pm?.photoNote || ""]
      .filter(Boolean).join(" · ");
    el.dataset.route = plan?.route || "";
    el.classList.toggle("is-busy", !!(stage || (checking && !plan)));
    el.hidden = !el.textContent;
  }

  // Tauri copies into the accounts dir. The wasm core reads the same memfs
  // writeCoreFile uses for identity restore, so a picked Blob can be sent.
  async _writeBlobForSend(filename, bytes) {
    const invoke = tauriInvoke();
    if (invoke) {
      const filePath = await invoke("resolve_upload_path", { filename });
      if (!filePath) throw new Error("resolve_upload_path returned empty");
      await invoke("plugin:fs|write_file", bytes, {
        headers: { path: encodeURIComponent(filePath) },
      });
      await invoke("encrypt_upload", { path: filePath });
      return filePath;
    }
    const write = this.core?.transport?.writeCoreFile;
    if (typeof write !== "function") throw new Error(t("Sending that file needs the Velta app"));
    const safe = String(filename).replace(/[\\/]/g, "_");
    const path = `/uploads/${safe}`;
    await write.call(this.core.transport, path, bytes);
    return path;
  }

  // #470: Send shows a busy ring while it waits (route check, Dash offer);
  // a second tap meanwhile is ignored instead of sending twice.
  _setSendBusy(on) {
    const b = document.getElementById("btn-send");
    if (!b) return;
    b.classList.toggle("is-busy", !!on);
    if (on) b.setAttribute("aria-busy", "true"); else b.removeAttribute("aria-busy");
  }

  // Send the pending attachment with the composer text as its caption.
  async _sendPendingMedia(session) {
    const pm = this.pendingMedia;
    if (!pm || pm.sending) return;
    pm.sending = true;
    this._setSendBusy(true);
    if (pm.checking) this._renderMediaRoute();
    try { await this._sendPendingMediaNow(session, pm); } finally {
      pm.sending = false;
      this._setSendBusy(false);
      const input = document.getElementById("composer-input");
      if (input) input.readOnly = false;
    }
  }

  async _sendPendingMediaNow(session, pm) {
    if (pm?.planning) await pm.planning;
    if (!this._isCurrent(session) || this.pendingMedia !== pm) return;
    const input = document.getElementById("composer-input");
    // WebCodecs compression (video-compress.js) before anything else: it can
    // turn a blocked (too big for email) video into one email delivers, and
    // the smaller file then takes the normal route. Failure sends the original.
    const vp = pm.kind === "video" && !pm.compressed ? this._videoPlan(pm) : null;
    if (vp?.on && !(pm.plan?.route === "blocked" && !vp.fitsEmail)) {
      input.readOnly = true;
      const r = await this._compressPendingVideo(pm, vp);
      if (r === "canceled" || !this._isCurrent(session) || this.pendingMedia !== pm) return;
    }
    // Too big for email and Dash cannot deliver: keep it staged, say why.
    if (pm.plan?.route === "blocked") { errToast(pm.plan.text); return; }
    const text = input.value.trim();
    // A Dash send keeps the strip, with "Preparing for Velta Dash…" and the
    // busy ring, until the offer is ready: copying and hashing a big file
    // takes a while, and on failure the file stays staged.
    const dash = !this.chat?.isP2p && pm.plan?.route !== "email" && Number(pm.size) > XFER_THRESHOLD;
    const unstage = () => {
      if (this.pendingMedia === pm) this._clearPendingMedia();
      if (input.value.trim() === text) { input.value = ""; sizeComposer(input); }
    };
    if (dash) { pm.stage = "dash"; input.readOnly = true; this._renderMediaRoute(); }
    else unstage();
    try {
      const { quoteId, quoteText, quotedText } = this._takeQuote();
      let filePath = pm.corePath;
      let filename;
      // #81: size-gated lossy WebP (renderer-side). Falls back to the original
      // bytes/path on any skip or failure; a transcoded blob has no core path,
      // so it takes the write-to-uploads branch below.
      let sendBlob = pm.blob;
      let sendViewtype = pm.viewtype || (pm.kind === "file" ? "file" : pm.kind);
      const ic = pm.kind === "image" && pm.blob ? await import("./image-compress.js") : null; // lazy (fix 5)
      // WebP (Compress photos) and the 2k resize are separate settings; the
      // step runs when either is on, so a resize can happen with WebP off.
      // AVIF always runs it: the photo goes out as WebP (see image-compress).
      if (ic) {
        const r = await ic.compressImage(pm.blob, {
          name: pm.name, quality: mediaQualitySetting(),
          webp: ic.compressEnabled(), resize: ic.resizeEnabled(),
        });
        diagnosticsSink.append("info", r.transcoded
          ? `media: photo transcoded ${r.from} → ${r.to} bytes`
          : `media: photo sent as is (${r.reason})`);
        if (r.transcoded) { sendBlob = r.blob; filePath = null; pm.size = sendBlob.size; }
        // An AVIF that stayed AVIF (animated, no decoder) is a File: the core
        // cannot decode it and must not be asked to recode it as an Image.
        else if (r.format === "avif") sendViewtype = "file";
      }
      if (pm.compressed) {
        filePath = pm.compressed.path;
        filename = pm.compressed.name;
      } else if (filePath) {
        filename = filePath.replace(/\\/g, "/").split("/").pop();
      } else {
        if (!sendBlob) throw new Error(t("Nothing to send"));
        const ty = sendBlob.type;
        const transcoded = sendBlob !== pm.blob;
        // The visible name must match the BYTES: a transcoded photo leaves
        // with its real extension (webp for the codec path, the original
        // for a same-format 2k resample) — the picked name's extension was
        // a lie the bubble showed on both sides (#561 follow-up).
        const extFor = (ty2) => ty2 === "image/jpeg" ? "jpg" : ty2 === "image/webp" ? "webp" : ty2 === "image/gif" ? "gif" : ty2?.startsWith("video/") ? "mp4" : String(pm.name || "").split(".").pop() || "png";
        const safeExt = String(extFor(ty)).toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
        const stored = `${pm.kind}-${Date.now()}.${safeExt}`;
        const base = String(pm.name || "").replace(/\.[^.]*$/, "") || stored.replace(/\.[^.]*$/, "");
        filename = transcoded ? `${base}.${safeExt}` : (pm.name || stored);
        const bytes = new Uint8Array(await sendBlob.arrayBuffer());
        filePath = await this._writeBlobForSend(stored, bytes);
        diagnosticsSink.append("info", `media: wrote ${bytes.length} bytes to ${filePath}`);
      }
      // #470: device-to-device; the caption follows as its own message. A
      // route check that did not finish leaves no plan: try Dash first then
      // too (maybeSend falls back to email by itself).
      if (!this.chat?.isP2p && pm.plan?.route !== "email") {
        const sent = await xferMaybeSend({
          chatId: session.chatId, path: filePath, name: filename, size: pm.size,
          oneToOne: true, contactId: this.chat?.contactId ?? null,
        });
        if (sent.failed) {
          // Nothing went out: keep the file staged and say why.
          pm.stage = null;
          if (this.pendingMedia === pm) this._renderMediaRoute();
          diagnosticsSink.append("error", `${pm.kind} send failed: ${sent.error}`);
          if (this._isCurrent(session)) errToast(sent.error, 8000);
          return;
        }
        if (sent.handled) {
          unstage();
          if (!this._isCurrent(session)) return;
          if (sent.fellBack) toast(t("Velta Dash didn't work, so the file went by email"), 5000);
          if (sent.msg) this.appendOutgoing(sent.msg);
          if (text || quotedText) {
            const cap = await this._sendArchivedAware(session.chatId, { text, quoteId, quoteText, quotedText });
            if (this._isCurrent(session) && cap) this.appendOutgoing(cap);
          }
          this.onChatsChanged();
          return;
        }
      }
      if (dash) unstage(); // policy says email after all
      const msg = await this._sendArchivedAware(session.chatId, { text, viewtype: sendViewtype, file: filePath, filename, quoteId, quoteText, quotedText });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
    } catch (err) {
      pm.stage = null;
      if (this.pendingMedia === pm) this._renderMediaRoute();
      diagnosticsSink.append("error", `${pm.kind} send failed: ${err?.message || err}`);
      if (this._isCurrent(session)) errToast(t("Couldn't send the file: ") + (err?.message || err));
    }
  }


  // Consume the pending reply: full-message reply rides quotedMessageId,
  // fragment reply rides native quotedText (m.quote JustText). `prefix`
  // ("> " lines) is returned only for plain-string legacy paths (Send later,
  // local content:// caption) whose stores do not carry quotedText.
  _takeQuote() {
    const fragment = this.replyFragment?.trim() || null;
    const quoteId = fragment ? null : (this.replyTo?.id ?? null);
    const quoteText = quoteId != null ? (this.replyTo?.text || "") : null;
    const prefix = fragment
      ? fragment.split("\n").map(l => "> " + l.trimEnd()).join("\n") + "\n\n"
      : "";
    this.replyTo = null;
    this.replyFragment = null;
    this._renderReplyPreview();
    return { quoteId, quoteText, quotedText: fragment, prefix };
  }

  // Send fields for a text-less send (sticker, app): the active reply rides
  // along like it does for files, so every type shows its quote header.
  _quoteFields() {
    const { quoteId, quoteText, quotedText } = this._takeQuote();
    return { text: "", quoteId, quoteText, quotedText };
  }

  _scheduleLinkPreview() {
    clearTimeout(this._lpTimer);
    this._lpTimer = setTimeout(() => { this._refreshLinkPreview(); }, 300);
  }

  _resetLinkPreview() {
    clearTimeout(this._lpTimer);
    this._lpTimer = null;
    this._lpSeq++;
    this._lpPreview = null;
    this._lpDismissed = null;
    const bar = document.getElementById("link-preview-draft");
    if (bar) bar.hidden = true;
    syncChatViewState();
  }

  async _refreshLinkPreview() {
    const session = this._session;
    const bar = document.getElementById("link-preview-draft");
    const text = document.getElementById("composer-input")?.value || "";
    const url = senderPreviewUrl(text, {
      enabled: !!(this.chat && !this.editingMsg && !senderPreviewBlocked() && linkPreviewMode(this.chat.id, this.core.accountId) === "picture"),
      hasFile: !!this.pendingMedia,
      dismissed: this._lpDismissed,
    });
    if (!url || !bar) {
      this._lpPreview = null;
      if (bar) bar.hidden = true;
      syncChatViewState();
      return;
    }
    if (this._lpPreview?.url === url && !bar.hidden) return;
    const token = ++this._lpSeq;
    const preview = await linkPreview(text, this.chat?.id, this.core.accountId);
    if (!this._isCurrent(session) || token !== this._lpSeq) return;
    const urlNow = senderPreviewUrl(document.getElementById("composer-input")?.value || "", {
      enabled: !!(this.chat && !this.editingMsg && linkPreviewMode(this.chat.id, this.core.accountId) === "picture"),
      hasFile: !!this.pendingMedia,
      dismissed: this._lpDismissed,
    });
    if (urlNow !== url || !preview) {
      if (urlNow !== url) return;
      this._lpPreview = null;
      bar.hidden = true;
      syncChatViewState();
      return;
    }
    this._lpPreview = { url, preview };
    const body = bar.querySelector("[data-lp-body]");
    if (body) body.innerHTML = linkPreviewCardHtml(preview, url, { link: false });
    bar.hidden = false;
    syncChatViewState();
  }

  // Bake the composer card to WebP (JPEG if the webview won't) and send it.
  // Returns the sent message, or null so the caller can send plain text.
  async _sendPreviewImage(session, text, baked, quoteId, quoteText, quotedText = null) {
    try {
      const blob = await renderPreviewImage(baked.preview, baked.url);
      if (!blob) return null;
      const ext = blob.type === "image/webp" ? "webp" : "jpg";
      const filename = `lp-${Date.now()}.${ext}`;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const filePath = await this._writeBlobForSend(filename, bytes);
      return await this._sendArchivedAware(session.chatId, {
        text, viewtype: "image", file: filePath, filename, quoteId, quoteText, quotedText,
      });
    } catch (e) {
      diagnosticsSink.append("error", `link preview image failed: ${e?.message || e}`);
      return null;
    }
  }

  // ---- scheduled messages (app.js sets this.scheduled; scheduled-ui.js) ----

  // Text only for now: attachments, voice and edits keep the normal path.
  async _sendLater() {
    if (this._sendLaterOpen || !sendLaterEnabled()) return;
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || !this.scheduled) return;
    if (this.chat.isP2p) { toast(t("Local chats can't schedule messages")); return; }
    if (this.editingMsg) return;
    if (this.pendingMedia || this._voice) { toast(t("Attachments can't be scheduled yet")); return; }
    const input = document.getElementById("composer-input");
    if (!input.value.trim()) { toast(t("Type a message first, then choose Send later")); input.focus(); return; }
    this._sendLaterOpen = true;
    let at;
    try { at = await this.scheduled.pickTime(); } finally { this._sendLaterOpen = false; }
    if (at == null || !this._isCurrent(session)) return;
    const text = input.value.trim();
    if (!text) return;
    const quoteId = this.replyFragment ? null : (this.replyTo?.id ?? null);
    const fragment = this.replyFragment?.trim();
    const prefix = fragment ? fragment.split("\n").map(l => "> " + l.trimEnd()).join("\n") + "\n\n" : "";
    const ok = await this.scheduled.add({ chatId: session.chatId, text: prefix + text, quoteId, dueAt: at });
    if (!ok || !this._isCurrent(session)) return;
    this._takeQuote();
    input.value = "";
    sizeComposer(input);
    this._resetLinkPreview();
    this._typingStop();
  }

  // "N scheduled" chip above the composer; tap opens this chat's list.
  renderScheduledChip() {
    const composer = document.getElementById("main-composer");
    if (!composer) return;
    let chip = document.getElementById("sched-chip");
    const n = this.chat && this.scheduled ? this.scheduled.count(this.chat.id) : 0;
    if (!n) { if (chip) chip.hidden = true; return; }
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.id = "sched-chip";
      chip.className = "sched-chip";
      chip.addEventListener("click", () => { if (this.chat) this.scheduled?.openList(this.chat.id); });
      composer.before(chip);
    }
    chip.hidden = false;
    chip.innerHTML = ICO.clock + "<span>" + escapeHtml(t("{n} scheduled", { n })) + "</span>";
    chip.setAttribute("aria-label", t("{n} scheduled messages in this chat", { n }));
  }

  async _send() {
    const session = this._session;
    const input = document.getElementById("composer-input");
    const text = input.value.trim();
    if (!this._isCurrent(session) || !this.chat) return;
    this._typingStop();
    if (this._voice) { this._stopVoice(true); return; }
    if (this.pendingMedia) {
      // Attachment pending: caption = composer text (may be empty).
      await this._sendPendingMedia(session);
      return;
    }
    if (!text) return;
    this._recentCmds?.hide();
    this._mentions?.hide();
    if (!this.editingMsg) recordCommand(this.core.accountId, session.chatId, text);
    const url = senderPreviewUrl(text, {
      enabled: !!(this.chat && !this.editingMsg && !senderPreviewBlocked() && linkPreviewMode(this.chat.id, this.core.accountId) === "picture"),
      hasFile: false,
      dismissed: this._lpDismissed,
    });
    const attach = this._lpPreview && this._lpPreview.url === url ? this._lpPreview : null;
    input.value = "";
    sizeComposer(input);
    this._resetLinkPreview();
    if (this.editingMsg) {
      const editing = this.editingMsg;
      this.editingMsg = null;
      this._renderReplyPreview();
      try {
        await this.core.editMessage(session.chatId, editing.id, text);
      } catch (err) {
        if (this._isCurrent(session)) errToast(t("Couldn't edit message: ") + (err.message || err));
      }
      return;
    }
    const { quoteId, quoteText, quotedText } = this._takeQuote();
    try {
      let msg = null;
      if (attach) msg = await this._sendPreviewImage(session, text, attach, quoteId, quoteText, quotedText);
      if (!msg) msg = await this._sendArchivedAware(session.chatId, { text, quoteId, quoteText, quotedText });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Couldn't send message: ") + (err.message || err));
    }
  }

  _showVoiceRec(on) {
    const bar = document.getElementById("voice-rec");
    if (bar) bar.hidden = !on;
    if (!on) {
      const label = document.getElementById("voice-rec-label");
      if (label) label.textContent = t("Recording 0:00");
    }
    syncComposerState(document.getElementById("composer-input"));
    syncChatViewState();
  }

  // Record, then send the blob as a Voice message with a real file. A voice
  // viewtype without a file is what the core rejects ("attachment missing").
  async _recordVoice() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || this.chat.isP2p || this._voice) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      errToast(t("Voice recording isn't available here"));
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const denied = err?.name === "NotAllowedError" || err?.name === "SecurityError";
      if (this._isCurrent(session)) errToast(denied
        ? t("Microphone access is blocked. Enable it in system settings, then try again.")
        : t("Couldn't use the microphone: ") + (err?.message || err));
      return;
    }
    if (!this._isCurrent(session)) { stream.getTracks().forEach(t => t.stop()); return; }
    const picked = voiceFileExt(t => MediaRecorder.isTypeSupported(t));
    let rec;
    try {
      rec = picked.mime ? new MediaRecorder(stream, { mimeType: picked.mime }) : new MediaRecorder(stream);
    } catch (err) {
      stream.getTracks().forEach(t => t.stop());
      if (this._isCurrent(session)) errToast(t("Couldn't start recording: ") + (err?.message || err));
      return;
    }
    const chunks = [];
    rec.addEventListener("dataavailable", e => { if (e.data?.size) chunks.push(e.data); });
    const voice = {
      rec, chunks, stream, session,
      ext: extForMime(rec.mimeType || picked.mime),
      mime: rec.mimeType || picked.mime || "audio/webm",
      started: Date.now(), send: false, done: false, timer: 0,
    };
    this._voice = voice;
    this._showVoiceRec(true);
    const tick = () => {
      if (this._voice !== voice) return;
      const s = Math.floor((Date.now() - voice.started) / 1000);
      const label = document.getElementById("voice-rec-label");
      if (label) label.textContent = t("Recording {time}", { time: formatDuration(s) });
      voice.timer = setTimeout(tick, 500);
    };
    tick();
    rec.addEventListener("stop", () => { this._finishVoice(voice); });
    rec.start();
  }

  _stopVoice(send) {
    const voice = this._voice;
    if (!voice || voice.done) return;
    voice.send = !!send;
    try {
      if (voice.rec.state === "recording") { voice.rec.stop(); return; }
    } catch { /* already stopped */ }
    this._finishVoice(voice);
  }

  async _finishVoice(voice) {
    if (voice.done) return;
    voice.done = true;
    if (this._voice === voice) this._voice = null;
    clearTimeout(voice.timer);
    voice.stream.getTracks().forEach(t => t.stop());
    this._showVoiceRec(false);
    if (!voice.send) return;
    const blob = new Blob(voice.chunks, { type: voice.mime });
    if (!blob.size) {
      if (this._isCurrent(voice.session)) errToast(t("Couldn't send voice message: recording was empty"));
      return;
    }
    await this._sendVoiceFile(voice.session, blob, voice.ext);
  }

  async _sendVoiceFile(session, blob, ext) {
    try {
      const filename = `voice-${Date.now()}.${ext || "webm"}`;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const filePath = await this._writeBlobForSend(filename, bytes);
      if (!this._isCurrent(session)) return;
      const { quoteId, quoteText, quotedText } = this._takeQuote();
      const msg = await this._sendArchivedAware(session.chatId, {
        text: "", viewtype: "voice", file: filePath, filename, quoteId, quoteText, quotedText,
      });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Couldn't send voice message: ") + (err.message || err));
    }
  }

  // PWA / browser: no Tauri path. cancel is Chromium 113+; older Safari can leave this pending.
  _pickLocalFile(kind) {
    const input = document.createElement("input");
    input.type = "file";
    if (kind === "image" || kind === "camera") input.accept = "image/*";
    else if (kind === "video") input.accept = "video/*";
    if (kind === "image") input.multiple = true;
    if (kind === "camera") input.capture = "environment";
    return new Promise(resolve => {
      let done = false;
      const finish = (file) => { if (done) return; done = true; resolve(file || null); };
      input.addEventListener("change", () => {
        const list = [...(input.files || [])];
        finish(kind === "image" ? list : (list[0] || null));
      });
      input.addEventListener("cancel", () => finish(null));
      input.click();
    });
  }

  // #120: two or more gallery images each go out as their own message.
  // One image still stops in the composer strip so it can take a caption.
  async _sendSeparateImages(session, paths) {
    const invoke = tauriInvoke();
    let quote = null;
    let sent = 0;
    const loop = String(session.chatId || "").startsWith("p2p:") || String(session.chatId || "").startsWith("p2pg:");
    for (let i = 0; i < paths.length; i++) {
      if (!this._isCurrent(session)) return;
      const picked = paths[i];
      let resolved;
      try {
        if (/^content:\/\//.test(picked)) {
          resolved = await invoke("resolve_content_uri", { uri: picked, filename: `${Date.now()}-${i}`, encrypt: true });
        } else {
          await invoke("allow_picked_path", { path: picked }).catch(e => rustLog(`allow_picked_path: ${e}`));
          resolved = await resolveAttachmentPath(picked, picked.replace(/\\/g, "/").split("/").pop());
        }
        if (!this._isCurrent(session)) return;
        if (!resolved) throw new Error("unresolved");
        if (!quote) quote = this._takeQuote();
        const q = sent === 0 ? quote : { quoteId: null, quoteText: null, quotedText: null };
        resolved = (await this._heicToPhoto(resolved, picked)) || resolved;
        if (!this._isCurrent(session)) return;
        const picked1 = await this._avifPhotoForSend(resolved, String(resolved).replace(/\\/g, "/").split("/").pop() || "image");
        if (!this._isCurrent(session)) return;
        const msg = await this._sendArchivedAware(session.chatId, {
          text: "", viewtype: picked1.viewtype, file: picked1.path, filename: picked1.name,
          quoteId: q.quoteId, quoteText: q.quoteText, quotedText: q.quotedText,
        });
        if (!this._isCurrent(session)) return;
        this.appendOutgoing(msg);
        sent++;
      } catch (err) {
        if (!this._isCurrent(session)) return;
        if (!loop) {
          errToast(t("Could not send image: ") + (err?.message || err));
          continue;
        }
        if (!quote) quote = this._takeQuote();
        const q = sent === 0 ? quote : { quoteId: null, quoteText: null, quotedText: null };
        const name = String(resolved || picked).replace(/\\/g, "/").split("/").pop() || "image";
        const msg = await this._sendArchivedAware(session.chatId, {
          text: "", viewtype: "image", file: resolved || picked, filename: name,
          quoteId: q.quoteId, quoteText: q.quoteText, quotedText: q.quotedText,
          sendError: String(err?.message || err),
        }).catch(() => null);
        if (!this._isCurrent(session)) return;
        if (msg) this.appendOutgoing(msg);
        sent++;
      }
    }
    if (sent) this.onChatsChanged();
  }

  // #120 on the PWA: gallery files are Blobs, not core paths. One image still
  // stops in the composer; several each go out as their own message.
  async _sendLocalImages(session, files) {
    try {
      let quote = null;
      let sent = 0;
      for (const file of files) {
        if (!this._isCurrent(session)) return;
        const name = file.name || `image-${Date.now()}.png`;
        const ext = String(name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
        const bytes = new Uint8Array(await file.arrayBuffer());
        const path = await this._writeBlobForSend(`image-${Date.now()}-${sent}.${ext}`, bytes);
        const one = await this._avifPhotoForSend(path, name, bytes, file.type);
        if (!this._isCurrent(session)) return;
        if (!quote) quote = this._takeQuote();
        const q = sent === 0 ? quote : { quoteId: null, quoteText: null, quotedText: null };
        const msg = await this._sendArchivedAware(session.chatId, {
          text: "", viewtype: one.viewtype, file: one.path, filename: one.name,
          quoteId: q.quoteId, quoteText: q.quoteText, quotedText: q.quotedText,
        });
        if (!this._isCurrent(session)) return;
        this.appendOutgoing(msg);
        sent++;
      }
      if (sent) this.onChatsChanged();
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Could not send image: ") + (err?.message || err));
    }
  }

  // One photo of a multi-pick (#120) that skips the composer strip. AVIF goes
  // through the same conversion as a staged photo: WebP (a real Image for
  // every client), or the original as a File when it stays AVIF. Anything
  // else is returned unchanged as an Image.
  async _avifPhotoForSend(path, name, bytes = null, mime = "") {
    const same = { path, name, viewtype: "image" };
    if (!isAvifAttachment({ fileMime: mime, fileName: name, filePath: path })) return same;
    try {
      const ic = await import("./image-compress.js"); // lazy (fix 5)
      const src = bytes || await attachmentBytes(this.core, path);
      const r = await ic.compressImage(new Blob([src], { type: "image/avif" }), {
        name, quality: mediaQualitySetting(), webp: ic.compressEnabled(), resize: ic.resizeEnabled(),
      });
      diagnosticsSink.append("info", r.transcoded
        ? `media: avif photo transcoded ${r.from} → ${r.to} bytes`
        : `media: avif photo sent as a file (${r.reason})`);
      if (!r.transcoded) return { path, name, viewtype: "file" };
      const out = new Uint8Array(await r.blob.arrayBuffer());
      return { path: await this._writeBlobForSend(`image-${Date.now()}.webp`, out), name: r.name, viewtype: "image" };
    } catch (err) {
      diagnosticsSink.append("warning", `media: avif convert failed: ${err?.message || err}`);
      return { path, name, viewtype: "file" };
    }
  }

  // Sending or opening an app records it for the attach menu (#137).
  _rememberApp(name, file, filename) {
    if (!file) return;
    recordApp(this.core?.accountId, { name, file, filename });
  }

  async _resendStoredApp(session, app) {
    if (!this._isCurrent(session) || !this.chat || !app?.file) return;
    try {
      const msg = await this._sendArchivedAware(session.chatId, {
        viewtype: "webxdc", file: app.file, filename: app.filename || "app.xdc", ...this._quoteFields(),
      });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
      this._rememberApp(app.name, msg?.filePath || app.file, msg?.fileName || app.filename);
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Could not send app: ") + (err?.message || err));
    }
  }

  async _sendCatalogApp(session, app, bytes) {
    if (!this._isCurrent(session) || !this.chat) throw new Error(t("Chat closed"));
    const filename = app.filename || "app.xdc";
    const path = await this._writeBlobForSend(filename, bytes);
    if (!this._isCurrent(session)) throw new Error(t("Chat closed"));
    const msg = await this._sendArchivedAware(session.chatId, {
      viewtype: "webxdc", file: path, filename, ...this._quoteFields(),
    });
    if (!this._isCurrent(session)) return;
    this.appendOutgoing(msg);
    this.onChatsChanged();
    this._rememberApp(app.name, msg?.filePath || path, msg?.fileName || filename);
  }

  // Posts app/builtin/send-direct.xdc (built by tools/build-builtin-xdc.mjs)
  // into the chat and opens it so the sender can pick the file right away.
  async _sendDirectApp() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    try {
      // #138: never send unless a valid .xdc is on disk (see builtin-xdc.js).
      const invoke = tauriInvoke();
      const path = await prepareBuiltinXdc("send-direct", {
        invoke, fetchImpl: (u) => fetch(u), baseURI: document.baseURI,
        writeFile: (n, b) => this._writeBlobForSend(n, b),
      });
      if (!path) throw new Error("built-in app could not be prepared");
      if (!this._isCurrent(session)) return;
      const msg = await this._sendArchivedAware(session.chatId, { viewtype: "webxdc", file: path, filename: "send-direct.xdc", ...this._quoteFields() });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
      this._rememberApp("Velta Beam", msg?.filePath || path, msg?.fileName || "send-direct.xdc");
      if (msg?.id != null) openWebxdc(msg.id, "Velta Beam", { panel: true, chatId: session.chatId });
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Could not start direct send: ") + (err?.message || err), 4000);
    }
  }

  _wireGroupCallCard(card, m) {
    const fc = m.fromContact || {};
    const open = () => {
      this._rememberApp("Velta Circle", m.filePath, m.fileName || "group-call.xdc");
      openWebxdc(m.id, "Velta Circle", { chatId: this.chat?.id, groupCall: true });
    };
    // One wiring per card node for its lifetime; drawing only while it is in
    // the document (cached rows re-attach, see _gcRefresh above).
    const w = wireCard(card, {
      core: this.core, msgId: m.id, alive: () => card.isConnected,
      creatorName: fc.id === 1 ? "you" : fc.name,
      live: () => { const s = currentGroupCall(); return s && s.msgId === m.id ? s.snapshot() : null; },
      onCallChange: (cb) => onGroupCallChange(cb),
      join: async () => { await joinGroupCallFor(m.id); open(); },
      leave: () => leaveGroupCall(),
      open,
    });
    card._gcRefresh = () => w.refresh();
  }

  // Posts app/builtin/group-call.xdc (one message = one call room) and opens
  // it; the app's Join button asks for consent, the host runs the call.
  async _startGroupCall() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    const title = await askGroupCallName();
    if (title == null || !this._isCurrent(session)) return;
    try {
      const invoke = tauriInvoke();
      const path = await prepareBuiltinXdc("group-call", {
        invoke, fetchImpl: (u) => fetch(u), baseURI: document.baseURI,
        writeFile: (n, b) => this._writeBlobForSend(n, b),
      });
      if (!path || !this._isCurrent(session)) return;
      const msg = await this._sendArchivedAware(session.chatId, { viewtype: "webxdc", file: path, filename: "group-call.xdc", ...this._quoteFields() });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
      this._rememberApp("Velta Circle", msg?.filePath || path, msg?.fileName || "group-call.xdc");
      if (msg?.id == null) return;
      await announceGroupCall(msg.id, title).catch(() => {});
      // The starter joins right away (consent prompt), then sees the call screen.
      try { await joinGroupCallFor(msg.id); } catch {}
      openWebxdc(msg.id, "Velta Circle", { chatId: session.chatId, groupCall: true });
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Could not start a group call: ") + (err?.message || err), 4000);
    }
  }

  // Cryptex link in a message: open -> token -> file, in one tap (Tauri).
  async _fetchCryptex(m, btn) {
    const link = parseCryptexLink(m.text);
    if (!link || btn.disabled) return;
    btn.disabled = true;
    const label = btn.querySelector("span");
    const prev = label?.textContent;
    if (label) label.textContent = t("Downloading…");
    try {
      const { fetchCryptexLink } = await import("./large-file.js");
      const saved = await fetchCryptexLink(link);
      if (saved) toast(t("Saved"));
    } catch (err) {
      if (!/cancel/i.test(String(err?.message || err))) errToast(t("Couldn't download: ") + (err?.message || err));
    } finally {
      btn.disabled = false;
      if (label) label.textContent = prev;
    }
  }

  async _sendLargeFile() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    const { sendLargeFile } = await import("./large-file.js"); // lazy (fix 5)
    if (!this._isCurrent(session)) return;
    await sendLargeFile({
      accountId: this.core.accountId,
      isCurrent: () => this._isCurrent(session),
      send: async (text) => {
        const msg = await this._sendArchivedAware(session.chatId, { text });
        if (this._isCurrent(session)) { this.appendOutgoing(msg); this.onChatsChanged(); }
        return msg;
      },
    });
  }

  // #454: extract a received folder zip. The archive's relative paths are
  // honored under a destination the user picks (the save dialog's directory
  // return is a shell concern — here: save next to the archive in blobs via
  // save_attachment's dialog flow). Bytes come through read_media_bytes so
  // the VLTA/plaintext pipeline applies.
  async _extractFolderZip(m) {
    const invoke = tauriInvoke();
    if (!invoke) return;
    try {
      const base = String(m.fileName || "folder.zip").replace(/\.zip$/i, "");
      // The user picks the destination; entries land under <dest>/<base>/<rel>.
      // Rust streams the archive entry by entry (paths and CRCs checked), so
      // a multi-GB folder never sits in memory.
      let wrote;
      if (isAndroid()) {
        // Android has no directory dialog in the plugin: the system folder
        // picker (SAF tree) and a SAF writer on the Rust side.
        const tree = await invoke("saf_pick_tree");
        if (!tree) return;
        toast(t("Extracting…"));
        wrote = await invoke("extract_zip_to_tree", { src: m.filePath, tree, base });
      } else {
        const dir = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false, title: t("Extract to…") } });
        const dest = (Array.isArray(dir) ? dir[0] : dir) || "";
        if (!dest) return;
        await invoke("allow_picked_path", { path: dest }).catch(e => rustLog(`allow_picked_path: ${e}`));
        toast(t("Extracting…"));
        wrote = await invoke("extract_zip_file", { src: m.filePath, dest, base });
      }
      toast(t("Extracted {n} files", { n: wrote }));
      diagnosticsSink.append("info", `folder zip extracted: ${wrote} entries under ${base}/`);
    } catch (err) {
      errToast(t("Couldn't extract: ") + (err?.message || err));
      diagnosticsSink.append("error", `folder extract failed: ${err?.message || err}`);
    }
  }

  // #454: whole folder as one p2p transfer. The dialog picks the folder,
  // Rust walks it and writes a STORE zip straight into the stored copy
  // (p2p_send_folder), then streams it like any file. Nothing is zipped or
  // held in the renderer.
  async _sendFolder() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    const invoke = tauriInvoke();
    if (!invoke) { errToast(t("Sending a folder needs the Velta app")); return; }
    const android = isAndroid();
    let picked;
    try {
      // Android: the system folder picker returns a SAF tree URI that Rust
      // lists and reads through the ContentResolver.
      picked = android
        ? await invoke("saf_pick_tree")
        : await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
    } catch (err) {
      diagnosticsSink.append("warning", `folder picker failed: ${err?.message || err}`);
      if (android && this._isCurrent(session)) errToast(t("Couldn't open the folder picker"));
      return;
    }
    const folder = (Array.isArray(picked) ? picked[0] : picked) || "";
    if (!folder || !this._isCurrent(session)) return;
    if (!android) await invoke("allow_picked_path", { path: folder }).catch(e => rustLog(`allow_picked_path: ${e}`));
    // One walk, in Rust, after the bubble is up. The engine's limit is free space.
    toast(t("Packing the folder…"));
    try {
      const msg = android
        ? await lcSendTree(session.chatId, folder, "")
        : await lcSendFolder(session.chatId, folder, "");
      if (this._isCurrent(session) && msg) { this.appendOutgoing(msg); this.onChatsChanged(); }
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Couldn't send the folder: ") + (err?.message || err));
      diagnosticsSink.append("error", `folder send failed: ${err?.message || err}`);
    }
  }

  async _sendAttachment(kind) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;

    if (kind === "voice") { await this._recordVoice(); return; }

    let filters;
    if (kind === "image") {
      filters = [{ name: t("Images"), extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"] }];
    } else if (kind === "video") {
      filters = [{ name: t("Videos"), extensions: ["mp4", "mov", "mkv", "avi", "webm"] }];
    } else {
      filters = [{ name: t("All files"), extensions: ["*"] }];
    }

    const invoke = tauriInvoke();
    if (!invoke) {
      const file = await this._pickLocalFile(kind);
      if (!file || (Array.isArray(file) && !file.length) || !this._isCurrent(session)) return;
      if (Array.isArray(file)) {
        if (file.length === 1) this._setPendingMedia("image", file[0], null, file[0].name);
        else await this._sendLocalImages(session, file);
        return;
      }
      const mediaKind = kind === "camera" ? "image" : kind;
      if (mediaKind === "image" || mediaKind === "video" || mediaKind === "file") this._setPendingMedia(mediaKind, file, null, file.name);
      return;
    }

    try {
      // pickerMode asks Android for plain image/* or video/* (every gallery
      // handles that) instead of */* + EXTRA_MIME_TYPES; desktop ignores it.
      const pickerMode = kind === "image" ? "image" : kind === "video" ? "video" : undefined;
      diagnosticsSink.append("info", `picker open kind=${kind}`);
      const pickStart = Date.now();
      let picked = await invoke("plugin:dialog|open", { options: { multiple: kind === "image", filters, pickerMode } });
      if (!this._isCurrent(session)) return;
      const paths = (Array.isArray(picked) ? picked : picked ? [picked] : []).filter(Boolean);
      if (kind === "image" && paths.length > 1) {
        await this._sendSeparateImages(session, paths);
        return;
      }
      picked = paths[0];
      if (!picked) {
        // The dialog plugin turns every Android failure into "nothing
        // picked" and drops the reason, so log it; an empty result this
        // fast means the picker never showed, not that the user cancelled.
        const ms = Date.now() - pickStart;
        diagnosticsSink.append("warning", `picker returned nothing after ${ms} ms (kind=${kind})`);
        if (ms < 1000) {
          toast(kind === "image" ? t("Couldn't open the photo picker")
            : kind === "video" ? t("Couldn't open the video picker")
            : t("Couldn't open the file picker"), 4000, { danger: true });
        }
        return;
      }
      // V-07/#65: fs reads are scope-gated — the user's pick itself is the
      // consent; add exactly that path to the fs runtime scope.
      if (!/^content:\/\//.test(picked)) {
        await invoke("allow_picked_path", { path: picked }).catch(e => rustLog(`allow_picked_path: ${e}`));
      }
      // The Android picker returns content:// URIs that neither tauri-plugin-fs
      // nor the core can read — copy the bytes into app storage via
      // ContentResolver first (resolve_content_uri in lib.rs). The resolved
      // path carries the real display name, which the type detection needs
      // (the raw content id has no extension).
      // #454: a generic file into a Loop chat streams straight from the
      // content:// URI (Rust reads it once into the stored copy), so a
      // multi-GB pick is not first copied into uploads/.
      if (kind === "file" && this.chat?.isP2p && !this.chat?.isP2pGroup && /^content:\/\//.test(picked)) {
        const { prefix } = this._takeQuote();
        const msg = await lcSendContentUri(session.chatId, picked, prefix || "");
        if (!this._isCurrent(session)) return;
        if (msg) { this.appendOutgoing(msg); this.onChatsChanged(); }
        return;
      }
      // Desktop video / big-file picks stage in the background: the strip
      // (kind glyph + spinner + "Preparing file…") appears at once instead of
      // after the copy+seal pass. Images stay synchronous (small), content://
      // URIs already stream in Rust, and a small file still sends at once.
      const pickedNameEarly = String(picked).replace(/\\/g, "/").split("/").pop() || "";
      const imageExt = kind !== "video" && ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"].includes(extOf(pickedNameEarly).toLowerCase());
      if (!imageExt && !/^content:\/\//.test(picked) && (kind === "video" || (kind === "file" && !this.chat?.isP2p))) {
        const pickedName = pickedNameEarly || "attachment";
        const pickedExt = extOf(pickedName).toLowerCase();
        const pickedView = ["mp4", "mov", "mkv", "avi", "webm"].includes(pickedExt) ? "video"
          : ["mp3", "m4a", "ogg", "wav", "flac"].includes(pickedExt) ? "audio" : "file";
        // A plain file only strips over the Dash threshold; the plaintext
        // original's size is instant to read.
        let big = kind === "video";
        if (!big) {
          const s = await invoke("xfer_file_size", { path: picked }).catch(() => null);
          if (!this._isCurrent(session)) return;
          big = s != null && Number(s) > XFER_THRESHOLD;
        }
        if (big) {
          this._queueStagedMedia(picked, pickedName, pickedView);
          return;
        }
      }
      // Android video picks are content:// — the copy is already a Rust stream,
      // but it used to finish before the strip existed. Same spinner.
      if (kind === "video" && /^content:\/\//.test(picked)) {
        this._queueStagedMedia(picked, t("Video"), "video", true);
        return;
      }
      let resolved;
      if (/^content:\/\//.test(picked)) {
        resolved = await invoke("resolve_content_uri", { uri: picked, filename: String(Date.now()), encrypt: true });
        if (!this._isCurrent(session)) return;
        diagnosticsSink.append("info", `attachment copied to ${resolved}`);
      } else {
        resolved = await resolveAttachmentPath(picked, picked.replace(/\\/g, "/").split("/").pop());
      }
      if (!this._isCurrent(session)) return;
      // HEIC/HEIF: the WebView cannot decode it, so it went out as a generic
      // file with no preview. Android turns it into a full-size photo at pick
      // time; with "Compress photos" off, or where the platform cannot read
      // it, the original goes on unchanged.
      resolved = (await this._heicToPhoto(resolved, picked)) || resolved;
      if (!this._isCurrent(session)) return;
      const name = resolved.replace(/\\/g, "/").split("/").pop() || "attachment";

      // Images and videos go through the pending-attachment strip (caption =
      // composer text); other files send immediately as before. A HEIC that
      // stayed HEIC is a photo only where this WebView can show it.
      const exts = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif" };
      const lower = extOf(resolved).toLowerCase();
      const heic = lower === "heic" || lower === "heif";
      const isImage = Object.keys(exts).includes(lower) || (heic && await this._imageDecodes(resolved));
      if (!this._isCurrent(session)) return;
      if ((kind === "image" && !heic) || isImage) {
        const mime = exts[lower] || (heic ? "image/heic" : "image/png");
        const bytes = await attachmentBytes(this.core, resolved);
        const blob = new Blob([bytes], { type: mime });
        if (!this._isCurrent(session)) return;
        this._setPendingMedia("image", blob, resolved, name);
        return;
      }
      if (kind === "video") {
        // Preview streams from the file URL — a 500 MB video must not enter
        // RAM just to be shown; corePath is kept so send never re-writes it.
        this._setPendingMedia("video", fileUrl(resolved), resolved, name);
        return;
      }

      const ext = extOf(name);
      let viewtype = "file";
      if (["mp4", "mov", "mkv", "avi", "webm"].includes(ext)) viewtype = "video";
      else if (["mp3", "m4a", "ogg", "wav", "flac"].includes(ext)) viewtype = "audio";
      // #470: a big file stages like a video so the route (Velta Dash or
      // email, or too big for both) shows before Send.
      const size = await invoke("xfer_file_size", { path: resolved }).catch(() => null);
      if (!this._isCurrent(session)) return;
      if (size != null && Number(size) > XFER_THRESHOLD && !this.chat?.isP2p) {
        if (viewtype === "video") this._setPendingMedia("video", fileUrl(resolved), resolved, name, { size: Number(size) });
        else this._setPendingMedia("file", new Blob([]), resolved, name, { size: Number(size), viewtype });
        return;
      }
      const { quoteId, quoteText, quotedText } = this._takeQuote();
      const msg = await this._sendArchivedAware(session.chatId, { text: "", viewtype, file: resolved, filename: name, quoteId, quoteText, quotedText });
      if (!this._isCurrent(session)) return;
      this.appendOutgoing(msg);
      this.onChatsChanged();
    } catch (err) {
      if (!this._isCurrent(session)) return;
      diagnosticsSink.append("error", `send ${kind} failed: ${err.message || err}`);
      errToast(t("Could not send file: ") + (err.message || err), 4000);
      console.error(err);
    }
  }

  // Desktop drag-and-drop: Tauri hands the dropped paths to the page as
  // tauri://drag-drop (the WebView never sees the files). One file stages in
  // the attachment strip like a pick: videos and photos with their preview,
  // anything else as a file row; nothing is sent until Send.
  _bindFileDrop() {
    const listen = window.__TAURI__?.event?.listen;
    if (typeof listen !== "function" || isAndroid()) return;
    listen("tauri://drag-drop", (ev) => this._stageDroppedFiles(ev?.payload?.paths)).catch(() => {});
  }

  async _stageDroppedFiles(paths) {
    const session = this._session;
    const invoke = tauriInvoke();
    if (!invoke || !this._isCurrent(session) || !this.chat || this.readOnly) return;
    const list = (Array.isArray(paths) ? paths : []).filter(p => typeof p === "string" && p);
    if (!list.length) return;
    if (list.length > 1) { toast(t("Drop one file at a time")); return; }
    const picked = list[0];
    try {
      // The drop is the user's consent, as with the picker (V-07/#65).
      await invoke("allow_picked_path", { path: picked }).catch(e => rustLog(`allow_picked_path: ${e}`));
      const name = picked.replace(/\\/g, "/").split("/").pop() || "attachment";
      const ext = extOf(name).toLowerCase();
      if (["mp4", "mov", "mkv", "avi", "webm", "m4v"].includes(ext)) {
        this._queueStagedMedia(picked, name, "video");
        diagnosticsSink.append("info", `drop: staged ${name}`);
        return;
      }
      const images = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif" };
      if (!images[ext] && !this.chat?.isP2p) {
        const s = await invoke("xfer_file_size", { path: picked }).catch(() => null);
        if (!this._isCurrent(session)) return;
        const viewtype = ["mp3", "m4a", "ogg", "wav", "flac"].includes(ext) ? "audio" : "file";
        if (s != null && Number(s) > XFER_THRESHOLD) {
          this._queueStagedMedia(picked, name, viewtype);
          diagnosticsSink.append("info", `drop: staged ${name}`);
          return;
        }
      }
      const resolved = await resolveAttachmentPath(picked, name);
      if (!this._isCurrent(session)) return;
      if (images[ext]) {
        const bytes = await attachmentBytes(this.core, resolved);
        if (!this._isCurrent(session)) return;
        this._setPendingMedia("image", new Blob([bytes], { type: images[ext] }), resolved, name);
      } else {
        const size = await invoke("xfer_file_size", { path: resolved }).catch(() => null);
        if (!this._isCurrent(session)) return;
        const viewtype = ["mp3", "m4a", "ogg", "wav", "flac"].includes(ext) ? "audio" : "file";
        this._setPendingMedia("file", new Blob([]), resolved, name, { size: size == null ? null : Number(size), viewtype });
      }
      diagnosticsSink.append("info", `drop: staged ${name}`);
    } catch (err) {
      if (!this._isCurrent(session)) return;
      diagnosticsSink.append("error", `drop failed: ${err?.message || err}`);
      errToast(t("Could not send file: ") + (err?.message || err), 4000);
    }
  }

  // A staged HEIC/HEIF pick as a photo the WebView can show, crop and
  // compress. Android decodes it with the platform decoder, which the WebView
  // lacks: a full-size JPEG, or PNG with transparency. Elsewhere, with
  // "Compress photos" off, or when the platform cannot read the file, this
  // returns null and the original goes on unchanged.
  async _heicToPhoto(path, contentUri) {
    const name = String(path).replace(/\\/g, "/").split("/").pop() || "";
    if (!/\.(heic|heif)$/i.test(name) || !/^content:\/\//.test(contentUri || "")) return null;
    const invoke = tauriInvoke();
    if (!invoke || !(await import("./image-compress.js")).compressEnabled()) return null;
    try {
      const photo = await withTimeout(invoke("convert_heic_photo", { uri: contentUri, filename: name }), loopSendMs.wait, "convert_heic_photo");
      if (photo) diagnosticsSink.append("info", `HEIC photo converted for sending: ${String(photo).replace(/\\/g, "/").split("/").pop()}`);
      return photo || null;
    } catch (err) {
      diagnosticsSink.append("warning", `HEIC convert failed: ${err?.message || err}`);
      throw err;
    }
  }

  // Can this WebView decode the image at `path`? HEIC only where the OS
  // supports it (macOS; Windows with the HEIF codec).
  async _imageDecodes(path) {
    try {
      const bmp = await createImageBitmap(new Blob([await attachmentBytes(this.core, path)]));
      bmp.close?.();
      return true;
    } catch { return false; }
  }

  // #97 share-in: another app shared text and/or files into this chat.
  // Text alone lands in the composer and one photo or video in the
  // attachment strip with the text as its caption, so the user reviews it
  // and taps Send (the official clients' pattern). Documents and several
  // files go out right away, like a picked file. Returns "staged", "sent"
  // or null when the view moved on (closed, other chat, other profile).
  async receiveShare({ text = "", files = [] } = {}) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return null;
    const invoke = tauriInvoke();
    if (this.readOnly && this.chat.kind === "channel" && this.core.canSend) {
      // openChat starts a channel read-only until its rights check lands.
      const can = await this.core.canSend(session.chatId).catch(() => false);
      if (!this._isCurrent(session)) return null;
      if (can) this.readOnly = false;
    }
    if (this.readOnly) throw new Error(t("You can't write in this chat"));
    // One video from Send to / Open with: strip first, copy behind the spinner.
    if (files.length === 1 && invoke && !/^content:\/\//i.test(files[0]) && shareViewtype(files[0]) === "video") {
      const file = files[0];
      const name = String(file).replace(/\\/g, "/").split("/").pop() || "video";
      await invoke("allow_picked_path", { path: file }).catch(e => rustLog(`allow_picked_path: ${e}`));
      if (!this._isCurrent(session)) return null;
      this._queueStagedMedia(file, name, "video");
      const input = document.getElementById("composer-input");
      if (text && input) {
        input.value = input.value.trim() ? `${input.value}\n${text}` : text;
        sizeComposer(input);
        this._scheduleLinkPreview();
      }
      input?.focus();
      return "staged";
    }
    let resolved = [];
    for (const file of files) {
      let path = file;
      if (/^content:\/\//i.test(file)) {
        if (!invoke) throw new Error(t("Sending that file needs the Velta app"));
        path = await invoke("resolve_content_uri", { uri: file, filename: String(Date.now()), encrypt: true });
      } else if (invoke) {
        // Send to / Open with: the user's own pick is the consent, as with
        // the file picker (V-07/#65), then copy it next to the accounts.
        await invoke("allow_picked_path", { path: file }).catch(e => rustLog(`allow_picked_path: ${e}`));
        path = await resolveAttachmentPath(file, file.replace(/\\/g, "/").split("/").pop());
      }
      path = (await this._heicToPhoto(path, file)) || path; // a shared HEIC becomes a photo too
      if (!this._isCurrent(session)) return null;
      resolved.push(path);
    }
    let kind = shareStageKind(resolved);
    const onlyName = resolved.length === 1 ? String(resolved[0]).replace(/\\/g, "/").split("/").pop() : "";
    if (shareDropsLinkIcon(text, { name: onlyName })) { resolved = []; kind = "text"; }
    if (kind === "image" && !invoke) kind = "send";
    // #470: one big file (Open with, Send to) stages like a picked or
    // dropped one, so the route (Velta Dash or email, or too
    // big for both) shows before Send.
    if (kind === "send" && resolved.length === 1 && invoke && !this.chat?.isP2p) {
      const size = await invoke("xfer_file_size", { path: resolved[0] }).catch(() => null);
      if (!this._isCurrent(session)) return null;
      if (size != null && Number(size) > XFER_THRESHOLD) {
        const path = resolved[0];
        const name = String(path).replace(/\\/g, "/").split("/").pop() || "file";
        const viewtype = shareViewtype(name);
        if (viewtype === "video") this._setPendingMedia("video", fileUrl(path), path, name, { size: Number(size) });
        else this._setPendingMedia("file", new Blob([]), path, name, { size: Number(size), viewtype });
        kind = "staged";
      }
    }
    const input = document.getElementById("composer-input");
    if (kind !== "send") {
      if (kind === "staged") { /* staged above */ } else if (kind === "image") {
        const path = resolved[0];
        const exts = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif" };
        const bytes = await attachmentBytes(this.core, path);
        if (!this._isCurrent(session)) return null;
        const name = path.replace(/\\/g, "/").split("/").pop() || "image";
        const mime = exts[extOf(path)] || "image/png";
        const size = await shareImageSize(bytes, mime);
        if (!this._isCurrent(session)) return null;
        if (!(size && shareDropsLinkIcon(text, size))) {
          this._setPendingMedia("image", new Blob([bytes], { type: mime }), path, name);
        }
      } else if (kind === "video") {
        const path = resolved[0];
        this._setPendingMedia("video", fileUrl(path), path, path.replace(/\\/g, "/").split("/").pop() || "video");
      }
      if (text) {
        input.value = input.value.trim() ? `${input.value}\n${text}` : text;
        sizeComposer(input);
        this._scheduleLinkPreview();
      }
      input.focus();
      return "staged";
    }
    const sendFile = async (path, caption) => {
      const name = String(path).replace(/\\/g, "/").split("/").pop() || "file";
      // >6 MB to a 1:1 contact that announced the transfer (core patch #31)
      // goes device-to-device over iroh (#470) when the setting is on; the transport mails the file itself if the offer
      // fails, so a true return here always means delivered.
      if (!caption) {
        ensureXfer(this);
        // Plaintext size without reading a 100 MB file into memory.
        const size = invoke ? Number(await invoke("xfer_file_size", { path }).catch(() => 0)) : 0;
        if (!this._isCurrent(session)) return false;
        const sent = await xferMaybeSend({
          chatId: session.chatId, path, name, size,
          oneToOne: this.chat?.chatType === "Single", contactId: this.chat?.contactId ?? null,
        });
        if (sent.failed) throw new Error(sent.error);
        if (sent.fellBack) toast(t("Velta Dash didn't work, so the file went by email"), 5000);
        if (sent.handled) {
          if (!this._isCurrent(session)) return false;
          if (sent.msg) this.appendOutgoing(sent.msg);
          return true;
        }
      }
      const msg = await this._sendArchivedAware(session.chatId, { text: caption, viewtype: shareViewtype(name), file: path, filename: name });
      if (!this._isCurrent(session)) return false;
      this.appendOutgoing(msg);
      return true;
    };
    if (resolved.length === 1) {
      if (!await sendFile(resolved[0], text)) return null;
    } else {
      if (text) {
        const msg = await this._sendArchivedAware(session.chatId, { text });
        if (!this._isCurrent(session)) return null;
        this.appendOutgoing(msg);
      }
      for (const path of resolved) if (!await sendFile(path, "")) return null;
    }
    this.onChatsChanged();
    return "sent";
  }

  // ponytail: desktop and PWA buffer the file in the page (read_media_bytes
  // stops at 128MB). Android copies the file to the save-dialog location.
  // Stream on desktop if that cap bites.
  async _saveAttachment(msgId) {
    const session = this._session;
    if (!this._isCurrent(session)) return;
    let msg = this.msgIndex.get(msgId)?.msg;
    if (!msg) return;
    try {
      if (msg.downloadState && msg.downloadState !== "Done") {
        if (msg.downloadState === "InProgress") { toast(t("Still downloading…")); return; }
        await this.core.downloadFullMessage(msgId);
        if (!this._isCurrent(session)) return;
        const fresh = await this.core.getMessage(msgId);
        if (!this._isCurrent(session)) return;
        if (fresh) {
          msg = fresh;
          this.onMsgUpdated(session.chatId, fresh);
        }
      }
      const saved = await saveAttachmentFile(this.core, msg);
      if (saved && this._isCurrent(session)) toast(t("Saved"));
    } catch (err) {
      if (!this._isCurrent(session)) return;
      const text = String(err?.message || err || "");
      if (/cancel/i.test(text)) return;
      errToast(t("Couldn't save: ") + text);
    }
  }

  // #470: core keeps a big email in "InProgress" until its full copy
  // arrives — forever when the sender's relay refused it (too big), so the
  // card used to say "Downloading…" endlessly. After a minute say what is
  // happening instead.
  _inProgressLabel(m) {
    const since = inProgressSince(this.core?.accountId, m.id);
    if (Date.now() - since > EMAIL_STALL_MS) return t("Not arrived yet: it may be too large for email");
    this._stallTimers ??= new Map();
    if (!this._stallTimers.has(m.id)) {
      const session = this._session;
      this._stallTimers.set(m.id, setTimeout(async () => {
        this._stallTimers.delete(m.id);
        if (!this._isCurrent(session)) return;
        const fresh = await this.core.getMessage(m.id).catch(() => null);
        if (fresh && this._isCurrent(session)) this.onMsgUpdated(session.chatId, fresh);
      }, EMAIL_STALL_MS - (Date.now() - since) + 500));
    }
    return t("Downloading…");
  }

  async _downloadMedia(msgId) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    // Loop ids are numeric view ids (1e9+). Core has never seen them and
    // answers "Message Msg#… does not exist". The file is already on disk
    // once the transfer's message event set the path; until then there is
    // nothing to fetch from a relay.
    if (this.chat.isP2p) {
      const m = this.msgIndex.get(msgId)?.msg;
      if (m?.filePath) { this._openFile(m.filePath, m.fileName); return; }
      errToast(t("The file is not on this device yet"));
      return;
    }
    try {
      await this.core.downloadFullMessage(msgId);
      if (!this._isCurrent(session)) return;
      const msg = await this.core.getMessage(msgId);
      if (!this._isCurrent(session)) return;
      this.onMsgUpdated(session.chatId, msg);
    } catch (err) {
      if (!this._isCurrent(session)) return;
      errToast(t("Download failed: ") + (err.message || err), 4000);
      console.error(err);
    }
  }

  _openFile(path, name = null) {
    const session = this._session;
    if (!this._isCurrent(session) || !path) return;
    openAttachmentFile(path, name, {
      core: this.core,
      openHtml: (p, n) => this._openHtmlIsolated(p, n),
      onError: (text) => { if (this._isCurrent(session)) errToast(text); },
    });
  }

  // Isolated viewer for HTML file attachments: same overlay pattern as the
  // webxdc overlay; sandbox without allow-same-origin keeps the document in
  // an opaque origin (scripts run, but can touch nothing of ours).
  _openHtmlIsolated(path, name = null) {
    return this._openHtmlOverlay(name || t("HTML preview"), { url: fileUrl(path) });
  }

  // Shared overlay: content comes from a fetched url (attachments) or a raw
  // html string ("Show Full Message…"). One overlay at a time; Android BACK
  // pops the pushed history entry and tears it down (same pattern as
  // openChat/closeChat in app.js).
  _openHtmlOverlay(titleText, { url = null, html = null } = {}) {
    document.getElementById("html-view-overlay")?.remove();
    const wrap = document.createElement("div");
    wrap.id = "html-view-overlay";
    const bar = document.createElement("div");
    bar.className = "html-view-bar";
    const title = document.createElement("span");
    title.textContent = titleText;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.innerHTML = CLOSE_SVG; // bold house icon — unicode ✕ renders hairline
    closeBtn.setAttribute("aria-label", t("Close"));
    closeBtn.title = t("Close");
    closeBtn.addEventListener("click", () => closeViewer());
    bar.append(title, closeBtn);
    const frame = document.createElement("iframe");
    frame.className = "html-view-frame";
    frame.setAttribute("sandbox", "allow-scripts"); // no allow-same-origin
    // The iframe element's color-scheme only sets the canvas — the
    // document's own scrollbar follows ITS color-scheme, so inject it.
    // Same style block carries the font fallback: mail without its own
    // CSS otherwise renders in Times New Roman (the UA default serif).
    // font-family only — never touch layout/spacing, the mail's own CSS
    // (inline styles win over the injected sheet) must keep absolute rule.
    const injectTheme = html => prepareHtmlView(html, document.documentElement.dataset.theme !== "light");
    // Links inside the mail must leave, not navigate the sandboxed frame
    // (a plain click replaces the mail with the linked page INSIDE the
    // overlay; target=_blank is swallowed by the sandbox/wry). The frame
    // can't be touched from here (opaque origin), so the injected snippet
    // posts the URL back and the SAME routing as chat bubble links applies:
    // Android in-app browser chain, desktop system browser. The snippet's
    // exact bytes are hash-whitelisted in the CSP (script-src, all three
    // policy copies — see index.html / both tauri confs).
    const onFrameLink = (e) => {
      // V-06/#64: only THIS viewer's frame may hand us links. Without the
      // e.source check any window (webxdc app, in-app-browser iframe) could
      // post a forged veltaHtmlLink and ride the open chain.
      if (e.source !== frame.contentWindow) return;
      const href = e.data?.veltaHtmlLink;
      if (typeof href !== "string" || !/^https?:/i.test(href)) return;
      openHttp(href);
    };
    const closeViewer = () => {
      window.removeEventListener("message", onFrameLink);
      if (history.state?.velta === "html-view") history.back();
      else wrap.remove();
    };
    // Reopening replaces the stale entry instead of stacking a second one.
    if (history.state?.velta !== "html-view") history.pushState({ velta: "html-view" }, "");
    window.addEventListener("popstate", () => {
      window.removeEventListener("message", onFrameLink);
      wrap.remove();
    }, { once: true });
    window.addEventListener("message", onFrameLink);
    if (html != null) {
      frame.srcdoc = injectTheme(html);
    } else {
      // Always fetch -> srcdoc: the document gets the viewer policy and
      // never navigates the frame to a URL. A failed fetch shows a notice.
      fetch(url).then(r => (r.ok ? r.text() : Promise.reject(r.status)))
        .then(text => { frame.srcdoc = injectTheme(text); })
        .catch(() => {
          frame.srcdoc = injectTheme(`<p>${escapeHtml(t("Couldn't open this file."))}</p>`);
        });
    }
    wrap.append(bar, frame);
    document.body.appendChild(wrap);
  }

  /* ================= scrolling ================= */

  _bindScroll() {
    this.scrollEl.addEventListener("scroll", () => {
      if (!this._isCurrent() || !this.chat) return;
      // No paging while open/jump positioning settles: a prepend under the
      // pin (e.g. the scrollTop 0 close() leaves behind) made the landing
      // non-deterministic (issue #18). The settle's end pages instead.
      if (this.scrollEl.scrollTop < 220 && !this._settling) this._loadOlder();
      // Remembered position gate: only a genuine user scroll (input within
      // the last 1.5 s, which covers touch momentum) moves off the bottom —
      // programmatic settles and seeks never fabricate an anchor.
      // One layout read per scroll event (#682): _nearBottom() forces style
      // + layout, and nothing between the two checks mutates the scroller.
      const nearBottom = this._nearBottom();
      if (!this._settling) {
        if (nearBottom) this._userAway = false;
        else if (Date.now() - this._userScrollAt < 1500) this._userAway = true;
      }
      if (nearBottom) {
        if (this.hasNewer) this._loadNewer();
        else this._hideGoDown();
      } else if (this.goDownBtn.hidden) {
        this._renderGoDown(true); // away from the bottom — offer the way back
      }
      this._scheduleSeenCheck();
    }, { passive: true });
    // User scroll input for the remembered-position gate: wheel/touch over
    // the message list (bubbles from the rows), keys and scrollbar drags on
    // the scroller (pointerdown on the scroller itself, not a row tap).
    const userInput = (e) => {
      if (e.type === "pointerdown" && e.target !== this.scrollEl) return;
      this._userScrollAt = Date.now();
    };
    for (const type of ["wheel", "touchstart", "touchmove"]) this.listEl.addEventListener(type, userInput, { passive: true });
    for (const type of ["keydown", "pointerdown"]) this.scrollEl.addEventListener(type, userInput, { passive: true });
    // Go-down = catch up: jump to the newest message and mark the whole chat
    // read (a manual read marker stays where it is).
    this.goDownBtn.addEventListener("click", async () => {
      const session = this._session;
      if (!this._isCurrent(session) || !this.chat) return;
      this._hideGoDown();
      for (const it of this.items) if (it.type === "msg") it.msg.unread = false;
      this._unreadIds.clear();
      this._seenPending = [];
      await this.core.markRead(session.chatId);
      if (!this._isCurrent(session)) return;
      this._jumpToLatest();
    });
    // Messages that arrived while the app was hidden become seen only once
    // the user is back and can actually see them.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this._scheduleSeenCheck();
    });
    // Resize covers interface-scale (CSS zoom) changes: the virtual scroller
    // then re-measures and shifts its paddings for a few frames — re-pin to
    // the latest message if we were at the bottom.
    window.addEventListener("resize", () => {
      if (this._isCurrent() && this.chat && this._nearBottom()) this._scrollBottomSettling();
    });
  }

  // Swipe left on the history (#35) follows the finger with the whole chat
  // column, then leaves for the chat list. The list sits under .main and
  // is visibility:hidden while a chat is open, so .swipe-back shows it
  // for the drag. Reply-right on a bubble sets _replySwipe first and wins.
  _bindHistorySwipe() {
    const scroller = this.scrollEl;
    if (!scroller) return;
    let g = null;
    const mainOf = () => document.getElementById("main");
    const appOf = () => document.querySelector(".app");
    this._cancelHistorySwipe = () => {
      if (g) g.settled = true;
      if (this._historyDrag) this._historyDrag.settled = true;
      g = null;
      this._historyDrag = null;
      // A column already at -100% must not snap to 0 in the same turn
      // .chat-open is removed: the stylesheet's .22s slide would carry it
      // across the list. Park it on the closed side and drop the inline
      // override after that frame.
      const main = mainOf();
      const at = main?.style.transform || "";
      const park = at === "translateX(-100%)" || at === "translateX(100%)";
      if (main) {
        main.style.transition = "none";
        main.style.transform = park ? "translateX(100%)" : "";
      }
      appOf()?.classList.remove("swipe-back");
      this._backSwipe = false;
      if (!main) return;
      if (park) {
        requestAnimationFrame(() => {
          main.style.transform = "";
          requestAnimationFrame(() => { main.style.transition = ""; });
        });
      } else {
        main.style.transition = "";
      }
    };
    scroller.addEventListener("touchstart", e => {
      if (!this._mobileGestures() || this._textSelect || this._replySwipe || e.touches.length !== 1) return;
      if (gestureSkipTarget(e.target)) return;
      const t = e.touches[0];
        g = { x: t.clientX, y: t.clientY, dx: 0, on: false, settled: false, haptic: false };
    }, { passive: true });
    scroller.addEventListener("touchmove", e => {
      if (!g || g.settled || this._replySwipe || e.touches.length !== 1) {
        if (g?.on) this._cancelHistorySwipe();
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      const main = mainOf();
      if (!main) return;
      if (!g.on) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) { g = null; return; }
        if (dx > -12 || Math.abs(dx) < Math.abs(dy)) return;
        g.on = true;
        this._backSwipe = true;
        this._historyDrag = g;
        main.style.transition = "none";
        appOf()?.classList.add("swipe-back");
      }
      const width = main.clientWidth || main.getBoundingClientRect?.().width || 320;
      g.dx = Math.min(0, Math.max(dx, -width));
      main.style.transform = `translateX(${g.dx}px)`;
      // Tick once when the drag crosses the back-commit threshold; re-armed
      // if the finger retreats.
      if (g.dx <= -Math.min(72, width * 0.28)) {
        if (!g.haptic) { g.haptic = true; hapticTick(); }
      } else {
        g.haptic = false;
      }
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    const end = (commit) => {
      const drag = g;
      g = null;
      this._backSwipe = false;
      if (drag?.on) { this._swipedAt = Date.now(); noteGestureSwipe(); }
      if (!drag?.on || drag.settled) return;
      const main = mainOf();
      if (!main) return;
      const width = main.clientWidth || main.getBoundingClientRect?.().width || 320;
      const go = commit && drag.dx <= -Math.min(72, width * 0.28);
      main.style.transition = "transform .18s ease-out";
      main.style.transform = go ? "translateX(-100%)" : "";
      const finish = () => {
        if (drag.settled) return;
        drag.settled = true;
        if (this._historyDrag === drag) this._historyDrag = null;
        if (g?.on) return;
        const committed = go && (this._isCurrent() || this.externalSurface);
        if (committed) {
          // Match the closed stylesheet position before closeChat drops
          // .chat-open. close() keeps this park for one frame.
          main.style.transition = "none";
          main.style.transform = "translateX(100%)";
        } else {
          main.style.transition = "none";
          main.style.transform = "";
          main.style.transition = "";
        }
        appOf()?.classList.remove("swipe-back");
        // The back route runs the app's whole close path; if anything in it
        // throws (#86: a local chat's teardown did), the column must not stay
        // parked off-screen with .chat-open still on — that is a blank screen.
        let failed = false;
        if (committed) {
          try { this.onBack?.(); } catch (err) {
            failed = true;
            console.error("swipe-back: closing the chat failed", err);
          }
        }
        // onBack that leaves the chat open (the headless tests, or a failed
        // close) still has .chat-open, whose transform:none would be stuck
        // under the park.
        if (committed && (failed || this._isCurrent())) {
          main.style.transform = "";
          main.style.transition = "";
        }
      };
      main.addEventListener?.("transitionend", finish, { once: true });
      setTimeout(finish, 240);
    };
    scroller.addEventListener("touchend", () => end(true));
    scroller.addEventListener("touchcancel", () => end(false));
  }

  _nearBottom() {
    return this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight < 220;
  }

  _scrollBottom(instant = false) {
    this.scrollEl.scrollTo({ top: this.scrollEl.scrollHeight, behavior: instant ? "auto" : "smooth" });
    this._hideGoDown();
  }

  // After opening a chat the scroller keeps measuring rendered items and
  // adjusting its virtual paddings for several frames, each of which can
  // shift the content under a single "jump to bottom". Keep re-asserting the
  // bottom position until the layout stops moving (or the user scrolls away).
  _scrollBottomSettling() {
    this._hideGoDown();
    // The final re-assert is instant: a smooth scroll outlives _settling
    // and the scroller's own relayout could stop it mid-way (issue #18).
    this._settleScroll(() => this.scrollEl.scrollHeight, () => this._scrollBottom(true), { atBottom: true });
  }

  // Open at a message instead of the bottom: the unread line near the top
  // of the viewport, or the read marker's line at a third of its height
  // (a bit of the already-read text stays visible above it). Until the
  // virtual scroller mounts the row, aim at its estimated position.
  _scrollToMessageSettling(msgId, { marker = false } = {}) {
    const target = () => {
      const row = this.listEl.querySelector(`[data-msgid="${msgId}"]`);
      if (!row) {
        const idx = this.items.findIndex(it => it.msg?.id === msgId);
        if (idx < 0) return null;
        return Math.max(0, (idx / this.items.length) * this.scrollEl.scrollHeight - this.scrollEl.clientHeight / 2);
      }
      const el = row.querySelector(marker ? ".read-marker" : ".unread-sep") || row;
      const top = el.getBoundingClientRect().top - this.scrollEl.getBoundingClientRect().top + this.scrollEl.scrollTop;
      return Math.max(0, Math.round(top - (marker ? this.scrollEl.clientHeight / 3 : 8)));
    };
    this._settleScroll(target, () => { const top = target(); if (top != null) this.scrollEl.scrollTop = top; });
  }

  // Remembered position (issue #18): put the saved anchor row back at its
  // saved viewport offset. Relative correction from the row's live offset,
  // so it converges while the scroller still shifts its paddings.
  _restoreScrollSettling({ anchorId, dy }) {
    const target = () => {
      const row = this.listEl.querySelector(`[data-msgid="${anchorId}"]`);
      if (!row) {
        const idx = this.items.findIndex(it => it.msg?.id === anchorId);
        if (idx < 0) return null;
        return Math.max(0, Math.round((idx / this.items.length) * this.scrollEl.scrollHeight - dy));
      }
      const off = row.getBoundingClientRect().top - this.scrollEl.getBoundingClientRect().top;
      return Math.max(0, Math.round(this.scrollEl.scrollTop + (off - dy) / cssZoom()));
    };
    this._settleScroll(target, () => { const top = target(); if (top != null) this.scrollEl.scrollTop = top; });
    this._restoring = true; // cleared by the next settle (go-down, jumps)
  }

  // close(): remember where the user left a fully read chat they scrolled
  // up in; anything else forgets the chat's anchor. A restore that is still
  // settling keeps the saved anchor (the user never moved).
  _saveScrollAnchor(key) {
    if (!rememberScrollOn() || !this._tracked) { this._scrollAnchors.delete(key); return; }
    if (this._settling && this._restoring) return;
    const fullyRead = !this._unreadIds.size && !this._newWhileAway && (!this.hasNewer || !this._openedWithUnread);
    const anchor = this._userAway && fullyRead && !this._nearBottom() ? this._topVisibleAnchor() : null;
    if (anchor) this._scrollAnchors.set(key, anchor);
    else this._scrollAnchors.delete(key);
  }

  // Topmost message row still visible under the viewport top, with its
  // offset from that top (≤ 0 when partly scrolled out), in rect px.
  _topVisibleAnchor() {
    const view = this.scrollEl.getBoundingClientRect();
    if (!view.height) return null;
    for (const row of this.listEl.children) {
      const id = row.dataset?.msgid;
      if (!id) continue;
      const r = row.getBoundingClientRect();
      if (!r.height || r.bottom <= view.top + 1) continue;
      return r.top < view.bottom ? { anchorId: Number(id), dy: Math.round(r.top - view.top) } : null;
    }
    return null;
  }

  // After opening a chat the scroller keeps measuring rendered items and
  // adjusting its virtual paddings for several frames, each of which can
  // shift the content under a single jump. Keep re-asserting the target
  // position until the layout stops moving (or the user scrolls away).
  // Read tracking waits for the final position (_settling): rows that only
  // flash by while the layout settles are not seen.
  _settleScroll(computeTop, reassert, { atBottom = false } = {}) {
    this._stopSettling?.();
    this._restoring = false;
    const session = this._session;
    const token = this._settleToken = (this._settleToken || 0) + 1;
    this._settling = true;
    let lastTop = -1, stableFrames = 0, frames = 0, stopped = false, userScrolled = false;
    const onUserScroll = () => { userScrolled = true; stop(); };
    this.scrollEl.addEventListener("wheel", onUserScroll, { passive: true });
    this.scrollEl.addEventListener("touchstart", onUserScroll, { passive: true });
    const stop = () => {
      stopped = true;
      clearInterval(this._pinTimer);
      if (this._stopSettling === stop) this._stopSettling = null;
      // The virtual scroller re-lays out on its own ~100ms "scrolling stopped"
      // timer and shifts the paddings after we stop pinning — re-assert the
      // position once more after that settles (unless the user took over).
      setTimeout(() => {
        this.scrollEl.removeEventListener("wheel", onUserScroll);
        this.scrollEl.removeEventListener("touchstart", onUserScroll);
        // A newer settle (or another chat) owns the position now.
        if (token !== this._settleToken || !this._isCurrent(session) || !this.chat) return;
        if (!userScrolled) reassert();
        this._settling = false;
        if (this.scrollEl.scrollTop < 220) this._loadOlder(); // paging held off while settling
        if (this._nearBottom() && !this.hasNewer) this._hideGoDown();
        this._scheduleSeenCheck();
      }, userScrolled ? 0 : 450);
    };
    this._stopSettling = stop;
    const tick = () => {
      if (stopped || !this._isCurrent(session) || !this.chat) { stop(); return; }
      // A null target (row not rendered yet — the scroller renders
      // asynchronously) holds the position without counting stability.
      const top = computeTop();
      if (top != null) {
        this.scrollEl.scrollTop = top;
        if (atBottom) this._hideGoDown();
        const cur = this.scrollEl.scrollTop;
        if (cur === lastTop) stableFrames++; else { stableFrames = 0; lastTop = cur; }
      }
      frames++;
      if (stableFrames >= 4 || frames >= 90) { stop(); return; }
    };
    // Timer-driven, not rAF: rAF never fires in occluded/hidden windows
    // (headless checks, app starting in the background) — the pin must work
    // exactly then, because the scroller lays out asynchronously in all cases.
    this._pinTimer = setInterval(tick, 40);
    this._pinTimer?.unref?.();
  }

  _bumpGoDown(chatId, background = false) {
    if (background) return;
    this._newWhileAway++;
    this._renderGoDown(true);
  }

  // The go-down badge counts unread messages below the viewport: seeded
  // with the chat's unread count when it opens mid-history, bumped by
  // arrivals, drained as _checkSeen marks rows seen.
  _renderGoDown(show = !this.goDownBtn.hidden) {
    this.goDownBadge.textContent = this._newWhileAway > 999 ? "999+" : String(this._newWhileAway);
    this.goDownBadge.hidden = this._newWhileAway <= 0;
    this.goDownBtn.hidden = !show;
  }

  _hideGoDown() {
    this._newWhileAway = 0;
    this.goDownBadge.hidden = true;
    this.goDownBtn.hidden = true;
  }

  /* ================= read tracking ================= */

  // Messages count as seen only once they were on screen. Seen is a
  // watermark (like most messengers): the lowest row the user has seen
  // marks every loaded unread message up to it, so skimming past a burst
  // reads it while everything below the viewport stays unread — switching
  // chats mid-way keeps the rest of the badge.
  _scheduleSeenCheck() {
    if (this._seenFrame || !this._unreadIds.size) return;
    this._seenFrame = requestAnimationFrame(() => {
      this._seenFrame = 0;
      this._checkSeen();
    });
  }

  _checkSeen() {
    if (!this._isCurrent() || !this.chat || !this._tracked || this._settling || document.hidden) return;
    if (!this._unreadIds.size) return;
    const view = this.scrollEl.getBoundingClientRect();
    if (!view.height) return;
    // Bottom-up over the mounted rows: the first one that counts as seen
    // is the watermark (fully on screen, or a tall row that already fills
    // half the viewport).
    let lastSeen = null;
    const rows = this.listEl.children;
    for (let i = rows.length - 1; i >= 0; i--) {
      const id = rows[i].dataset?.msgid;
      if (!id) continue;
      const r = rows[i].getBoundingClientRect();
      if (!r.height || r.top >= view.bottom) continue;
      if (r.bottom <= view.top) break;
      if (r.bottom <= view.bottom + 2 || r.top <= view.top + view.height / 2) { lastSeen = Number(id); break; }
    }
    if (lastSeen == null) return;
    const upTo = this.items.indexOf(this.msgIndex.get(lastSeen));
    this._markSeenThrough(upTo);
  }

  _markSeenThrough(index) {
    const ids = [];
    for (let i = 0; i <= index && i < this.items.length; i++) {
      const m = this.items[i].msg;
      if (m?.unread) {
        m.unread = false;
        this._unreadIds.delete(m.id);
        ids.push(m.id);
      }
    }
    if (!ids.length) return;
    this._newWhileAway = Math.max(0, this._newWhileAway - ids.length);
    this._renderGoDown();
    this._seenPending.push(...ids);
    if (!this._seenTimer) this._seenTimer = setTimeout(() => this._flushSeen(), this.seenFlushMs);
  }

  _flushSeen() {
    clearTimeout(this._seenTimer);
    this._seenTimer = null;
    const ids = this._seenPending;
    this._seenPending = [];
    const session = this._session;
    if (!ids.length || !this._isCurrent(session)) return;
    this.core.markSeen(session.chatId, ids).catch?.(() => {});
  }

  _clearReadMarker() {
    const session = this._session;
    if (!this._isCurrent(session)) return;
    const prev = this.readMarkerId;
    clearReadMarker(session.accountId, session.chatId);
    this.readMarkerId = null;
    if (prev != null) this._refreshRowFlags(prev);
  }

  // Re-render one row after its in-row markers changed.
  _refreshRowFlags(msgId) {
    const item = this.msgIndex.get(msgId);
    if (!item) return;
    item.readMarker = msgId === this.readMarkerId;
    const row = this.listEl.querySelector(`[data-msgid="${msgId}"]`);
    if (!row) { this._rowCache.delete(item.key); return; }
    const fresh = this._buildItem(item);
    row.replaceWith(fresh);
    this._rowCache.set(item.key, fresh);
    this._rowSigCache.set(item.key, this._rowSignature(item.msg));
    this.vs?.onItemHeightDidChange?.(item);
  }

  // Page downwards through a window that stops short of the tail.
  async _loadNewer() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || this.loadingNewer || !this.hasNewer || !this.items.length) return;
    this.loadingNewer = true;
    const last = this._lastMsgItem();
    if (!last?.msg) { this.loadingNewer = false; this.hasNewer = false; return this._jumpToLatest(); }
    this._loadBar(true);
    try {
      const { messages, hasNewer = false } = await this.core.getMessages(session.chatId, { afterId: last.msg.id, limit: 40 });
      if (!this._isCurrent(session)) return;
      const newMsgs = messages.filter(m => !this.msgIndex.has(m.id));
      if (!newMsgs.length) {
        // The last loaded message vanished from the chat — resync from the tail.
        if (!hasNewer) { this.hasNewer = false; this._jumpToLatest(); }
        return;
      }
      this.hasNewer = !!hasNewer;
      this._insertItems(this._annotateMessages(newMsgs, last.dayKey));
      this._setVsItems();
    } catch (err) {
      if (this._isCurrent(session)) toast(t("Couldn't load newer messages: ") + (err.message || err));
    } finally {
      this._loadBar(false);
      if (this._isCurrent(session)) this.loadingNewer = false;
    }
  }

  // Scroll to the newest message; when the loaded window stops short of
  // it, replace the window with the tail page first.
  async _jumpToLatest() {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    if (!this.hasNewer) { this._scrollBottomSettling(); return; }
    this._loadBar(true);
    try {
      if (await this._reloadTail(session)) this._scrollBottomSettling();
    } catch (err) {
      if (this._isCurrent(session)) toast(t("Couldn't load the latest messages: ") + (err.message || err));
    } finally {
      this._loadBar(false);
    }
  }

  // Replace a window that stops short of the tail with the newest page.
  // Resolves false when the session went stale meanwhile.
  async _reloadTail(session) {
    const { messages, hasMore } = await this.core.getMessages(session.chatId, { limit: 40 });
    if (!this._isCurrent(session)) return false;
    this.hasMore = hasMore;
    this.hasNewer = false;
    this._stopSettling?.();
    this._leaveTextSelection();
    this.vs?.stop();
    this.vs = null;
    this.listEl.replaceChildren();
    this.listEl.style.paddingTop = "";
    this.listEl.style.paddingBottom = "";
    this._rebuildItems(messages);
    this._createScroller();
    return true;
  }

  // Saved-message copy → the message it was saved from (#19). Same chat
  // jumps in place. Another chat opens first; open() replaces the session,
  // so the epoch is what still proves this account.
  async _showOriginal(m) {
    const epoch = this._session?.accountEpoch;
    const id = Number(m.originalMsgId);
    if (!id) return;
    let orig = null;
    try { orig = await this.core.getMessage(id); } catch { orig = null; }
    if (this.core.accountEpoch !== epoch || !this._isCurrent()) return;
    if (!orig?.chatId) {
      toast(t("The original message is no longer available"));
      return;
    }
    if (Number(orig.chatId) === Number(this.chat?.id)) {
      this._jumpToMessage(orig.id);
      return;
    }
    await this.onOpenChat?.(orig.chatId);
    if (this.core.accountEpoch !== epoch) return;
    if (Number(this.chat?.id) !== Number(orig.chatId)) return;
    this._jumpToMessage(orig.id);
  }

  // #924: resolve a "#V<8hex>" mention in the current chat through core
  // (chat-scoped, works for history outside the loaded window), then jump.
  async _jumpToMessageRef(ref) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat) return;
    if (this.chat.isP2p || typeof this.core.findMessageByRef !== "function") {
      toast(t("Message not available on this device"));
      return;
    }
    let id = null;
    try {
      id = await this.core.findMessageByRef(session.chatId, ref);
    } catch {
      id = null;
    }
    if (!this._isCurrent(session)) return;
    if (!(Number(id) > 0)) {
      toast(t("Message not available on this device"));
      return;
    }
    return this._jumpToMessage(Number(id));
  }

  invalidateChatRefs() {
    this._chatRefResolver?.clear();
  }

  _chatRefs() {
    if (!this._chatRefResolver) {
      this._chatRefResolver = createChatRefResolver({
        findChatByRef: (ref) => typeof this.core.findChatByRef === "function" ? this.core.findChatByRef(ref) : null,
        findChatsByRefs: typeof this.core.findChatsByRefs === "function" ? (refs) => this.core.findChatsByRefs(refs) : undefined,
        getChat: (id) => typeof this.core.getChat === "function" ? this.core.getChat(id) : null,
        resolveAvatar: (u) => fileUrl(u),
        negativeMs: 300000,
        maxItems: 512,
      });
    }
    return this._chatRefResolver;
  }

  _hydrateChatRefChips(row) {
    const btns = [...(row.querySelectorAll?.("button[data-chat-ref]") || [])];
    if (!btns.length) return;
    const session = this._session;
    for (const btn of btns.slice(0, 24)) {
      const ref = normalizeChatRef(btn.dataset.chatRef);
      if (!ref) continue;
      this._chatRefs().lookup(ref).then((meta) => {
        if (!this._isCurrent(session)) return;
        applyChatRefChip(btn, chatRefChipModel(meta, ref, t));
      }).catch(() => {});
    }
  }

  _chatRefMenu(btn, x, y) {
    const ref = normalizeChatRef(btn.dataset.chatRef);
    if (!ref) return;
    const token = chatRefChipModel(null, ref, t).token;
    const session = this._session;
    this._chatRefs().lookup(ref).then((meta) => {
      if (!this._isCurrent(session)) return;
      const rect = btn.getBoundingClientRect?.() || { left: 0, top: 0, bottom: 0, width: 0 };
      const px = x || rect.left + (rect.width || 0) / 2;
      const py = y || rect.bottom || rect.top || 0;
      const items = [];
      if (meta?.chatId > 0) {
        items.push({
          label: "Open group", menuId: "chat-ref-open", icon: ICON.chevronRight,
          onClick: () => {
            if (!this._isCurrent(session) || Number(this.chat?.id) === Number(meta.chatId)) return;
            this.onOpenChat?.(Number(meta.chatId));
          },
        });
      }
      items.push({
        label: "Copy", menuId: "chat-ref-copy", icon: ICO.copy,
        onClick: () => {
          if (!navigator.clipboard?.writeText) { errToast(t("Couldn't copy")); return; }
          navigator.clipboard.writeText(token).then(() => toast(t("Copied"))).catch(() => errToast(t("Couldn't copy")));
        },
      });
      showContextMenu(items, px, py, { anchorEl: btn, area: "below-end" });
    }).catch(() => {});
  }

  // #1161: "#C<8hex>" group mentions resolve across this account's groups
  // (any group the user is a member of, not just the current chat).
  async _jumpToChatRef(ref) {
    const session = this._session;
    if (!this._isCurrent(session)) return;
    if (typeof this.core.findChatByRef !== "function") {
      toast(t("Group not available on this device"));
      return;
    }
    let chatId = null;
    try {
      chatId = await this.core.findChatByRef(ref);
    } catch {
      chatId = null;
    }
    if (!this._isCurrent(session)) return;
    if (!(Number(chatId) > 0)) {
      toast(t("Group not available on this device"));
      return;
    }
    if (Number(this.chat?.id) === Number(chatId)) return;
    await this.onOpenChat?.(Number(chatId));
  }

  // #924: copy "#V<8hex>" for this message, computed by core from its
  // RFC 5322 Message-ID so every member's device produces the same token.
  async _copyMessageMention(m) {
    const session = this._session;
    let token = "";
    try {
      token = messageRefToken(await this.core.getMessageRef(m.id));
    } catch {
      token = "";
    }
    if (!this._isCurrent(session)) return;
    if (!token) {
      errToast(t("Couldn't copy"));
      return;
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(token);
      toast(t("Copied"));
    } catch {
      errToast(t("Couldn't copy"));
    }
  }

  _jumpToMessage(msgId) {
    const row = this.listEl.querySelector(`[data-msgid="${msgId}"]`);
    if (row) {
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      this._flashRow(row);
      return;
    }
    // Not in the rendered window (search hits, quote jumps, pinned bar):
    // fetch older pages until the message is part of the loaded items, then
    // seek to it. The virtual scroller can't scroll to history that isn't
    // loaded, so fetching IS the jump. The promise is returned so tests
    // (and anyone else) can await completion.
    return this._jumpFetchAndScroll(msgId);
  }

  async _jumpFetchAndScroll(msgId) {
    const session = this._session;
    if (!this._isCurrent(session) || !this.chat || this._jumpInFlight) return;
    this._jumpInFlight = true;
    this._loadBar(true);
    try {
      // A quote whose parent never arrived is JustText, and the chip's id
      // is 0. Paging for that id walks history that cannot contain the row,
      // and the scroller seeks into empty space. A real id has to be in
      // this chat before any page is fetched.
      if (!(msgId > 0)) {
        if (this._isCurrent(session)) toast(t("Message is no longer in this chat's history"));
        return;
      }
      let target = null;
      try {
        target = await this.core.getMessage(msgId);
      } catch (err) {
        if (!/does not exist/i.test(String(err?.message || err))) throw err;
      }
      if (!this._isCurrent(session)) return;
      if (!target || String(target.chatId) !== String(session.chatId)) {
        if (this._isCurrent(session)) toast(t("Message is no longer in this chat's history"));
        return;
      }
      // A window opened mid-history (read tracking) may end above the
      // target: restart from the tail, then walk older pages as usual.
      if (this.hasNewer && !this._hasItem(msgId) && !await this._reloadTail(session)) return;
      for (let page = 0; page < this.jumpMaxPages && !this._hasItem(msgId); page++) {
        if (!this.hasMore) {
          if (this._isCurrent(session)) toast(t("Message is no longer in this chat's history"));
          return;
        }
        const pageAt = performance.now();
        const { messages, hasMore } = await this.core.getMessages(session.chatId, { beforeId: this._oldestListedMsgId(), limit: 40 });
        this.noteOpenStat("jump", performance.now() - pageAt);
        if (!this._isCurrent(session)) return;
        this.hasMore = hasMore;
        if (!messages.length) break;
        // A page that adds nothing cannot bring the target closer, and the
        // same one would come back from _loadOlder() on every scroll.
        if (!this._prependHistory(messages)) { this.hasMore = false; break; }
      }
      if (!this._hasItem(msgId)) {
        if (this._isCurrent(session)) toast(t("Message is higher up in history — scroll up to load it"));
        return;
      }
      await this._scrollToItemSeek(msgId, session);
    } catch (err) {
      if (this._isCurrent(session)) errToast(t("Couldn't load history: ") + (err?.message || err));
    } finally {
      this._jumpInFlight = false;
      if (this._isCurrent(session)) this._loadBar(false);
    }
  }

  _hasItem(msgId) {
    return this.items.some(i => i.type === "msg" && i.msg.id === msgId);
  }

  // Bring an item that exists in `this.items` but has no mounted DOM row into
  // view: the scroller only renders rows around the current scroll offset, so
  // seek by index distance × average measured row height, re-measuring each
  // pass — the mounted window moves toward the target geometrically. Zoom
  // (CSS zoom on <html>) scales getBoundingClientRect but not scrollTop, so
  // distances are divided out (same coordinate split as the vendor patch).
  async _scrollToItemSeek(msgId, session) {
    const zoom = () => {
      const z = parseFloat(getComputedStyle(document.documentElement).zoom);
      return z > 0 ? z : 1;
    };
    for (let attempt = 0; attempt < this.jumpSeekAttempts; attempt++) {
      if (!this._isCurrent(session)) return;
      const row = this.listEl.querySelector(`[data-msgid="${msgId}"]`);
      if (row) {
        row.scrollIntoView({ block: "center" });
        this._flashRow(row);
        return;
      }
      const mounted = [...this.listEl.querySelectorAll("[data-msgid]")];
      const targetIdx = this.items.findIndex(it => it.type === "msg" && it.msg.id === msgId);
      if (targetIdx === -1) return;
      let delta = -this.scrollEl.clientHeight * 2;
      if (mounted.length) {
        const firstId = Number(mounted[0].dataset.msgid);
        const firstIdx = this.items.findIndex(it => it.type === "msg" && it.msg.id === firstId);
        if (firstIdx !== -1 && mounted.length >= 2) {
          const rectTop = mounted[0].getBoundingClientRect().top;
          const rectBottom = mounted[mounted.length - 1].getBoundingClientRect().top;
          const avg = Math.max(24, (rectBottom - rectTop) / (mounted.length - 1)) / zoom();
          delta = Math.round((targetIdx - firstIdx) * avg);
        }
      }
      this.scrollEl.scrollTop += delta;
      await new Promise(r => setTimeout(r, this.jumpSeekDelayMs));
    }
  }

  _flashRow(row) {
    if (!row) return;
    row.style.transition = "background .3s";
    row.style.background = "rgba(90,162,230,.25)";
    setTimeout(() => row.style.background = "", 900);
  }

  _bindCoreEvents() {
    this.core.addEventListener("msg-state", e => this.onMsgState(e.detail.chatId, e.detail.msgId, e.detail.state));
    this.core.addEventListener("msg-updated", e => this.onMsgUpdated(e.detail.chatId, e.detail.msg));
    this.core.addEventListener("msgs-deleted", e => this.onMsgsDeleted(e.detail.chatId, e.detail.ids));
    this.core.addEventListener("incoming-msg", e => this.onIncoming(e.detail.chatId, e.detail.msg));
    // fresh only for an unknown scope (chatId 0): a known chat's event hits
    // an id cache the core layer already invalidated, so forcing fresh would
    // just re-download every id of the chat (#43).
    this.core.addEventListener("msgs-changed", e => this.onMsgsChanged(e.detail.chatId, { fresh: !e.detail.chatId }));
    this.core.addEventListener("msg-sent", e => { /* handled via sendMessage return */ });
    this.core.addEventListener("pinned-changed", e => {
      if (e.detail.chatId === this._session?.chatId) this._refreshPinnedBar();
    });
    // #69 backstop: the core's PinnedMessagesChanged event (now wired in
    // rpc-core, and it fires for pin, unpin AND pin deletion) keeps the
    // tray fresh; these debounced re-checks on any change to the open chat
    // (msgs-changed), a deletion (msgs-deleted) or a global sweep stay as
    // defense in depth against a dropped event. One refresh per 400 ms burst.
    this._pinRefreshTimer = null;
    const queuePinRefresh = () => {
      clearTimeout(this._pinRefreshTimer);
      this._pinRefreshTimer = setTimeout(() => this._refreshPinnedBar(), 400);
    };
    this.core.addEventListener("msgs-changed", e => {
      if (e.detail.chatId && e.detail.chatId !== this._session?.chatId) return;
      queuePinRefresh();
    });
    this.core.addEventListener("msgs-deleted", e => {
      if (e.detail.chatId === this._session?.chatId) queuePinRefresh();
    });
  }
}

// Inline text rendering (URLs, invite cards, markdown) lives in markdown.js.

// Menu for a deleted (undo-held) message: Select, Info, Delete only.
export function deletedMessageActions({ onSelect, onInfo, onDelete }) {
  return [
    { label: "Select", pair: "meta", icon: ICO.select, onClick: onSelect },
    { label: "Info", pair: "meta", icon: ICO.info, onClick: onInfo },
    { label: "Delete", icon: ICO.trash, danger: true, onClick: onDelete },
  ];
}

// Download card under a message that carries a Cryptex link. The expiry is
// read from the message's own "Available until …" line. Outside the Tauri
// shell (PWA) the server refuses the app origin (CORS), so only the web
// link (the page fills the password from #) remains.
export function cryptexCardHtml(text, { canFetch = true } = {}) {
  const link = parseCryptexLink(text);
  if (!link) return "";
  const until = /Available until ([^\n·]+)/.exec(String(text || ""))?.[1]?.trim() || "";
  const host = (() => { try { return new URL(link.server).host; } catch { return link.server; } })();
  return `<div class="ivc cryptex-card">
    <div class="ivc-head">${ICO.download || ""}<span class="ivc-title">${escapeHtml(t("Large file"))}</span></div>
    <ul class="ivc-meta"><li>${escapeHtml(host)} · Cryptex</li>${until ? `<li>${escapeHtml(t("Available until {date}", { date: until }))}</li>` : ""}</ul>
    ${canFetch ? `<div class="ivc-acts"><button type="button" class="ivc-btn ivc-primary" data-cryptex-dl>${ICO.download || ""}<span>${escapeHtml(t("Download"))}</span></button></div>` : ""}
  </div>`;
}
