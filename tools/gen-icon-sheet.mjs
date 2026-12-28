#!/usr/bin/env node
// Build /design/icons/ — live icon size & look review sheet from a master checkout.
// Measures real app DOM snippets against app/css/main.css in headless Chromium,
// then writes a static page (all icons render without JS; feedback UI is an
// optional enhancement) with a localStorage feedback tray and Markdown/JSON export.
//
// Usage: node tools/gen-icon-sheet.mjs [master-checkout] [--out path/to/index.html]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const posArgs = [];
let outArg = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") { outArg = argv[++i]; } else if (argv[i] !== "--check") { posArgs.push(argv[i]); }
}
const outPath = resolve(outArg || resolve(ROOT, "design/icons/index.html"));
const checkOnly = process.argv.includes("--check");
const master = resolve(posArgs[0] || resolve(ROOT, "../velta"));

const cssSrc = readFileSync(resolve(master, "app/css/main.css"), "utf8");
const mod = await import(pathToFileURL(resolve(master, "app/js/icons.js")).href);
const { P, svg, LOOP_SVG, DASH_SVG, VELTA_MARK_SVG } = mod;

const gitLast = (p) => execFileSync("git", ["-C", master, "log", "-1", "--format=%h", "--", p], { encoding: "utf8" }).trim();
const iconCommit = gitLast("app/js/icons.js");
const cssCommit = gitLast("app/css/main.css");
const appVersion = JSON.parse(readFileSync(resolve(master, "velta-app/src-tauri/tauri.conf.json"), "utf8")).version;
const buildDate = new Date().toISOString().slice(0, 10);

const fmtDesc = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const THEMES = ["dark", "light", "brutal"];
const SIZES = [
  { px: 14, token: "--ico-1" },
  { px: 16, token: "--ico-2" },
  { px: 18, token: null },
  { px: 20, token: "--ico-3" },
  { px: 22, token: "--ico-4" },
  { px: 24, token: null, note: "fallback" },
  { px: 26, token: "--ico-5" },
];

function iconMarkup(key, cls = "", extra = "", fillFirstPath = false) {
  if (!(key in P)) throw new Error(`iconMarkup: unknown P icon key "${key}"`);
  let inner = P[key];
  if (fillFirstPath) inner = inner.replace("<path ", '<path fill="currentColor" ');
  return svg(inner, cls, extra).replace("<svg", `<svg data-k="${esc(key)}"`);
}
function markMarkup(which) {
  if (which === "loop") return LOOP_SVG.replace("<svg", '<svg data-mark="loop"');
  if (which === "dash") return DASH_SVG.replace("<svg", '<svg data-mark="dash"');
  return VELTA_MARK_SVG.replace("<svg", '<svg data-mark="v"');
}

// Real app surfaces, using the exact classes/IDs from app/index.html, components.js,
// chat-view.js and ui.js so main.css selectors apply verbatim.
const CONTEXTS = [
  {
    id: "header", short: "Header", width: 390, title: "Chat header (`.chat-head`)",
    desc: "Back button, call/video/search/menu `.icon-btn`s plus Dash and Loop `.dash-badge` buttons. #btn-loop swaps in the brand LOOP_SVG; #btn-dash swaps in DASH_SVG.",
    html: `<header class="chat-head" style="position:static;height:auto;width:100%">
      <button type="button" class="icon-btn" aria-label="Back">${iconMarkup("chevronLeft")}</button>
      <div class="chat-head-info"><div style="font-weight:600;color:var(--text)">Alice Example</div><div style="font-size:12px;color:var(--text-dim)">online</div></div>
      <div class="chat-head-actions">
        <button type="button" class="dash-badge" id="btn-dash" aria-label="Dash">${markMarkup("dash")}</button>
        <button type="button" class="icon-btn" aria-label="Audio call">${iconMarkup("phone")}</button>
        <button type="button" class="icon-btn" aria-label="Video call">${iconMarkup("videoCall")}</button>
        <button type="button" class="dash-badge" id="btn-loop" aria-label="Loop">${markMarkup("loop")}</button>
        <button type="button" class="icon-btn" aria-label="Search">${iconMarkup("search")}</button>
        <button type="button" class="icon-btn" id="btn-chat-menu" aria-label="Menu">${iconMarkup("dotsVerticalLg")}</button>
      </div>
    </header>`,
  },
  {
    id: "listbar", short: "Bottom bar", width: 360, title: "Bottom bar (`.list-bar .bar-btn`)",
    desc: "Chats / Contacts / Calls / QR / Loop / Menu at --ico-4 (22px). Loop now hydrates to the filled brand LOOP_SVG, matching the header badge, chat-list badge and drawer (former P.loop outline glyph removed).",
    html: `<footer class="list-bar" style="width:100%;padding:0">
      <button type="button" class="bar-btn active" aria-label="Chats">${iconMarkup("chats")}</button>
      <button type="button" class="bar-btn" aria-label="Contacts">${iconMarkup("contacts")}</button>
      <button type="button" class="bar-btn" aria-label="Calls">${iconMarkup("phone")}</button>
      <button type="button" class="bar-btn" aria-label="QR">${iconMarkup("qr")}</button>
      <button type="button" class="bar-btn loop-on" aria-label="Loop">${markMarkup("loop")}</button>
      <button type="button" class="bar-btn" aria-label="Menu">${iconMarkup("menu")}</button>
    </footer>`,
  },
  {
    id: "composer", short: "Composer", width: 380, title: "Composer (`#main-composer`)",
    desc: "Attach, field, retry-on-other-relay, Send at --ico-5 (26px) inside 48px `.icon-btn` targets.",
    html: `<footer id="main-composer" class="composer" style="width:100%">
      <button type="button" id="btn-attach" class="icon-btn" aria-label="Attach">${iconMarkup("attach")}</button>
      <div class="composer-input-wrap"><textarea id="composer-input" rows="1" placeholder="Message" aria-label="Message"></textarea></div>
      <button type="button" id="btn-other-relay" class="icon-btn" style="display:grid" aria-label="Other relay">${iconMarkup("wsTransport")}</button>
      <button type="button" id="btn-send" class="icon-btn send-btn" aria-label="Send">${iconMarkup("send")}</button>
    </footer>`,
  },
  {
    id: "bubble", short: "Bubble meta / action bar", width: 360, title: "Bubbles: meta row & hover/action bar",
    desc: "Outgoing bubble meta: starred star-ico (path is filled AND stroked in chat-view.js:3193), admin chip shield at 9px, V mark at 0.7em, timestamp, ticks at --ico-2 (16px). Below: `.msg-bar-chip` icons at 20px.",
    html: `<div style="background:var(--bg-chat);padding:10px;border-radius:8px">
      <div class="msg-row out" style="justify-content:flex-end;padding:2px 0"><div class="bubble" style="max-width:90%">
        <div class="msg-text">Let's ship it — review looks good</div>
        <div class="msg-meta">${iconMarkup("star", "star-ico", "", true)}<span class="admin-chip"> ${iconMarkup("shield")}<span>admin</span></span><span class="velta-mark">${markMarkup("v")}</span><time>14:32</time><span class="ticks-slot">${iconMarkup("tick2", "ticks read")}</span></div>
      </div></div>
      <div class="msg-bar-chips" style="margin-top:6px">
        <span class="msg-bar-chip">${iconMarkup("reply")}</span><span class="msg-bar-chip">${iconMarkup("thread")}</span><span class="msg-bar-chip">${iconMarkup("forward")}</span><span class="msg-bar-chip">${iconMarkup("copy")}</span><span class="msg-bar-chip">${iconMarkup("star")}</span><span class="msg-bar-chip danger">${iconMarkup("trash")}</span><span class="msg-bar-react">${iconMarkup("smiley")}</span>
      </div>
    </div>`,
  },
  {
    id: "chat-list", short: "Chat list row", width: 360, title: "Chat list row meta (`.ci-last`, `.ci-pin`, `.ci-mute`)",
    desc: "Single tick, read double tick and failed mark in `.ci-last` — `.ci-last .ci-ticks` is forced to 17×12px on a 24×24 viewBox, so it letterboxes to a 12×12 viewport. Pin/mute on the right are --ico-2 (16px).",
    html: `<div class="chat-list" style="background:var(--bg-sidebar);border-radius:8px;padding:6px 0">
      <div class="chat-item" style="position:relative"><div class="ci-main"><div class="ci-top"><span class="ci-name">Saved Messages</span><span class="ci-time">14:31</span></div><div class="ci-bottom"><div class="ci-last">${iconMarkup("tick2", "ci-ticks read")} Notes from the design review</div><div class="ci-right">${iconMarkup("pin", "ci-pin")}</div></div></div></div>
      <div class="chat-item" style="position:relative"><div class="ci-main"><div class="ci-top"><span class="ci-name">Build group</span><span class="ci-time">12:04</span></div><div class="ci-bottom"><div class="ci-last">${iconMarkup("tick1", "ci-ticks")} Single tick state</div><div class="ci-right">${iconMarkup("mute", "ci-mute")}</div></div></div></div>
      <div class="chat-item" style="position:relative"><div class="ci-main"><div class="ci-top"><span class="ci-name">Bob</span><span class="ci-time">Mon</span></div><div class="ci-bottom"><div class="ci-last">${iconMarkup("failedMark", "ci-ticks failed")} Failed send state</div><div></div></div></div></div>
    </div>`,
  },
  {
    id: "drawer", short: "Drawer rows", width: 360, title: "Drawer rows (`.drawer-details summary` and `.ctx-item`)",
    desc: "Drawer icons from ui.js. Remaining shared metaphors to judge: palette for both Theme and Chat header, and download for Auto-download, Sync latest first and Remember scroll position. Push notifications uses the bell and reaction previews use smileyOutline.",
    html: `<div class="drawer" style="position:static;transform:none;width:100%;visibility:visible;background:var(--bg-sidebar);padding:8px 0;border-radius:12px;border:1px solid var(--border)">
      <div class="drawer-items">
        <label class="ctx-item">${markMarkup("loop")}<span class="ctx-stack"><span>Velta Loop</span><span class="ctx-sub">Local chat on the same network</span></span></label>
        <label class="ctx-item">${markMarkup("dash")}<span class="ctx-stack"><span>Velta Dash</span><span class="ctx-sub">Fast transfer for files over 6 MB</span></span></label>
        <details class="drawer-details" open><summary>${iconMarkup("palette")}<span>Theme: Dark</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("palette")}<span>Chat header: Gradient</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("language")}<span>Language: English</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("textSize")}<span>Interface scale: 100%</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("notifications")}<span>Notifications</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("notifications")}<span>Push notifications</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("download")}<span>Auto-download limit</span></summary></details>
        <details class="drawer-details" open><summary>${iconMarkup("smileyOutline")}<span>Reactions</span></summary></details>
        <label class="ctx-item">${iconMarkup("smileyOutline")}<span>Show reactions in chat list previews</span></label>
        <label class="ctx-item">${iconMarkup("key")}<span>Identity backup…</span></label>
        <label class="ctx-item">${iconMarkup("cleanLink")}<span>Strip tracking from links</span></label>
        <label class="ctx-item">${iconMarkup("tick2")}<span>Show and send read receipts</span></label>
        <label class="ctx-item">${iconMarkup("download")}<span>Sync latest messages first</span></label>
        <label class="ctx-item">${iconMarkup("download")}<span>Remember scroll position in chats</span></label>
        <label class="ctx-item">${markMarkup("v")}<span>Tell contacts I use Velta</span></label>
      </div>
    </div>`,
  },
  {
    id: "ctxmenu", short: "Context menu", width: 290, title: "Chat context menu (`.ctx-menu .ctx-item`)",
    desc: "Chat long-press / right-click menu icons — now using shared notifications bell, tick2 for Mark as read, and wsTransport for retry. Note: .ctx-item svg has NO flex:none, so long labels shrink 20px icons below --ico-3 (down to ~18.8px here).",
    html: `<div class="ctx-menu" style="position:static;width:100%;transform:none">
      <button type="button" class="ctx-item">${iconMarkup("pin")}<span>Pin to top</span></button>
      <button type="button" class="ctx-item">${iconMarkup("notifications")}<span>Mute notifications</span></button>
      <button type="button" class="ctx-item">${iconMarkup("archive")}<span>Archive</span></button>
      <button type="button" class="ctx-item">${iconMarkup("tick2")}<span>Mark as read</span></button>
      <button type="button" class="ctx-item">${iconMarkup("link")}<span>Link previews: Off</span></button>
      <button type="button" class="ctx-item">${iconMarkup("wsTransport")}<span>Retry with another relay</span></button>
      <button type="button" class="ctx-item danger">${iconMarkup("trash")}<span>Delete chat</span></button>
    </div>`,
  },
  {
    id: "xfer", short: "Transfer / info / invite", width: 360, title: "Transfer cards, info rows & invite cards",
    desc: "File card `.xfer-glyph` (--ico-4 = 22px), `.xfer-route` icons (14px), `.btn-text` action icons inside transfer cards (14px), info-row `.ci-lock` lock (14px) and `.info-row .v` icons (16px), invite `.ivc-head` (22px) and `.ivc-chip` (14px).",
    html: `<div style="background:var(--bg-chat);padding:8px;border-radius:8px;display:grid;gap:8px">
      <div class="xfer-card" style="position:relative;width:100%"><span class="xfer-glyph">${iconMarkup("fileLarge")}</span><span class="xfer-name">archive-backup.zip</span><span class="xfer-sub"><span class="xfer-route">${iconMarkup("mail")}<span>Email fallback</span></span><span class="xfer-actions"><button type="button" class="btn-text xfer-save">${iconMarkup("download")}<span>Save</span></button><button type="button" class="btn-text xfer-share">${iconMarkup("folder")}<span>Folder</span></button></span></span></div>
      <div class="info-row"><span class="k">Encryption</span><span class="v">${iconMarkup("lock", "ci-lock")} Verified</span></div>
      <div class="info-row"><span class="k">Members</span><span class="v">Delivered ${iconMarkup("tick1")} / not yet ${iconMarkup("close")}</span></div>
      <div class="ivc" style="border:1px solid var(--border);border-radius:10px;padding:10px"><div class="ivc-head">${iconMarkup("wsTransport")}<strong>Proxy invite</strong></div><div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap"><span class="ivc-chip">${iconMarkup("shield")} trusted</span><span class="ivc-chip">${iconMarkup("clock")} expires in 2d</span></div></div>
    </div>`,
  },
];

