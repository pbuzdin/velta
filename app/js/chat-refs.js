// chat-refs.js — "#C<8hex>" group chat references (#1161). Pure string logic.
//
// A token is "#C" followed by exactly 8 hex chars: the first 8 lowercase
// hex chars of SHA-256 over "velta-chat-ref:" + the group's grpid, which
// every member of the group stores identically (unlike the device-local
// chat id). Core computes and resolves it (get_chat_ref / find_chat_by_ref).
// Parsing accepts "#C" or "#c" with upper or lower case hex; bare "c" is
// never stripped as a prefix because "c" is itself a hex digit.
//
// Same boundaries as msg-refs.js so a token glued to a word, URL or path
// stays literal, and "#C…" never collides with "#V…" or hashtags.

const REF = /#c([0-9a-f]{8})/gi;
const BAD_BEFORE = /[\p{L}\p{M}\p{N}_&#/:.@\-=?%+]/u;
const WORD_AFTER = /[\p{L}\p{M}\p{N}_]/u;

// Non-overlapping [{ start, end, text, ref }] in order; ref is lowercase.
export function findChatRefs(seg) {
  const s = String(seg ?? "");
  const out = [];
  REF.lastIndex = 0;
  for (let m; (m = REF.exec(s)); ) {
    const i = m.index;
    const end = i + m[0].length;
    if (i > 0 && BAD_BEFORE.test(s[i - 1])) continue;
    if (end < s.length && WORD_AFTER.test(s[end])) continue;
    out.push({ start: i, end, text: m[0], ref: m[1].toLowerCase() });
  }
  return out;
}

// Normalize core input ("#C57F4222D", "#c57f4222d" or bare "57f4222d") to
// the 8 lowercase hex chars, or "" when invalid. Bare 8-hex accepted by core.
export function normalizeChatRef(ref) {
  const s = String(ref ?? "").trim().replace(/^#c/i, "").toLowerCase();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

// Canonical "#C<8hex>" token from a core reference, or "" when invalid.
export function chatRefToken(ref) {
  const hex = String(ref ?? "").trim().toLowerCase();
  return /^[0-9a-f]{8}$/.test(hex) ? "#C" + hex : "";
}


// Rich chip model + resolver (#1161). Name and avatar always come from local
// lookup on the viewer's device — never from text around the token — so a
// sender cannot attach a spoofed group name to someone else's #C hash.
// Unresolved (non-member / missing locally) keeps the plain #C token chip.

export function createChatRefResolver({ findChatByRef, getChat, resolveAvatar = (u) => u, now = () => Date.now(), positiveMs = 60000, negativeMs = 15000 }) {
  const cache = new Map(); // hex -> { p, ts, ok }
  return {
    lookup(refHex) {
      const hex = normalizeChatRef(refHex);
      if (!hex || typeof findChatByRef !== "function") return Promise.resolve(null);
      const ts = now();
      const hit = cache.get(hex);
      if (hit && ts - hit.ts < (hit.ok ? positiveMs : negativeMs)) return hit.p;
      const p = Promise.resolve()
        .then(() => findChatByRef(hex))
        .then((chatId) => {
          if (!(Number(chatId) > 0) || typeof getChat !== "function") return null;
          return Promise.resolve(getChat(Number(chatId))).then((info) => {
            const name = String(info?.name || "").trim();
            if (!info || !name) return null;
            return {
              chatId: Number(chatId),
              name,
              color: info.avatarColor || info.color || "",
              avatar: info.avatar ? resolveAvatar(info.avatar) || "" : "",
            };
          });
        })
        .catch(() => null);
      const entry = { p, ts, ok: false };
      p.then((meta) => { if (meta) entry.ok = true; });
      cache.set(hex, entry);
      return p;
    },
    clear() { cache.clear(); },
  };
}

export function chatRefChipModel(meta, refHex, tFn = (s) => s) {
  const token = chatRefToken(normalizeChatRef(refHex));
  const goLabel = tFn("Go to mentioned group");
  if (!meta?.chatId || !meta.name) {
    return {
      key: "0",
      token,
      name: "",
      avatar: null,
      title: tFn("Group not available on this device"),
      ariaLabel: `${goLabel} ${token}`,
    };
  }
  return {
    key: `1|${meta.chatId}|${meta.name}|${meta.color || ""}|${meta.avatar || ""}`,
    token,
    name: meta.name,
    avatar: { name: meta.name, color: meta.color || "", avatar: meta.avatar || "" },
    title: `${meta.name} (${token})`,
    ariaLabel: `${goLabel} ${meta.name} (${token})`,
  };
}

// DOM updates go through createElement + textContent (never innerHTML with a
// group name) and skip work entirely when the rendered model key is unchanged.
export function applyChatRefChip(btn, model, doc = globalThis.document) {
  if (!btn?.dataset || !model?.token || btn.dataset.chatRefRender === model.key) return false;
  btn.dataset.chatRefRender = model.key;
  btn.title = model.title;
  btn.setAttribute("aria-label", model.ariaLabel);
  if (!model.name) {
    btn.classList.remove("chat-ref-rich");
    if (btn.dataset.chatRefRich === "1") {
      btn.textContent = model.token;
      delete btn.dataset.chatRefRich;
    }
    return true;
  }
  btn.dataset.chatRefRich = "1";
  btn.classList.add("chat-ref-rich");
  btn.textContent = "";
  const avaWrap = doc.createElement("span");
  avaWrap.className = "chat-ref-ava";
  const ava = doc.createElement("velta-avatar");
  ava.setAttribute("kind", "group");
  ava.setAttribute("size", "16");
  ava.setAttribute("name", model.avatar.name);
  if (model.avatar.color) ava.setAttribute("color", model.avatar.color);
  if (model.avatar.avatar) ava.setAttribute("avatar", model.avatar.avatar);
  avaWrap.appendChild(ava);
  const nameEl = doc.createElement("span");
  nameEl.className = "chat-ref-name";
  nameEl.textContent = model.name;
  const hashEl = doc.createElement("span");
  hashEl.className = "chat-ref-hash";
  hashEl.textContent = model.token;
  btn.appendChild(avaWrap);
  btn.appendChild(nameEl);
  btn.appendChild(hashEl);
  return true;
}
