// markdown.js — simple, escape-first markdown for message text:
//   **bold**   __underline__   *italic* / _italic_
//   [label](https://…) links, bare URLs, scheme-less addresses like
//   t.me/x/1 or example.com (bare-links.js, #85) — and invite cards via
//   invites.js
//   #hashtags (hashtags.js, #134) → <button class="hashtag" data-hashtag>,
//   scanned only in text outside links, so URL #fragments are never tags
//   `code` spans (#156) → click-to-copy <button class="msg-code">
//   "- item" / "* item" bullets and "1." / "1)" numbered lists
// All text is HTML-escaped before any tag is produced; only http(s) URLs
// become links, so message content can never inject markup. There is no code
// block syntax, so nothing is excluded from linking on that account.
import { escapeHtml, escapeAttr } from "./components.js";
import { findBareLinks, trimLinkEnd } from "./bare-links.js";
import { findHashtags } from "./hashtags.js";
import { findMentions } from "./mentions.js";
import { findMessageRefs } from "./msg-refs.js";
import { findChatRefs } from "./chat-refs.js";
import { parseInviteLink, inviteCardHtml, isShortInviteLink, shortInviteCardHtml } from "./invites.js";
import { inviteLinkChipHtml } from "./invite-cards.js";
import { xferCardHtml } from "./iroh-xfer-ui.js";
import { t } from "./i18n.js";
import { svg, P } from "./icons.js";

const MSG_REF_ICO = svg(P.gotoMessage, "msg-ref-ico");

const PLACEHOLDER_RE = /\x00(\d+)\x00/g;
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

// opts.mentions: chat members [{ id, name, code }] → @mention chips
// (mentions.js; SELF id 1 gets the filled "mention-me" chip style).
export function renderMarkdown(rawText, opts = {}) {
  // VXFER1 file cards (#470) render as their own bubble content, before any
  // markdown pass — the ticket line must never show as raw text.
  const xfer = xferCardHtml(rawText);
  if (xfer) return xfer;
  const members = opts?.mentions || null;
  const inline = raw => inlineWith(raw, members);
  const text = String(rawText ?? "");
  if (!text) return "";
  // Block pass: consecutive "- "/"* "/"1." lines become lists; everything
  // else stays a pre-wrapped paragraph (the newline joining keeps msg-text's
  // white-space: pre-wrap line breaks).
  const blocks = [];
  let list = null; // { type: "ul" | "ol", items: string[], start: number }
  let quote = null; // inner lines of a "> " blockquote group
  const flushQuote = () => {
    if (!quote) return;
    // Blank "> " lines at either edge only stretch the quote bar.
    while (quote.length && !quote[0].trim()) quote.shift();
    while (quote.length && !quote.at(-1).trim()) quote.pop();
    if (quote.length) blocks.push("<blockquote>" + quote.map(inline).join("\n") + "</blockquote>");
    quote = null;
  };
  const flushList = () => {
    if (!list) return;
    const start = list.type === "ol" && list.start > 1 ? ` start="${list.start}"` : "";
    blocks.push(`<${list.type}${start}>` + list.items.map(i => `<li>${i}</li>`).join("") + `</${list.type}>`);
    list = null;
  };
  for (const line of text.split("\n")) {
    const quoted = /^>{1,3} ?(.*)$/.exec(line);
    if (quoted) {
      // Email/DC-style quote block — how fragment quotes travel as plain text.
      flushList();
      if (!quote) quote = [];
      quote.push(quoted[1]);
      continue;
    }
    flushQuote();
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    const numbered = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    if (bullet) {
      if (list?.type !== "ul") { flushList(); list = { type: "ul", items: [], start: 0 }; }
      list.items.push(inline(bullet[1]));
    } else if (numbered) {
      if (list?.type !== "ol") { flushList(); list = { type: "ol", items: [], start: +numbered[1] }; }
      list.items.push(inline(numbered[2]));
    } else {
      flushList();
      blocks.push(inline(line));
    }
  }
  flushList();
  flushQuote();
  // pre-wrap renders a "\n" text node as a forced break even next to block
  // elements, where it doubles into an empty line (block break + text break).
  // Newlines belong only between two text blocks; <ul>/<ol>/<blockquote>
  // provide their own line breaks on both sides.
  // Fragment quotes use native quotedText; legacy "> quote\n\nreply" bodies
  // (older clients, Send later) still get one blank separator line dropped so
  // it does not survive as a pre-wrap "\n" right after </blockquote>.
  for (let i = blocks.length - 1; i > 0; i--) {
    if (blocks[i] === "" && /^<blockquote/.test(blocks[i - 1])) blocks.splice(i, 1);
  }
  let out = "";
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (i && !/^<(ul|ol|blockquote)/.test(b) && !/^<(ul|ol|blockquote)/.test(blocks[i - 1])) out += "\n";
    out += b;
  }
  return out;
}