// --- Measure real rendered geometry, colors and contrast in Chromium --------
async function loadChromium() {
  const pwCandidates = [
    resolve(master, "scripts/node_modules/playwright/index.mjs"),
    resolve(ROOT, "../velta/scripts/node_modules/playwright/index.mjs"),
  ];
  const localPw = pwCandidates.find((p) => existsSync(p));
  const { chromium } = localPw ? await import(pathToFileURL(localPw).href) : await import("playwright");
  try { return await chromium.launch(); } catch {}
  const candidates = [
    process.env.EDGE_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  ].filter(Boolean);
  for (const executablePath of candidates) {
    try { return await chromium.launch({ executablePath }); } catch {}
  }
  throw new Error("No Chromium/Edge/Chrome executable available for measurement");
}

const measureHtml = (theme, bodyInner) => `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><style>${cssSrc}</style></head><body style="margin:0;padding:0;height:auto;min-height:0;overflow:visible;display:block">${bodyInner}</body></html>`;

const probeMarkup = (themeCssInline) => CONTEXTS.map((c, i) =>
  `<div data-probe="${c.id}" data-pi="${i}" style="width:${c.width}px;display:inline-block;vertical-align:top;margin:8px 16px 8px 0">${c.html}</div>`
).join("\n");

const browser = await loadChromium();
const page = await browser.newPage({ viewport: { width: 1800, height: 1200 }, deviceScaleFactor: 1 });

const measuredByTheme = {};
const tokensByTheme = {};

for (const theme of THEMES) {
  await page.setContent(measureHtml(theme, `<div class="theme-${theme}">${probeMarkup()}</div>`));
  await page.waitForTimeout(180);
  const res = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const vars = {};
    for (const name of cs) if (name.startsWith("--")) vars[name] = cs.getPropertyValue(name).trim();
    const parseC = (s) => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return [0, 0, 0, 1];
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    };
    const bgOf = (el) => {
      const layers = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const bg = getComputedStyle(n).backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") layers.push(parseC(bg));
      }
      let out = [15, 15, 20, 1];
      for (let i = layers.length - 1; i >= 0; i--) {
        const [r, g, b, a] = layers[i];
        out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a), 1];
      }
      return out.map(v => Math.round(v));
    };
    const icons = [];
    for (const probe of document.querySelectorAll("[data-probe]")) {
      const svgs = [...probe.querySelectorAll("svg")];
      svgs.forEach((svg, idx) => {
        const r = svg.getBoundingClientRect();
        const vb = svg.viewBox && svg.viewBox.baseVal && svg.viewBox.baseVal.width ? svg.viewBox.baseVal : { x: 0, y: 0, width: 24, height: 24 };
        const scale = Math.min(r.width / vb.width, r.height / vb.height);
        const b = svg.getBBox();
        const stroked = [...svg.querySelectorAll("*")].some(c => {
          const st = getComputedStyle(c);
          return st.stroke !== "none" && parseFloat(st.strokeWidth) > 0;
        });
        const rw = parseFloat(getComputedStyle(svg).strokeWidth) || 2;
        const offX = (b.x + b.width / 2 - (vb.x + vb.width / 2)) * scale;
        const offY = (b.y + b.height / 2 - (vb.y + vb.height / 2)) * scale;
        icons.push({
          pi: Number(probe.dataset.pi), idx, key: svg.dataset.k || ("brand-" + svg.dataset.mark),
          w: +r.width.toFixed(2), h: +r.height.toFixed(2), vbW: vb.width, vbH: vb.height,
          stroked: svg.dataset.k ? stroked : false, strokePx: svg.dataset.k && stroked ? +(rw * scale).toFixed(3) : null,
          inkW: +(b.width * scale).toFixed(2), inkH: +(b.height * scale).toFixed(2),
          offX: +offX.toFixed(2), offY: +offY.toFixed(2),
          color: getComputedStyle(svg).color, bg: bgOf(svg), parentText: (svg.parentElement?.textContent || "").trim().replace(/\s+/g, " ").slice(0, 48),
        });
      });
    }
    return { vars, icons };
  });
  tokensByTheme[theme] = res.vars;
  measuredByTheme[theme] = res.icons;
}
await browser.close();

// WCAG contrast helpers (sRGB)
function lum([r, g, b]) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function parseRgb(s) { const m = s.match(/[\d.]+/g); return m ? m.slice(0, 3).map(Number) : [242, 242, 245]; }
function contrast(a, b) {
  const l1 = lum(a), l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// Build usage index per icon key: cluster same-context measurements whose box
// sizes differ by <=1px across themes (e.g. flex-shrink from 20 -> 18.8px).
const usageByKey = {};
for (const [t, arr] of Object.entries(measuredByTheme)) {
  for (const m of arr) {
    const ctx = CONTEXTS[m.pi];
    const id = m.key;
    (usageByKey[id] ||= []);
    let cl = usageByKey[id].find(c => c.ctxId === ctx.id && Math.abs(c.avgW - m.w) <= 1.0);
    if (!cl) {
      cl = { ctxId: ctx.id, short: ctx.short, ctxTitle: ctx.title, items: [], avgW: 0 };
      usageByKey[id].push(cl);
    }
    cl.items.push({ ...m, theme: t });
    cl.avgW = cl.items.reduce((a, b) => a + b.w, 0) / cl.items.length;
  }
}
for (const list of Object.values(usageByKey)) {
  for (const cl of list) {
    const ws = [...new Set(cl.items.map(i => i.w))].sort((a, b) => a - b);
    const hs = [...new Set(cl.items.map(i => i.h))].sort((a, b) => a - b);
    const ss = [...new Set(cl.items.filter(i => i.strokePx != null).map(i => i.strokePx))].sort((a, b) => a - b);
    const wTxt = ws.length === 1 ? `${ws[0]}` : `${ws[0]}–${ws[ws.length - 1]}`;
    const hTxt = hs.length === 1 ? `${hs[0]}` : `${hs[0]}–${hs[hs.length - 1]}`;
    cl.boxTxt = `${wTxt}×${hTxt}`;
    cl.sTxt = ss.length === 0 ? "" : ss.length === 1 ? `${ss[0]}` : `${ss[0]}–${ss[ss.length - 1]}`;
    cl.perTheme = {};
    for (const it of cl.items) (cl.perTheme[it.theme] ||= []).push(it);
    cl.contrast = {};
    for (const [t, items] of Object.entries(cl.perTheme)) {
      cl.contrast[t] = +Math.min(...items.map(it => contrast(parseRgb(it.color), it.bg))).toFixed(2);
    }
    cl.detail = Object.entries(cl.perTheme).map(([t, items]) =>
      `${t}: ` + items.map(it => `${it.w}×${it.h}px box${it.strokePx ? `, stroke ${it.strokePx}px` : ""}${it.offX || it.offY ? `, center offset (${it.offX}, ${it.offY})` : ""}`).join(" / ")
      + ` (contrast ${cl.contrast[t]}:1)`
    ).join("; ");
  }
}

// Measure standalone ladder geometry via getBBox for all icons & brand marks.
const b2 = await loadChromium();
const lp = await b2.newPage({ viewport: { width: 1600, height: 1000 } });
const ladderItems = [
  ...Object.keys(P).map(k => ({ id: k, name: k, inner: P[k], raw: null, kind: "P", dataAttr: `data-k="${k}"` })),
  { id: "mark-loop", name: "LOOP_SVG (brand)", inner: null, raw: LOOP_SVG, kind: "mark", dataAttr: 'data-mark="loop"' },
  { id: "mark-dash", name: "DASH_SVG (brand)", inner: null, raw: DASH_SVG, kind: "mark", dataAttr: 'data-mark="dash"' },
  { id: "mark-v", name: "VELTA_MARK_SVG (brand)", inner: null, raw: VELTA_MARK_SVG, kind: "mark", dataAttr: 'data-mark="v"' },
];
await lp.setContent(`<!doctype html><style>body{margin:0}svg{fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}svg [stroke="none"]{stroke:none}</style><body>${ladderItems.map((it, i) => {
  if (it.raw) return it.raw.replace("<svg", `<svg ${it.dataAttr} style="width:24px;height:24px"`);
  return svg(it.inner).replace("<svg", `<svg ${it.dataAttr} style="width:24px;height:24px"`);
}).join("")}</body>`);
const ladderGeom = await lp.evaluate(() => {
  return [...document.querySelectorAll("svg")].map(svg => {
    const vb = svg.viewBox.baseVal;
    const b = svg.getBBox();
    const stroked = [...svg.querySelectorAll("*")].some(c => {
      const st = getComputedStyle(c);
      return st.stroke !== "none" && parseFloat(st.strokeWidth) > 0;
    });
    return {
      vbW: vb.width, vbH: vb.height, stroked,
      cxOff: +(b.x + b.width / 2 - (vb.x + vb.width / 2)).toFixed(3),
      cyOff: +(b.y + b.height / 2 - (vb.y + vb.height / 2)).toFixed(3),
      bW: +b.width.toFixed(3), bH: +b.height.toFixed(3),
    };
  });
});
await b2.close();
ladderItems.forEach((it, i) => {
  Object.assign(it, { geom: ladderGeom[i] });
  it.stroked = it.kind !== "mark" && /<(?:path|rect|circle|polyline)\b(?![^>]*stroke="none")/.test(it.inner);
});

// Raw vs token icon CSS rule stats + --ico-N usage counts
const iconCssRules = [...cssSrc.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /\bsvg\b/.test(m[1]) && /(?:^|;)\s*width\s*:/.test(m[2]));
let tokRules = 0;
for (const m of iconCssRules) if (/width\s*:\s*var\(--ico-/.test(m[2])) tokRules++;
const rawRules = iconCssRules.length - tokRules;
const tokenUseCount = {};
for (let n = 1; n <= 5; n++) tokenUseCount[n] = (cssSrc.match(new RegExp(`var\\(--ico-${n}\\b`, "g")) || []).length;

// --- Render static HTML ------------------------------------------------------

function renderSvgAt(it, px, extraStyle = "") {
  const style = `width:${px}px;height:${px}px;${extraStyle}`;
  if (it.raw) {
    return it.raw
      .replace(/width="\d+"\s+height="\d+"/, "")
      .replace("<svg", `<svg data-size="${px}" style="${style}"`);
  }
  return svg(it.inner, "", `style="${style}" data-size="${px}"`).replace("<svg", `<svg data-fbicon="${it.id}"`);
}

// Annotate mockup svgs so page script can make them clickable to their catalog card.
function annotateProbeSvgs(htmlStr) {
  return htmlStr.replace(/<svg\b/g, "<svg data-jump ");
}

const themeVarsCss = THEMES.map(t => {
  const lines = Object.entries(tokensByTheme[t]).map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return `.theme-${t} {\n${lines}\n  color-scheme: ${t === "light" ? "light" : "dark"};\n  background: var(--bg); color: var(--text); border-radius: 10px; padding: 10px; border: 1px solid rgba(128,128,150,.22);
}`;
}).join("\n");

// Scope real main.css theme selectors to .theme-* wrappers for per-panel previews.
const scopedCss = cssSrc
  .replace(/html\[data-theme="dark"\]/g, ".theme-dark")
  .replace(/html\[data-theme="light"\]/g, ".theme-light")
  .replace(/html\[data-theme="brutal"\]/g, ".theme-brutal");

const ladderCards = SIZES.map(s => {
  const stroke = (s.px * 2 / 24).toFixed(2);
  const sampleKeys = ["close", "search", "download", "star", "send"];
  return `<div class="ladder-card"><div class="ladder-head"><strong>${s.px}px</strong><code>${s.token || (s.note ? "global svg fallback" : "raw CSS override")}</code></div>
    <div class="ladder-samples">${sampleKeys.map(k => `<span title="${k}">${iconMarkup(k, "", `style="width:${s.px}px;height:${s.px}px"`)}</span>`).join("")}</div>
    <div class="muted small">outline stroke = <b>${stroke}px</b> (2 × ${s.px}/24)</div>
    <div class="muted small">${s.token ? `${tokenUseCount[s.px === 14 ? 1 : s.px === 16 ? 2 : s.px === 20 ? 3 : s.px === 22 ? 4 : 5]} <code>var(${s.token})</code> refs in main.css` : s.note ? "fallback when a context sets no size" : "not on the --ico ladder"}</div>
  </div>`;
}).join("\n");

const surfacesHtml = CONTEXTS.map((c, pi) => {
  const rows = THEMES.map(t => {
    const icons = measuredByTheme[t].filter(m => m.pi === pi);
    const stats = icons.map(m => `<span class="stat-chip" title="${esc(m.parentText || m.key)}: box ${m.w}×${m.h}px${m.stroked ? `, stroke ${m.strokePx}px` : ""}, ink ${m.inkW}×${m.inkH}px, contrast ${contrast(parseRgb(m.color), m.bg).toFixed(1)}:1">${esc(m.key.replace("brand-", "★"))} <b>${m.w}×${m.h}</b>${m.stroked ? ` <span class="muted">s ${m.strokePx}</span>` : ""}</span>`).join("");
    return `<div class="surface-panel theme-${t}" data-theme-panel="${t}">
      <div class="tp-head"><strong>${t}</strong><span class="muted small">click an icon in the mockup to open its review card</span></div>
      <div class="mock-stage" data-mock-theme="${t}">${annotateProbeSvgs(c.html)}</div>
      <div class="stat-wrap">${stats}</div>
    </div>`;
  }).join("\n");
  return `<section class="surface-card" id="surface-${c.id}" data-context="${c.id}"><h3>${esc(c.title)}</h3><p class="muted note-p">${fmtDesc(c.desc)}</p><div class="surface-themes">${rows}</div></section>`;
}).join("\n");

const PAIRS = [
  { title: "Brand marks: LOOP_SVG, DASH_SVG and VELTA_MARK_SVG", note: "Loop placeholders everywhere (bottom bar, header badge, drawer, chat list) hydrate to LOOP_SVG and Dash to DASH_SVG; former outline P.loop and P.dash glyphs were removed.", items: ["mark-loop", "mark-dash", "mark-v"], sizes: [14, 16, 20, 24] },
  { title: "Ticks: tick1 (single check) vs tick2 (double check)", note: "markRead was merged into tick2. Remaining width difference: tick2 ink spans 20 path units vs tick1 14 (22 vs 16 including stroke).", items: ["tick1", "tick2"], sizes: [14, 16, 20, 24] },
  { title: "Play glyphs: playFilled (shared filled play) vs previewPlay (outline) and video frame", note: "Former playDiag and videoPlay filled triangles merged into playFilled. previewPlay remains the single outline play variant; video is the file-type frame icon.", items: ["playFilled", "previewPlay", "video"], sizes: [14, 16, 20, 24] },
  { title: "Link vs key vs cleanLink", note: "cleanLink ('Strip tracking from links') reads like key ('Identity backup' is also in the drawer). Compare silhouettes.", items: ["link", "cleanLink", "key"], sizes: [14, 16, 20, 24] },
];
const itemById = Object.fromEntries(ladderItems.map(it => [it.id, it]));

const pairsHtml = PAIRS.map((p, i) => `<section class="pair-card" data-pair-text="${esc((p.title + " " + p.note + " " + p.items.join(" ")).toLowerCase())}">
  <h3>${esc(p.title)}</h3><p class="muted note-p">${esc(p.note)}</p>
  <div class="pair-grid">${p.items.map(id => {
    const it = itemById[id];
    const name = it.kind === "P" ? id : id.replace("mark-", "") + " (brand)";
    return `<div class="pair-cell"><div class="pair-name"><a href="#icon-${id}">${esc(name)}</a></div><div class="pair-sizes">${p.sizes.map(px => `<div class="pair-size"><span class="icon-box">${renderSvgAt(it, px)}</span><span class="px-lbl">${px}</span></div>`).join("")}</div><button type="button" class="mini-btn fb-open" data-fb-icon="${id}" data-fb-size="pair comparison" data-fb-context="${esc(p.title)}">+ feedback</button></div>`;
  }).join("")}</div>
</section>`).join("\n");

const UNUSED_NOTES = {
  tunnel: "Unused in web and KMP.",
  cmdSlash: "Unused in web and KMP.",
};

const QR_CANDS = [
  { id: "current", label: "Current qr", note: "Our existing 7×7 finder outlines and 4 small strokes.", inner: P.qr, sw: 2 },
  { id: "T2", label: "Try 1 — Biticon, 2-unit margin (recommended)", note: "House stroke 2, content ink spans 2–22. Matches neighbor optical size in bottom bar; crisp finder holes + solid pixel modules.", inner: "<rect x=\"3\" y=\"16.154\" width=\"4.846\" height=\"4.846\"/><rect x=\"16.154\" y=\"3\" width=\"4.846\" height=\"4.846\"/><rect x=\"3\" y=\"3\" width=\"4.846\" height=\"4.846\"/><rect x=\"11.654\" y=\"3\" width=\"0.692\" height=\"0.692\"/><rect x=\"11.654\" y=\"7.327\" width=\"0.692\" height=\"0.692\"/><rect x=\"7.327\" y=\"11.654\" width=\"0.692\" height=\"0.692\"/><rect x=\"11.654\" y=\"15.981\" width=\"0.692\" height=\"0.692\"/><rect x=\"11.654\" y=\"20.308\" width=\"0.692\" height=\"0.692\"/><rect x=\"3\" y=\"11.654\" width=\"0.692\" height=\"0.692\"/><rect x=\"11.654\" y=\"11.654\" width=\"0.692\" height=\"0.692\"/><rect x=\"15.981\" y=\"11.654\" width=\"0.692\" height=\"0.692\"/><rect x=\"20.308\" y=\"11.654\" width=\"0.692\" height=\"0.692\"/><rect x=\"15.981\" y=\"15.981\" width=\"0.692\" height=\"0.692\"/><rect x=\"20.308\" y=\"15.981\" width=\"0.692\" height=\"0.692\"/><rect x=\"15.981\" y=\"20.308\" width=\"0.692\" height=\"0.692\"/><rect x=\"20.308\" y=\"20.308\" width=\"0.692\" height=\"0.692\"/>", sw: 2 },
  { id: "T1", label: "Try 2 — Biticon, 1-unit margin (tighter)", note: "House stroke 2, content ink spans 1–23. ~10% larger than Try 1, heavier ink footprint than neighbors.", inner: "<rect x=\"2\" y=\"16.615\" width=\"5.385\" height=\"5.385\"/><rect x=\"16.615\" y=\"2\" width=\"5.385\" height=\"5.385\"/><rect x=\"2\" y=\"2\" width=\"5.385\" height=\"5.385\"/><rect x=\"11.615\" y=\"2\" width=\"0.769\" height=\"0.769\"/><rect x=\"11.615\" y=\"6.808\" width=\"0.769\" height=\"0.769\"/><rect x=\"6.808\" y=\"11.615\" width=\"0.769\" height=\"0.769\"/><rect x=\"11.615\" y=\"16.423\" width=\"0.769\" height=\"0.769\"/><rect x=\"11.615\" y=\"21.231\" width=\"0.769\" height=\"0.769\"/><rect x=\"2\" y=\"11.615\" width=\"0.769\" height=\"0.769\"/><rect x=\"11.615\" y=\"11.615\" width=\"0.769\" height=\"0.769\"/><rect x=\"16.423\" y=\"11.615\" width=\"0.769\" height=\"0.769\"/><rect x=\"21.231\" y=\"11.615\" width=\"0.769\" height=\"0.769\"/><rect x=\"16.423\" y=\"16.423\" width=\"0.769\" height=\"0.769\"/><rect x=\"21.231\" y=\"16.423\" width=\"0.769\" height=\"0.769\"/><rect x=\"16.423\" y=\"21.231\" width=\"0.769\" height=\"0.769\"/><rect x=\"21.231\" y=\"21.231\" width=\"0.769\" height=\"0.769\"/>", sw: 2 },
  { id: "T0.5", label: "Try 3 — Biticon, 0.5-unit margin (near edge-to-edge)", note: "House stroke 2, content ink spans 0.5–23.5. Largest pixel modules, least breathing room to viewBox edge.", inner: "<rect x=\"1.5\" y=\"16.846\" width=\"5.654\" height=\"5.654\"/><rect x=\"16.846\" y=\"1.5\" width=\"5.654\" height=\"5.654\"/><rect x=\"1.5\" y=\"1.5\" width=\"5.654\" height=\"5.654\"/><rect x=\"11.596\" y=\"1.5\" width=\"0.808\" height=\"0.808\"/><rect x=\"11.596\" y=\"6.548\" width=\"0.808\" height=\"0.808\"/><rect x=\"6.548\" y=\"11.596\" width=\"0.808\" height=\"0.808\"/><rect x=\"11.596\" y=\"16.644\" width=\"0.808\" height=\"0.808\"/><rect x=\"11.596\" y=\"21.692\" width=\"0.808\" height=\"0.808\"/><rect x=\"1.5\" y=\"11.596\" width=\"0.808\" height=\"0.808\"/><rect x=\"11.596\" y=\"11.596\" width=\"0.808\" height=\"0.808\"/><rect x=\"16.644\" y=\"11.596\" width=\"0.808\" height=\"0.808\"/><rect x=\"21.692\" y=\"11.596\" width=\"0.808\" height=\"0.808\"/><rect x=\"16.644\" y=\"16.644\" width=\"0.808\" height=\"0.808\"/><rect x=\"21.692\" y=\"16.644\" width=\"0.808\" height=\"0.808\"/><rect x=\"16.644\" y=\"21.692\" width=\"0.808\" height=\"0.808\"/><rect x=\"21.692\" y=\"21.692\" width=\"0.808\" height=\"0.808\"/>", sw: 2 },
  { id: "T0", label: "Try 4 — Biticon, original coords + house stroke 2 (no scaling)", note: "Unscaled 3.5px finders become nearly solid at stroke 2 — shows why scaling up helps inner holes.", inner: "<rect x=\"5.5\" y=\"15\" width=\"3.5\" height=\"3.5\"/><rect x=\"15\" y=\"5.5\" width=\"3.5\" height=\"3.5\"/><rect x=\"5.5\" y=\"5.5\" width=\"3.5\" height=\"3.5\"/><rect x=\"11.75\" y=\"5.5\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"8.625\" width=\"0.5\" height=\"0.5\"/><rect x=\"8.625\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"18\" width=\"0.5\" height=\"0.5\"/><rect x=\"5.5\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"18\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"18\" width=\"0.5\" height=\"0.5\"/>", sw: 2 },
  { id: "src1", label: "Reference — Biticon source at native stroke 1 (NOT house style)", note: "How svgrepo renders it at default 1px stroke and 5-unit padding. Included for comparison only; house stroke is 2.", inner: "<rect x=\"5.5\" y=\"15\" width=\"3.5\" height=\"3.5\"/><rect x=\"15\" y=\"5.5\" width=\"3.5\" height=\"3.5\"/><rect x=\"5.5\" y=\"5.5\" width=\"3.5\" height=\"3.5\"/><rect x=\"11.75\" y=\"5.5\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"8.625\" width=\"0.5\" height=\"0.5\"/><rect x=\"8.625\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"18\" width=\"0.5\" height=\"0.5\"/><rect x=\"5.5\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"11.75\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"11.75\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"14.875\" width=\"0.5\" height=\"0.5\"/><rect x=\"14.875\" y=\"18\" width=\"0.5\" height=\"0.5\"/><rect x=\"18\" y=\"18\" width=\"0.5\" height=\"0.5\"/>", sw: 1 },
];
const qSvg = (inner, px, sw = 2) => `<svg viewBox="0 0 24 24" width="${px}" height="${px}" style="width:${px}px;height:${px}px;display:block" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
const qBar = (inner, sw) => `<div class="q-bar">${["chats", "contacts", "phone"].map(k => `<span class="q-bb">${qSvg(P[k], 22)}</span>`).join("")}<span class="q-bb active">${qSvg(inner, 22, sw)}</span><span class="q-bb">${qSvg(P.menu, 22)}</span></div>`;
const qRow = (inner, label, sw) => `<div class="q-ctx">${qSvg(inner, 20, sw)}<span>${label}</span></div>`;

const qrCandidatesHtml = `<section class="pair-card" id="qr-candidates" data-pair-text="qr biticon svgrepo try candidates alternatives finder">
  <h3>qr trials — Biticon QR from svgrepo (470531), fitted without padding</h3>
  <p class="muted note-p">Source: <b>Biticon Outlined Icons</b> by <b>bitcoindesign</b>, MIT license (<code>github.com/bitcoindesign/bitcoin-icons</code>, svgrepo #470531). Source uses 3.5-unit finder rects and 0.5-unit pixel rects at 1px stroke. Under our house stroke of 2, scaled-up finders keep clear white centers while tiny pixel rects render as solid modules. All Try options use house stroke 2, pure rect markup (no fills), and are coordinates pre-scaled — no <code>&lt;g transform&gt;</code> — so KMP path conversion stays exact. If chosen, <code>invite</code> can share it (<code>P.invite === P.qr</code>) and MIT notice goes into code comments + KMP THIRD_PARTY. <b>Choose</b> then <b>Copy Markdown</b> to submit.</p>
  <div class="cand-list">${QR_CANDS.map(c => `<div class="cand-row" data-qcand-id="${c.id}">
    <div class="cand-info">
      <div class="cand-title"><b>${esc(c.label)}</b></div>
      <div class="muted small" style="margin:4px 0 8px;line-height:1.4">${esc(c.note)}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn active q-pick" data-qpick="${c.id}">Choose ${c.id === "current" ? "current" : c.id}</button><button type="button" class="mini-btn fb-open" data-fb-icon="qr" data-fb-size="candidate ${c.id}" data-fb-context="qr icon candidates" data-fb-detail="Biticon trial ${esc(c.id)}: ${esc(c.inner)}">+ note</button></div>
    </div>
    <div class="cand-stage">
      <div class="theme-dark cand-theme-box"><div class="small muted" style="margin-bottom:4px">bottom bar @ 22px (active QR)</div>${qBar(c.inner, c.sw)}</div>
      <div class="theme-dark cand-theme-box"><div class="small muted" style="margin-bottom:4px">standalone 14 / 16 / 20 / 22 / 24px</div><div class="q-sizes">${[14, 16, 20, 22, 24].map(px => `<div class="pair-size" style="color:var(--accent)">${qSvg(c.inner, px, c.sw)}<span class="px-lbl">${px}</span></div>`).join("")}</div></div>
      <div class="theme-dark cand-theme-box"><div class="small muted" style="margin-bottom:4px">drawer row @ 20px (invite)</div>${qRow(c.inner, "Invite friends (QR)", c.sw)}<div class="q-ctx" style="margin-top:6px">${iconMarkup("webxdc", "", 'style="width:20px;height:20px;vertical-align:middle"')}<span class="small muted">webxdc glyph</span></div></div>
    </div>
  </div>`).join("")}</div>
</section>`;

const catalogCards = ladderItems.map(it => {
  const id = it.id;
  const label = it.kind === "P" ? `P.${id}` : it.name;
  const usages = usageByKey[id] || [];
  const usageHtml = usages.length ? usages.map(u => {
    const minC = Math.min(...Object.values(u.contrast));
    return `<button type="button" class="usage-chip fb-usage" data-fb-icon="${id}" data-fb-size="${u.boxTxt}px box" data-fb-context="${esc(u.ctxTitle)}" data-fb-detail="${esc(u.detail)}" title="Click to review this usage: ${esc(u.ctxTitle)} — ${u.boxTxt}px box${u.sTxt ? `, ${u.sTxt}px stroke` : ""}">${esc(u.short)} · <b>${u.boxTxt}</b>${u.sTxt ? ` · s ${u.sTxt}` : ""} · ${minC.toFixed(1)}:1 min</button>`;
  }).join("") : `<span class="muted small">No matched in-context probe above — compare sizes in the strip below.</span>`;

  const sizeCells = SIZES.map(s => {
    const sc = s.px / 24;
    const strokeTxt = (2 * sc).toFixed(2);
    return `<button type="button" class="size-cell fb-cell" data-fb-icon="${id}" data-fb-size="${s.px}px (ladder)" data-fb-context="Size ladder (standalone)" title="Click to leave feedback on ${esc(id)} at ${s.px}px${s.token ? ` (${s.token})` : ""}">
      <span class="icon-box" style="--sz:${s.px}px">${renderSvgAt(it, s.px)}</span>
      <span class="px-lbl">${s.px}px</span>
      <span class="st-lbl">${it.kind === "mark" ? (s.token ? s.token.replace("--ico-", "ico") : "mark") : (it.stroked ? "s " + strokeTxt : "fill")}</span>
    </button>`;
  }).join("");

  const metricRows = SIZES.map(s => {
    const scaleX = s.px / it.geom.vbW, scaleY = s.px / it.geom.vbH;
    const sc = Math.min(scaleX, scaleY);
    const inkW = (it.geom.bW * sc).toFixed(1), inkH = (it.geom.bH * sc).toFixed(1);
    const offX = (it.geom.cxOff * sc).toFixed(2), offY = (it.geom.cyOff * sc).toFixed(2);
    return `<tr><td>${s.px}px</td><td>${inkW}×${inkH}px</td><td>${it.stroked ? (2 * sc).toFixed(2) + "px" : "filled"}</td><td>${offX}, ${offY}px</td></tr>`;
  }).join("");

  const searchText = `${id} ${label} ${it.kind} ${UNUSED_NOTES[id] || ""}`.toLowerCase();
  return `<article class="cat-card" id="icon-${id}" data-cat-text="${esc(searchText)}" data-icon-id="${id}">
    <div class="cat-head">
      <div><a class="hash" href="#icon-${id}" title="Direct link to ${esc(label)}">#</a><strong class="cat-name">${esc(label)}</strong><span class="cat-sub">viewBox ${it.geom.vbW}×${it.geom.vbH}</span></div>
      <button type="button" class="mini-btn fb-open" data-fb-icon="${id}" data-fb-size="all sizes" data-fb-context="General / whole glyph">+ note</button>
    </div>
    ${UNUSED_NOTES[id] ? `<p class="flag-note">${esc(UNUSED_NOTES[id])}</p>` : ""}
    <div class="size-strip">${sizeCells}</div>
    <details class="metrics"><summary>Geometry bbox W×H (paths, excl. stroke) & center offset vs box center</summary><table><thead><tr><th>box</th><th>bbox W×H</th><th>stroke</th><th>center offset x,y</th></tr></thead><tbody>${metricRows}</tbody></table></details>
    <div class="used-block"><div class="used-title">Measured in real contexts <span class="muted">(min contrast across themes; click to review)</span></div><div class="usage-list">${usageHtml}</div></div>
  </article>`;
}).join("\n");

const PAGE_CSS = String.raw`
:root { --page-bg:#0f0f14; --panel:#181820; --panel-2:#1c1c26; --ink:#f2f2f5; --dim:#9a9aa8; --line:rgba(244,244,244,.10); --accent:#5aa2e6; --warn:#e0a03a; }
html, body { height:auto !important; overflow:visible !important; }
body { display:block !important; position:static !important; background:var(--page-bg) !important; color:var(--ink); padding:28px 3vw 130px !important; margin:0 !important; }
a { color:var(--accent); }
code, .mono { font-family:ui-monospace, "Cascadia Mono", Consolas, monospace; font-size:.92em; }
h1 { font-size:25px; margin:0 0 6px; letter-spacing:-.01em; }
h2 { font-size:20px; margin:34px 0 6px; scroll-margin-top:74px; }
h3 { font-size:15px; margin:0 0 4px; font-weight:600; }
p { margin:0 0 8px; }
.crumbs { font-size:13px; margin-bottom:8px; }
.crumbs a { text-decoration:none; }
.muted { color:var(--dim); }
.small { font-size:11.5px; }
.sub { color:var(--dim); font-size:13px; max-width:95ch; }
.note-p { font-size:12.5px; max-width:110ch; }
.topbar { position:sticky; top:0; z-index:30; background:rgba(15,15,20,.96); backdrop-filter:blur(8px); border-bottom:1px solid var(--line); padding:10px 0; margin-top:12px; display:flex; flex-wrap:wrap; gap:8px 14px; align-items:center; }
.topbar input[type="search"] { flex:1 1 210px; min-width:170px; background:var(--panel-2); color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:6px 10px; font:inherit; font-size:13px; }
.btn, .mini-btn { border:1px solid var(--line); background:var(--panel); color:var(--dim); font:inherit; font-size:12px; padding:4px 11px; border-radius:999px; cursor:pointer; }
.btn.active, .mini-btn[aria-pressed="true"] { background:var(--accent); border-color:var(--accent); color:#10131a; font-weight:600; }
.btn:hover, .mini-btn:hover { border-color:var(--accent); color:var(--ink); }
.btn.active:hover { color:#10131a; }
.mini-btn { padding:3px 9px; font-size:11.5px; }
.ctrl-group { display:flex; align-items:center; gap:5px; flex-wrap:wrap; font-size:12px; color:var(--dim); }
.check-lbl { display:inline-flex; align-items:center; gap:5px; font-size:12px; color:var(--dim); cursor:pointer; }
.toc-links { font-size:12.5px; display:flex; gap:12px; flex-wrap:wrap; }
.jump-banner { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:10px 14px; margin-top:10px; font-size:12.5px; color:var(--dim); }

.ladder-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:10px; margin-top:10px; }
.ladder-card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:6px; }
.ladder-head { display:flex; justify-content:space-between; align-items:baseline; gap:6px; font-size:13px; }
.ladder-samples { display:flex; align-items:center; justify-content:space-around; gap:6px; min-height:32px; color:var(--ink); background:var(--bg); padding:6px; border-radius:8px; }

.surface-card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px; margin-top:14px; scroll-margin-top:74px; }
.surface-themes { display:grid; grid-template-columns:repeat(auto-fit,minmax(330px,1fr)); gap:10px; margin-top:10px; align-items:start; }
.surface-panel { min-width:0; }
.tp-head { display:flex; justify-content:space-between; align-items:center; font-size:11.5px; margin-bottom:8px; }
.tp-head strong { text-transform:uppercase; letter-spacing:.05em; font-size:11px; color:var(--accent); }
.mock-stage { overflow-x:auto; padding-bottom:4px; }
.mock-stage *, .mock-stage *::before, .mock-stage *::after { animation:none !important; transition:none !important; }
.mock-stage .drawer, .mock-stage .ctx-menu { position:static !important; transform:none !important; inset:auto !important; box-shadow:none !important; opacity:1 !important; visibility:visible !important; }
.mock-stage svg[data-jump] { cursor:pointer; outline:1px dashed transparent; outline-offset:2px; border-radius:3px; }
.mock-stage svg[data-jump]:hover { outline-color:var(--accent); background:rgba(90,162,230,.12); }
.stat-wrap { display:flex; flex-wrap:wrap; gap:4px; margin-top:8px; max-height:86px; overflow:auto; }
.stat-chip { font:10.5px ui-monospace, Consolas, monospace; background:rgba(127,127,150,.12); border:1px solid var(--line); border-radius:5px; padding:2px 5px; }
body[data-theme-focus="dark"] .surface-panel, body[data-theme-focus="light"] .surface-panel, body[data-theme-focus="brutal"] .surface-panel { display:none; }
body[data-theme-focus="dark"] .surface-panel[data-theme-panel="dark"], body[data-theme-focus="light"] .surface-panel[data-theme-panel="light"], body[data-theme-focus="brutal"] .surface-panel[data-theme-panel="brutal"] { display:block; }
body[data-theme-focus="dark"] .surface-themes, body[data-theme-focus="light"] .surface-themes, body[data-theme-focus="brutal"] .surface-themes { grid-template-columns:minmax(280px,520px); }

.pair-card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:12px 14px; margin-top:10px; }
.pair-grid { display:flex; flex-wrap:wrap; gap:14px; margin-top:10px; }
.pair-cell { background:rgba(127,127,150,.05); border:1px solid var(--line); border-radius:10px; padding:9px 11px; display:flex; flex-direction:column; gap:6px; min-width:170px; }
.pair-name { font:12px ui-monospace, Consolas, monospace; }
.pair-sizes { display:flex; align-items:center; gap:12px; color:var(--ink); }
.pair-size { display:flex; flex-direction:column; align-items:center; gap:3px; }
.px-lbl { font:10.5px ui-monospace, Consolas, monospace; color:var(--dim); }
.icon-box { display:inline-flex; align-items:center; justify-content:center; position:relative; }

.cat-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(355px,1fr)); gap:10px; margin-top:12px; }
.cat-card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:11px 12px; scroll-margin-top:74px; min-width:0; }
.cat-card:target { border-color:var(--accent); box-shadow:0 0 0 2px rgba(90,162,230,.35); }
.cat-card.hl-flash { border-color:var(--accent); box-shadow:0 0 0 3px rgba(90,162,230,.4); }
.cat-head { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; }
.cat-name { font:600 14px ui-monospace, Consolas, monospace; color:var(--ink); }
.cat-sub { font:11px ui-monospace, Consolas, monospace; color:var(--dim); margin-left:8px; }
.hash { text-decoration:none; margin-right:5px; opacity:.7; }
.flag-note { font-size:11.5px; color:var(--warn); background:rgba(224,160,58,.09); border:1px solid rgba(224,160,58,.25); border-radius:6px; padding:4px 7px; margin:4px 0 8px; }
.size-strip { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:3px; background:var(--cat-bg, var(--bg)); border-radius:9px; padding:7px 5px; margin:4px 0 6px; justify-content:space-between; }
.size-cell { background:none; border:1px solid transparent; border-radius:7px; color:var(--cat-ink, var(--text)); padding:5px 2px 4px; display:flex; flex-direction:column; align-items:center; gap:1px; cursor:pointer; min-width:0; font:inherit; }
.size-cell:hover { border-color:var(--accent); background:rgba(90,162,230,.08); }
.size-cell.has-fb { border-color:rgba(224,160,58,.7); }
.st-lbl { font:9.5px ui-monospace, Consolas, monospace; color:var(--dim); }
body[data-cat-bg="in"] .size-strip { --cat-bg: var(--bg-bubble-in); }
body[data-cat-bg="out"] .size-strip { --cat-bg: var(--bg-bubble-out); }
body[data-cat-bg="in"] .size-strip, body[data-cat-bg="out"] .size-strip { background:var(--cat-bg); }
body[data-cat-bg="in"] .size-cell, body[data-cat-bg="out"] .size-cell { color:var(--text); }
body[data-cat-ink="dim"] .size-cell { color:var(--text-dim); }
body[data-cat-ink="accent"] .size-cell { color:var(--accent-text); }
body.show-cross .icon-box { background-image:linear-gradient(to right, transparent calc(50% - .5px), rgba(224,80,80,.65) 50%, transparent calc(50% + .5px)), linear-gradient(to bottom, transparent calc(50% - .5px), rgba(224,80,80,.65) 50%, transparent calc(50% + .5px)); background-size:var(--sz,24px) var(--sz,24px); background-position:center; }
details.metrics { font-size:11.5px; margin:4px 0 6px; color:var(--dim); }
details.metrics summary { cursor:pointer; list-style:none; }
details.metrics summary::-webkit-details-marker { display:none; }
details.metrics summary::before { content:"▸ "; }
details.metrics[open] summary::before { content:"▾ "; }
details.metrics table { width:100%; border-collapse:collapse; margin-top:5px; font:11px ui-monospace, Consolas, monospace; }
details.metrics th, details.metrics td { text-align:left; padding:3px 5px; border-bottom:1px solid var(--line); color:var(--dim); }
.used-title { font-size:11px; color:var(--ink); margin-bottom:4px; font-weight:600; }
.used-title .muted { font-weight:400; font-size:10.5px; }
.usage-list { display:flex; flex-direction:column; gap:3px; }
.usage-chip { text-align:left; font:11px ui-monospace, Consolas, monospace; background:rgba(127,127,150,.08); color:var(--dim); border:1px solid transparent; border-radius:6px; padding:3px 6px; cursor:pointer; line-height:1.35; }
.usage-chip b { color:var(--ink); font-weight:600; }
.usage-chip:hover { border-color:var(--accent); }