// Inline pass on one line/block, single combined scan: [label](url) links are
// matched before bare URLs (so the URL inside ](…) isn't grabbed as a bare
// link), bare URLs become anchors or invite cards. Matches are replaced by
// opaque placeholders BEFORE escaping/emphasis, so hrefs can't be mangled by
// the emphasis rules and emphasis can't leak into attributes. The text between
// those matches is then scanned for scheme-less addresses (#85, bare-links.js),
// which are turned into the very same https anchors / invite cards.
function inlineWith(raw, members) {
  raw = raw.replace(/\x00/g, ""); // NUL delimits placeholders below
  // velta://ws and velta://proxy invites (invite-cards.js) are matched too:
  // a valid one becomes a token-free chip (the card below the text carries
  // the actions), a malformed one stays plain text.
  const re = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]*)\)|\bhttps?:\/\/[^\s<]+|\bvelta:\/\/(?:ws|proxy)\b[^\s<]*/gi;
  const anchors = [];
  const hold = token => { anchors.push(token); return `\x00${anchors.length - 1}\x00`; };
  // #156: `code` spans are extracted FIRST so their content is opaque to the
  // link scan below (and to emphasis/hashtags/mentions — CommonMark semantics).
  raw = raw.replace(/`([^`\n]+)`/g, (_, txt) => hold(
    `<button type="button" class="msg-code" data-copy-code title="${escapeHtml(t("Click to copy"))}">${escapeHtml(txt)}</button>`));
  const linkToken = (url, label) => {
    const chip = inviteLinkChipHtml(url);
    if (chip) return chip;
    if (/^velta:/i.test(url)) return escapeHtml(label);
    const invite = parseInviteLink(url);
    return invite ? inviteCardHtml(invite)
      : isShortInviteLink(url) ? shortInviteCardHtml(url)
      : `<a href="${escapeAttr(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
  };
  // Plain text between explicit links: pick out scheme-less addresses.
  // Hashtags (#134) only in what's left after links, so "a.com/#x" and
  // "https://x/#y" fragments are never tags. A native <button> is keyboard
  // focusable and Enter/Space-activatable; the tag is [\p{L}\p{N}_] only but
  // is escaped anyway.
  // E-mail addresses stay plain text but get a no-hyphenation span: a
  // hyphen the engine inserts at a line end would be copied with the
  // address (msg-text uses hyphens: auto).
  const emails = seg => {
    let out = "";
    let at = 0;
    for (const m of seg.matchAll(EMAIL_RE)) {
      out += mentionsOf(seg.slice(at, m.index)) + hold(`<span class="msg-nohyph">${escapeHtml(m[0])}</span>`);
      at = m.index + m[0].length;
    }
    return out + mentionsOf(seg.slice(at));
  };
  // @mentions (mentions.js) in text outside links and e-mail addresses.
  const mentionsOf = seg => {
    if (!members?.length) return hashtagsOf(seg);
    let out = "";
    let at = 0;
    for (const x of findMentions(seg, members)) {
      const name = x.member.name.trim();
      const code = x.code || x.member.code || "";
      const full = code ? `${name} (${code})` : name;
      out += hashtagsOf(seg.slice(at, x.start)) + hold(
        `<span class="mention${x.me ? " mention-me" : ""}" title="${escapeAttr(full + (x.me ? " — you" : ""))}">` +
        `@${escapeHtml(name)}` +
        // The parens are visually hidden: screen readers and copy/paste get
        // "@Name (C0FE)", the bubble shows a small de-emphasised code.
        (x.code ? `<span class="mention-code"><span class="vh"> (</span>${escapeHtml(x.code)}<span class="vh">)</span></span>` : "") +
        `</span>`);
      at = x.end;
    }
    return out + hashtagsOf(seg.slice(at));
  };
  // #924: "#V<8hex>" message mentions are picked out before hashtags,
  // which would otherwise claim "#V3f9a1c02" as a tag. A native <button>
  // is keyboard focusable; chat-view resolves the ref in this chat.
  const msgRefsOf = seg => {
    let out = "";
    let at = 0;
    const label = t("Go to mentioned message");
    for (const r of findMessageRefs(seg)) {
      out += chatRefsIn(seg.slice(at, r.start)) + hold(
        `<button type="button" class="msg-ref" data-msg-ref="${r.ref}" ` +
        `title="${escapeAttr(label)}" ` +
        `aria-label="${escapeAttr(label + " " + r.text)}">${MSG_REF_ICO}${escapeHtml(r.text)}</button>`);
      at = r.end;
    }
    return out + chatRefsIn(seg.slice(at));
  };
  // #1161: "#C<8hex>" group mentions also go before hashtags; resolved across
  // this account's groups on tap, unlike chat-scoped "#V" refs.
  const chatRefsIn = seg => {
    let out = "";
    let at = 0;
    for (const r of findChatRefs(seg)) {
      out += seg.slice(at, r.start) + hold(
        `<button type="button" class="msg-ref chat-ref" data-chat-ref="${r.ref}" ` +
        `aria-label="${escapeAttr(t("Go to mentioned group") + " " + r.text)}">${escapeHtml(r.text)}</button>`);
      at = r.end;
    }
    return out + hashtagsIn(seg.slice(at));
  };
  const hashtagsIn = seg => {
    let out = "";
    let at = 0;
    for (const h of findHashtags(seg)) {
      out += seg.slice(at, h.start) + hold(
        `<button type="button" class="hashtag" data-hashtag="${escapeAttr(h.text)}" ` +
        `aria-label="${escapeAttr("Search " + h.text)}">${escapeHtml(h.text)}</button>`);
      at = h.end;
    }
    return out + seg.slice(at);
  };
  const hashtagsOf = msgRefsOf;
  const plain = seg => {
    let out = "";
    let at = 0;
    for (const b of findBareLinks(seg)) {
      out += emails(seg.slice(at, b.start)) + hold(linkToken(b.url, b.text));
      at = b.end;
    }
    return out + emails(seg.slice(at));
  };
  let work = "";
  let last = 0;
  for (let m; (m = re.exec(raw)); ) {
    const isMdLink = m[1] !== undefined;
    work += plain(raw.slice(last, m.index));
    if (isMdLink) {
      work += hold(`<a href="${escapeAttr(m[2])}" target="_blank" rel="noopener">${formatInline(escapeHtml(m[1]))}</a>`);
      last = m.index + m[0].length;
    } else {
      const url = trimLinkEnd(m[0]); // don't let punctuation glue onto the link
      work += hold(linkToken(url, url));
      last = m.index + url.length;
      re.lastIndex = last;
    }
  }
  work += plain(raw.slice(last));
  return formatInline(escapeHtml(work)).replace(PLACEHOLDER_RE, (_, n) => anchors[+n]);
}

// Emphasis rules on already-escaped text. Longest marker first (** before *,
// __ before _); openers must not sit inside a word ("2*3*4" stays literal)
// and markers may not span lines.
function formatInline(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w_])__([^_\n]+)__(?![\w_])/g, "$1<u>$2</u>")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, "$1<em>$2</em>")
    .replace(/(^|[^\w_])_([^_\n]+)_(?![\w_])/g, "$1<em>$2</em>");
}

// Bot command extraction for chat-view's command chips: every /token that
// stands alone in the text (deduped, capped at 8 — bots rarely offer more).
export function extractBotCommands(rawText) {
  const out = [];
  const re = /(^|\s)(\/[a-zA-Z0-9_-]{1,32})(?=\s|$)/g;
  for (const m of (rawText || "").matchAll(re)) out.push(m[2]);
  return [...new Set(out)].slice(0, 8);
}