.fb-bar { position:fixed; left:0; right:0; bottom:0; z-index:60; background:rgba(24,24,32,.97); backdrop-filter:blur(10px); border-top:1px solid var(--line); padding:8px 3vw; display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; font-size:12.5px; }
.fb-bar-actions { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.fb-list-wrap { position:fixed; left:3vw; right:3vw; bottom:52px; max-height:42vh; overflow:auto; z-index:59; background:var(--panel); border:1px solid var(--line); border-radius:12px 12px 0 0; padding:10px 14px; box-shadow:0 -8px 30px rgba(0,0,0,.35); }
.fb-list-wrap[hidden], .fb-editor[hidden] { display:none; }
.fb-entry { display:flex; justify-content:space-between; gap:10px; align-items:flex-start; padding:7px 0; border-bottom:1px solid var(--line); font-size:12.5px; }
.fb-entry:last-child { border-bottom:0; }
.fb-entry-main { flex:1; min-width:0; }
.fb-entry-tags { color:var(--accent); font-size:11.5px; }
.fb-entry-note { color:var(--ink); margin-top:2px; white-space:pre-wrap; }
.fb-entry-meta { color:var(--dim); font:11px ui-monospace, Consolas, monospace; }
.fb-entry-btns { display:flex; gap:5px; flex:none; }

.fb-editor { position:fixed; right:3vw; bottom:56px; width:min(460px,94vw); z-index:70; background:var(--panel); border:1px solid var(--accent); border-radius:12px; padding:14px; box-shadow:0 14px 40px rgba(0,0,0,.5); }
.fb-editor h3 { font-size:15px; margin-bottom:6px; }
.fb-target-line { font:12px ui-monospace, Consolas, monospace; color:var(--accent); margin-bottom:8px; word-break:break-word; }
.fb-editor label { display:block; font-size:12px; color:var(--dim); margin:8px 0 4px; }
.fb-editor input[type="text"], .fb-editor select, .fb-editor textarea { width:100%; background:var(--panel-2); color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:6px 8px; font:inherit; font-size:12.5px; }
.fb-editor textarea { resize:vertical; }
.fb-presets { display:flex; flex-wrap:wrap; gap:5px; margin:6px 0; }
.fb-preset { border:1px solid var(--line); background:var(--panel-2); color:var(--dim); border-radius:999px; font-size:11.5px; padding:4px 10px; cursor:pointer; font:inherit; }
.fb-preset.active { background:rgba(90,162,230,.2); border-color:var(--accent); color:var(--ink); }
.fb-editor-row { display:flex; justify-content:space-between; gap:8px; margin-top:10px; align-items:center; }
.fb-editor-btns { display:flex; gap:6px; }
.fb-toast { position:fixed; top:70px; left:50%; transform:translateX(-50%); background:var(--accent); color:#10131a; font-weight:600; font-size:13px; padding:7px 14px; border-radius:999px; z-index:90; }
.fb-toast[hidden] { display:none; }
[hidden] { display:none !important; }
.cand-list { display:flex; flex-direction:column; gap:10px; margin-top:10px; }
.cand-row { display:grid; grid-template-columns:250px 1fr; gap:14px; border:1px solid var(--line); border-radius:10px; padding:11px 12px; background:rgba(127,127,150,.04); }
.cand-row.chosen { border-color:var(--accent); box-shadow:0 0 0 2px rgba(90,162,230,.28); }
.cand-title { font-size:13.5px; color:var(--ink); }
.cand-stage { display:flex; flex-wrap:wrap; gap:10px; align-items:stretch; }
.cand-theme-box { padding:7px 10px !important; border-radius:8px; }
.q-bar { display:flex; background:var(--bg-sidebar); border:1px solid var(--border); border-radius:8px; }
.q-bb { width:44px; height:40px; display:grid; place-items:center; color:var(--text); }
.q-bb.active { color:var(--accent-text); }
.q-sizes { display:flex; align-items:center; gap:13px; }
.q-ctx { display:flex; align-items:center; gap:10px; color:var(--text); font-size:13.5px; }
@media (max-width:600px) { .cat-grid { grid-template-columns:1fr; } body { padding:20px 3vw 120px !important; } }
`;

const CLIENT_JS = String.raw`
(function () {
  var STORAGE_KEY = 'velta-icon-review-feedback-v1';
  var PAGE_URL = location.origin && location.origin !== 'null' ? location.origin + location.pathname : 'https://velta.cc/design/icons/';
  var entries = [];
  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(saved)) entries = saved.filter(function (e) { return e && e.id; });
  } catch (e) {}

  var current = null; // { fbIcon, fbSize, fbContext, fbDetail }
  var activePresets = [];
  var PRESETS = ['Too small', 'Too large', 'Too thin / faint', 'Too heavy', 'Blurry at 1x', 'Hard to recognize', 'Off-center', 'Wrong metaphor', 'Duplicate / merge', 'Looks good'];

  function persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(entries)); } catch (e) {}
  }
  function keyOf(o) { return [o.fbIcon, o.fbSize, o.fbContext, o.fbTheme || 'all'].join('|'); }
  function toast(msg) {
    var t = document.getElementById('fb-toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 2200);
  }

  // Topbar controls
  document.querySelectorAll('[data-theme-btn]').forEach(function (b) {
    b.addEventListener('click', function () {
      document.body.dataset.themeFocus = b.dataset.themeBtn;
      document.body.dataset.catTheme = b.dataset.themeBtn === 'all' ? 'dark' : b.dataset.themeBtn;
      document.querySelectorAll('[data-theme-btn]').forEach(function (x) {
        var on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      var sel = document.getElementById('fb-theme');
      if (b.dataset.themeBtn !== 'all' && sel) sel.value = b.dataset.themeBtn;
    });
  });
  document.querySelectorAll('[data-bg-btn]').forEach(function (b) {
    b.addEventListener('click', function () {
      document.body.dataset.catBg = b.dataset.bgBtn;
      document.querySelectorAll('[data-bg-btn]').forEach(function (x) { x.classList.toggle('active', x === b); });
    });
  });
  document.querySelectorAll('[data-ink-btn]').forEach(function (b) {
    b.addEventListener('click', function () {
      document.body.dataset.catInk = b.dataset.inkBtn;
      document.querySelectorAll('[data-ink-btn]').forEach(function (x) { x.classList.toggle('active', x === b); });
    });
  });
  var cross = document.getElementById('cross-toggle');
  if (cross) cross.addEventListener('change', function () { document.body.classList.toggle('show-cross', cross.checked); });

  var search = document.getElementById('icon-search');
  function runFilter() {
    var q = (search.value || '').trim().toLowerCase();
    var shown = 0;
    document.querySelectorAll('.cat-card').forEach(function (c) {
      var ok = !q || c.dataset.catText.indexOf(q) !== -1;
      c.hidden = !ok; if (ok) shown++;
    });
    document.querySelectorAll('.pair-card').forEach(function (c) {
      c.hidden = !!q && c.dataset.pairText.indexOf(q) === -1;
    });
    document.querySelectorAll('.surface-card').forEach(function (c) {
      c.hidden = !!q && q.length > 2 && c.textContent.toLowerCase().indexOf(q) === -1;
    });
    document.getElementById('search-count').textContent = q ? shown + ' glyphs' : '';
  }
  search.addEventListener('input', runFilter);

  // Click icons in mockups -> jump to catalog card and flash it
  document.querySelectorAll('.mock-stage svg[data-jump]').forEach(function (s) {
    s.style.cursor = 'pointer';
    var key = s.getAttribute('data-k') || ('mark-' + s.getAttribute('data-mark'));
    var card = document.getElementById('icon-' + key);
    if (!card) return;
    s.setAttribute('title', 'Review icon: ' + key);
    s.addEventListener('click', function () {
      if (search.value) { search.value = ''; runFilter(); }
      card.hidden = false;
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('hl-flash');
      setTimeout(function () { card.classList.remove('hl-flash'); }, 1800);
    });
  });

  // Feedback editor
  var editor = document.getElementById('fb-editor');
  var presetWrap = document.getElementById('fb-presets');
  PRESETS.forEach(function (p) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'fb-preset'; b.textContent = p;
    b.addEventListener('click', function () {
      var i = activePresets.indexOf(p);
      if (i === -1) activePresets.push(p); else activePresets.splice(i, 1);
      b.classList.toggle('active', i === -1);
    });
    presetWrap.appendChild(b);
  });

  function openEditor(data, presetTheme) {
    current = data;
    var theme = presetTheme || document.body.dataset.themeFocus || 'all';
    document.getElementById('fb-icon-label').textContent = data.fbIcon + ' — ' + data.fbContext;
    document.getElementById('fb-size').value = data.fbSize;
    document.getElementById('fb-theme').value = ['all', 'dark', 'light', 'brutal'].indexOf(theme) >= 0 ? theme : 'all';
    document.getElementById('fb-note').value = '';
    activePresets = [];
    Array.prototype.forEach.call(presetWrap.children, function (b) { b.classList.remove('active'); });

    // Prefill if an entry already exists with same icon/size/context
    var existing = entries.find(function (e) {
      return e.fbIcon === data.fbIcon && e.fbSize === data.fbSize && e.fbContext === data.fbContext && (e.fbTheme === document.getElementById('fb-theme').value);
    });
    if (existing) fillForm(existing);
    document.getElementById('fb-detail').textContent = data.fbDetail || '';
    editor.hidden = false;
    setTimeout(function () { document.getElementById('fb-note').focus(); }, 30);
  }
  function fillForm(e) {
    document.getElementById('fb-size').value = e.fbSize;
    document.getElementById('fb-theme').value = e.fbTheme || 'all';
    document.getElementById('fb-note').value = e.note || '';
    activePresets = (e.tags || []).slice();
    Array.prototype.forEach.call(presetWrap.children, function (b) {
      b.classList.toggle('active', activePresets.indexOf(b.textContent) !== -1);
    });
  }
  document.getElementById('fb-theme').addEventListener('change', function () {
    if (!current) return;
    var t = document.getElementById('fb-theme').value;
    var existing = entries.find(function (e) {
      return e.fbIcon === current.fbIcon && e.fbContext === current.fbContext && e.fbTheme === t && e.fbSize === document.getElementById('fb-size').value;
    });
    if (existing) fillForm(existing);
  });

  document.querySelectorAll('.fb-cell, .fb-usage, .fb-open').forEach(function (el) {
    el.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openEditor({ fbIcon: el.dataset.fbIcon, fbSize: el.dataset.fbSize, fbContext: el.dataset.fbContext, fbDetail: el.dataset.fbDetail || '' }, el.dataset.fbTheme);
    });
  });
  document.getElementById('fb-close').addEventListener('click', function () { editor.hidden = true; });
  document.getElementById('fb-save').addEventListener('click', function () {
    if (!current) return;
    var e = {
      id: Math.random().toString(36).slice(2, 10),
      fbIcon: current.fbIcon,
      fbSize: document.getElementById('fb-size').value.trim() || 'all sizes',
      fbTheme: document.getElementById('fb-theme').value,
      fbContext: current.fbContext,
      fbDetail: current.fbDetail || '',
      tags: activePresets.slice(),
      note: document.getElementById('fb-note').value.trim(),
      ts: new Date().toISOString(),
    };
    if (!e.tags.length && !e.note) { toast('Pick a tag or write a note first'); return; }
    // Replace same icon+size+context+theme to keep one opinion per slot, or append if different context
    var k = keyOf(e);
    var idx = entries.findIndex(function (x) { return keyOf(x) === k; });
    if (idx >= 0) { e.id = entries[idx].id; entries[idx] = e; } else entries.push(e);
    persist();
    editor.hidden = true;
    renderTray();
    toast('Saved feedback on ' + e.fbIcon);
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') editor.hidden = true;
  });

  var listWrap = document.getElementById('fb-list-wrap');
  var listInner = document.getElementById('fb-list');
  function renderTray() {
    syncQpicks();
    document.getElementById('fb-count').textContent = String(entries.length);
    document.querySelectorAll('.size-cell.has-fb').forEach(function (c) { c.classList.remove('has-fb'); });
    entries.forEach(function (e) {
      document.querySelectorAll('.size-cell[data-fb-icon="' + CSS.escape(e.fbIcon) + '"]').forEach(function (c) {
        var px = parseInt(e.fbSize, 10);
        if (e.fbSize.indexOf('ladder') !== -1 && c.dataset.fbSize.indexOf(String(px) + 'px') === 0) c.classList.add('has-fb');
      });
    });
    listInner.innerHTML = '';
    if (!entries.length) {
      listInner.innerHTML = '<p class="muted" style="font-size:12.5px;margin:4px 0">No feedback yet. Click any size cell, usage chip, mockup icon (then + note) or comparison cell to add notes. Everything stays in this browser via localStorage until you copy or download it.</p>';
      return;
    }
    entries.slice().reverse().forEach(function (e) {
      var row = document.createElement('div'); row.className = 'fb-entry';
      var main = document.createElement('div'); main.className = 'fb-entry-main';
      var meta = document.createElement('div'); meta.className = 'fb-entry-meta';
      meta.textContent = e.fbIcon + ' · ' + e.fbSize + ' · ' + (e.fbTheme || 'all') + ' theme' + (e.fbContext ? ' · ' + e.fbContext : '');
      main.appendChild(meta);
      if (e.tags && e.tags.length) {
        var tags = document.createElement('div'); tags.className = 'fb-entry-tags';
        tags.textContent = e.tags.join(', ');
        main.appendChild(tags);
      }
      if (e.note) {
        var n = document.createElement('div'); n.className = 'fb-entry-note'; n.textContent = e.note;
        main.appendChild(n);
      }
      var btns = document.createElement('div'); btns.className = 'fb-entry-btns';
      var edit = document.createElement('button'); edit.type = 'button'; edit.className = 'mini-btn'; edit.textContent = 'Edit';
      edit.addEventListener('click', function () {
        current = { fbIcon: e.fbIcon, fbSize: e.fbSize, fbContext: e.fbContext, fbDetail: e.fbDetail || '' };
        openEditor(current, e.fbTheme);
        fillForm(e);
      });
      var del = document.createElement('button'); del.type = 'button'; del.className = 'mini-btn'; del.textContent = 'Delete';
      del.addEventListener('click', function () {
        entries = entries.filter(function (x) { return x.id !== e.id; });
        persist(); renderTray();
      });
      btns.appendChild(edit); btns.appendChild(del);
      row.appendChild(main); row.appendChild(btns);
      listInner.appendChild(row);
    });
  }

  function syncQpicks() {
    document.querySelectorAll('.cand-row[data-qcand-id]').forEach(function (row) {
      var id = row.dataset.qcandId;
      var on = entries.some(function (e) { return e.fbContext === 'qr icon candidates' && e.tags && e.tags.indexOf('Chosen candidate') !== -1 && e.fbSize === 'candidate ' + id; });
      row.classList.toggle('chosen', on);
    });
  }
  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest && ev.target.closest('.q-pick');
    if (!btn) return;
    var id = btn.dataset.qpick;
    entries = entries.filter(function (e) { return !(e.fbContext === 'qr icon candidates' && e.tags && e.tags.indexOf('Chosen candidate') !== -1); });
    entries.push({ id: Math.random().toString(36).slice(2, 10), fbIcon: 'qr', fbSize: 'candidate ' + id, fbTheme: 'all', fbContext: 'qr icon candidates', fbDetail: 'User clicked Choose on qr candidate ' + id, tags: ['Chosen candidate'], note: 'Choose qr candidate ' + id, ts: new Date().toISOString() });
    persist(); renderTray();
    toast('Selected qr candidate ' + id + ' — click Copy Markdown in bottom bar');
  });

  document.getElementById('fb-toggle-list').addEventListener('click', function () { listWrap.hidden = !listWrap.hidden; renderTray(); });
  document.getElementById('fb-close-list').addEventListener('click', function () { listWrap.hidden = true; });

  function buildMarkdown() {
    var lines = [];
    lines.push('## Icon review feedback');
    lines.push('');
    lines.push('- Source: app/js/icons.js @ ICON_COMMIT, app/css/main.css @ CSS_COMMIT, app vAPP_VERSION');
    lines.push('- Page: ' + PAGE_URL + ' · devicePixelRatio: ' + window.devicePixelRatio + ' · viewport: ' + window.innerWidth + 'x' + window.innerHeight);
    lines.push('- Items: ' + entries.length);
    lines.push('');
    if (!entries.length) lines.push('(no entries)');
    entries.forEach(function (e) {
      var parts = [];
      parts.push(e.fbSize + ', ' + (e.fbTheme === 'all' ? 'all themes' : e.fbTheme + ' theme'));
      if (e.fbContext) parts.push('context: ' + e.fbContext);
      var line = '- **' + e.fbIcon + '** (' + parts.join('; ') + ')';
      if (e.tags && e.tags.length) line += ' — [' + e.tags.join(', ') + ']';
      if (e.note) line += ' ' + e.note.replace(/\n+/g, ' ');
      lines.push(line);
      if (e.fbDetail) lines.push('  - measured: ' + e.fbDetail);
    });
    return lines.join('\n');
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, function () { legacyCopy(text, okMsg); });
    } else legacyCopy(text, okMsg);
  }
  function legacyCopy(text, okMsg) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px';
    document.body.appendChild(ta); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    if (ok) toast(okMsg);
    else { window.prompt('Copy the feedback text below (Ctrl+C / Cmd+C):', text); }
  }
  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  document.getElementById('fb-copy-md').addEventListener('click', function () {
    if (!entries.length) { toast('Nothing to copy yet — add feedback first'); return; }
    copyText(buildMarkdown(), 'Copied ' + entries.length + ' feedback item(s) as Markdown — paste in chat or an issue');
  });
  document.getElementById('fb-dl-md').addEventListener('click', function () {
    download('velta-icon-feedback.md', buildMarkdown(), 'text/markdown;charset=utf-8');
  });
  document.getElementById('fb-dl-json').addEventListener('click', function () {
    download('velta-icon-feedback.json', JSON.stringify({ source: { icons: 'ICON_COMMIT', css: 'CSS_COMMIT', version: 'APP_VERSION' }, url: PAGE_URL, dpr: window.devicePixelRatio, items: entries }, null, 2), 'application/json');
  });
  document.getElementById('fb-clear').addEventListener('click', function () {
    if (!entries.length) return;
    if (confirm('Delete all ' + entries.length + ' saved feedback entries from this browser? Download or copy them first if needed.')) {
      entries = []; persist(); renderTray(); toast('Cleared saved feedback');
    }
  });

  renderTray();
  syncQpicks();
})();
`;

const clientJs = CLIENT_JS.replace(/ICON_COMMIT/g, iconCommit).replace(/CSS_COMMIT/g, cssCommit).replace(/APP_VERSION/g, appVersion);

const catThemeVarsCss = THEMES.map(t => {
  const lines = Object.entries(tokensByTheme[t]).map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return `body[data-cat-theme="${t}"] {\n${lines}\n}`;
}).join("\n");

const fullPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<title>Velta Design System — icon sheet &amp; size review</title>
<style>
${scopedCss}
</style>
<style>
:root {
${Object.entries(tokensByTheme.dark).map(([k, v]) => `  ${k}: ${v};`).join("\n")}
}
${catThemeVarsCss}
${themeVarsCss}
</style>
<style>
${PAGE_CSS}
</style>
</head>
<body data-theme-focus="all" data-cat-theme="dark" data-cat-bg="panel" data-cat-ink="text">
<p class="crumbs"><a href="/design/">← Design system</a> · <a href="/design/components/">Component preview</a> · <a href="/design/maintenance.html">Maintenance</a></p>
<h1>Icon sheet — real sizes, themes and feedback</h1>
<p class="sub">Generated from <span class="mono">app/js/icons.js</span> @ <span class="mono">${iconCommit}</span> and <span class="mono">app/css/main.css</span> @ <span class="mono">${cssCommit}</span> (app v${appVersion}, ${buildDate}). KMP icons are generated from the same <span class="mono">P</span> map (<span class="mono">VeltaIcons.kt</span>), so glyph geometry here applies to both web and KMP. Real mockups below use app classes and full main.css rules, measured in headless Chromium at DPR 1. Regenerate on the website branch: <span class="mono">node tools/gen-icon-sheet.mjs /path/to/master</span>.</p>
<div class="jump-banner">Feedback: click any <b>size cell</b>, <b>measured usage chip</b>, or <b>mockup icon → + note</b> to tag and annotate. Entries save in this browser (localStorage) until you click <b>Copy Markdown</b> in the bottom bar — paste that report back in chat (it includes your DPR and viewport). Compare at 100% browser zoom for true 1× stroke weight. Brand marks are prefixed ★ in measured chips.</div>

<div class="topbar">
  <input id="icon-search" type="search" autocomplete="off" placeholder="Filter glyphs (e.g. tick, download, bell)…" aria-label="Filter icons">
  <span class="muted small" id="search-count"></span>
  <span class="ctrl-group" role="group" aria-label="Context panel theme filter">Mockups:
    <button type="button" class="btn active" data-theme-btn="all" aria-pressed="true">All 3</button>
    <button type="button" class="btn" data-theme-btn="dark" aria-pressed="false">Dark</button>
    <button type="button" class="btn" data-theme-btn="light" aria-pressed="false">Light</button>
    <button type="button" class="btn" data-theme-btn="brutal" aria-pressed="false">Brutal</button>
  </span>
  <span class="ctrl-group" role="group" aria-label="Catalog preview background">Grid bg:
    <button type="button" class="btn active" data-bg-btn="panel">Surface</button>
    <button type="button" class="btn" data-bg-btn="in">Bubble in</button>
    <button type="button" class="btn" data-bg-btn="out">Bubble out</button>
  </span>
  <span class="ctrl-group" role="group" aria-label="Catalog icon ink">Ink:
    <button type="button" class="btn active" data-ink-btn="text">Text</button>
    <button type="button" class="btn" data-ink-btn="dim">Dim</button>
    <button type="button" class="btn" data-ink-btn="accent">Accent</button>
  </span>
  <label class="check-lbl"><input type="checkbox" id="cross-toggle"> center crosshair</label>
</div>
<p class="toc-links" style="margin-top:10px"><a href="#qr-candidates"><b>qr alternatives</b></a> · <a href="#ladder">Size ladder</a> · <a href="#surfaces">In-context surfaces (${CONTEXTS.length})</a> · <a href="#pairs">Duplicates &amp; brand comparisons (${PAIRS.length})</a> · <a href="#catalog">All glyphs (${ladderItems.length})</a></p>

<h2 id="ladder">Icon size ladder — <code>--ico-1</code>…<code>--ico-5</code></h2>
<p class="muted note-p">House style: 24×24 viewBox, fill none, stroke currentColor, stroke-width 2, round caps + joins (<code>icons.js:7</code>). Because stroke scales with the viewBox, most ladder steps land on fractional CSS pixels at 1× DPR (1.17px at 14px, 1.83px at 22px). main.css has ${iconCssRules.length} icon <code>svg</code> width rules: ${tokRules} use <code>--ico</code> tokens and ${rawRules} use raw values (including 9px admin shield, 15px, 18px, 28px, non-square 20×19 dash badge and 17×12 tick box).</p>
<div class="ladder-grid">${ladderCards}</div>

${qrCandidatesHtml}

<h2 id="surfaces">In context — real app markup and main.css sizes</h2>
<p class="muted note-p">Each surface renders dark, light and brutal side by side with the same CSS selectors as the app. Stat chips under each mockup show measured <code>svg</code> box (W×H) and effective stroke (<code>s</code>, CSS px = viewBox scale × 2). Click any icon in a mockup to jump to its review card.</p>
${surfacesHtml}

<h2 id="pairs">Duplicates, near-duplicates &amp; brand comparisons</h2>
${pairsHtml}

<h2 id="catalog">All glyphs — size ladder, ink bounds and measured usage</h2>
<p class="muted note-p">Each size cell shows <b>size px</b> and <b>s = rendered stroke width</b> in px (<code>fill</code> = filled-only glyph; <code>ico1</code> = --ico token size on brand marks). Click a size cell to leave feedback for that exact size; amber outlines mark sizes that already have saved feedback in this browser. Use <b>Grid bg</b> and <b>Ink</b> in the sticky bar to check icons on incoming/outgoing bubble fills or in dim/accent ink.</p>
<div class="cat-grid">${catalogCards}</div>

<div class="fb-list-wrap" id="fb-list-wrap" hidden>
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px"><strong>Saved feedback (this browser)</strong><button type="button" class="mini-btn" id="fb-close-list">Close</button></div>
  <div id="fb-list"></div>
</div>

<aside class="fb-editor" id="fb-editor" hidden aria-label="Icon feedback editor">
  <h3>Add / edit feedback</h3>
  <div class="fb-target-line" id="fb-icon-label"></div>
  <label for="fb-size">Size or scope</label>
  <input type="text" id="fb-size">
  <label for="fb-theme">Theme</label>
  <select id="fb-theme"><option value="all">All themes</option><option value="dark">Dark</option><option value="light">Light</option><option value="brutal">Brutal</option></select>
  <label>Tags</label>
  <div class="fb-presets" id="fb-presets"></div>
  <label for="fb-note">Note (what feels off, suggestion, comparison…)</label>
  <textarea id="fb-note" rows="3" placeholder="e.g. Reads like a broken V at 14px; use brand mark or simpler loop outline"></textarea>
  <div class="small muted" id="fb-detail" style="margin-top:6px"></div>
  <div class="fb-editor-row">
    <span class="small muted">Saved in localStorage</span>
    <div class="fb-editor-btns"><button type="button" class="mini-btn" id="fb-close">Cancel</button><button type="button" class="btn active" id="fb-save">Save</button></div>
  </div>
</aside>

<div class="fb-bar">
  <div><strong>Icon feedback:</strong> <b id="fb-count">0</b> item(s) <span class="muted">— stored locally in your browser until exported</span></div>
  <div class="fb-bar-actions">
    <button type="button" class="mini-btn" id="fb-toggle-list">Review / edit</button>
    <button type="button" class="btn active" id="fb-copy-md">Copy Markdown</button>
    <button type="button" class="mini-btn" id="fb-dl-md">Download .md</button>
    <button type="button" class="mini-btn" id="fb-dl-json">Download JSON</button>
    <button type="button" class="mini-btn" id="fb-clear">Clear</button>
  </div>
</div>
<div class="fb-toast" id="fb-toast" hidden role="status" aria-live="polite"></div>

<script>
${clientJs}
</script>
</body>
</html>
`;

if (checkOnly) {
  if (!existsSync(outPath) || readFileSync(outPath, "utf8") !== fullPage) {
    console.error("design/icons/index.html is stale — run node tools/gen-icon-sheet.mjs <master>");
    process.exit(1);
  }
  console.log("icon sheet is up to date");
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, fullPage, "utf8");
  console.log(`wrote ${outPath} (${Math.round(fullPage.length / 1024)} KB): ${ladderItems.length} glyphs, ${CONTEXTS.length} contexts x ${THEMES.length} themes, ${Object.keys(usageByKey).length} icons with measured usages`);
}
