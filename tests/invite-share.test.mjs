// Invite dialog (drawer "Invite friends"): Velta branding + native Share button.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canShareLink, shareLink } from "../app/js/qr-actions.js";
import fr from "../app/locales/fr.json" with { type: "json" };
import ru from "../app/locales/ru.json" with { type: "json" };

const ui = readFileSync(new URL("../app/js/ui.js", import.meta.url), "utf8");
const fn = ui.slice(ui.indexOf("export function showInvite("), ui.indexOf("async function showAbout"));

test("invite dialog says Velta, not Delta Chat (en/ru/fr)", () => {
  assert.doesNotMatch(fn, /Delta Chat/);
  for (const k of ["Invite to Velta", "Share invite link", "Chat with me on Velta", "Anyone scanning this code with Velta can reach you with verified end-to-end encryption."]) {
    assert.ok(fn.includes(`t("${k}")`), k);
    for (const [n, l] of [["ru", ru], ["fr", fr]]) assert.ok(l[k] && !/Delta Chat/.test(l[k]), `${n}: ${k}`);
  }
});

test("Share button only renders when a native share path exists", () => {
  assert.match(fn, /\$\{inviteCanShare\(\) \? `<button type="button" class="btn-text" data-share aria-label=/);
  assert.match(fn, /\$\{ICON\.share\}/);
  assert.equal(canShareLink({ ua: "Windows NT", hasInvoke: true, hasWebShare: false }), false, "desktop without Web Share: hidden");
  assert.equal(canShareLink({ ua: "Windows NT", hasInvoke: true, hasWebShare: true }), true);
  assert.equal(canShareLink({ ua: "Linux; Android 14", hasInvoke: true, hasWebShare: false }), true, "Android shell share_text");
});

test("shareLink sends the invite text + URL through the right path", async () => {
  const calls = [];
  await shareLink("https://i.delta.chat/#X", { ua: "Android", invoke: (c, a) => calls.push([c, a]), text: "Chat with me on Velta: https://i.delta.chat/#X", title: "T" });
  assert.deepEqual(calls, [["share_text", { text: "Chat with me on Velta: https://i.delta.chat/#X", title: "T" }]]);
  let got;
  await shareLink("https://i.delta.chat/#X", { ua: "Mac", webShare: o => { got = o; }, text: "Hi: https://i.delta.chat/#X", title: "T" });
  assert.deepEqual(got, { title: "T", text: "Hi: https://i.delta.chat/#X", url: "https://i.delta.chat/#X" });
});

test("group/channel invite dialog shares 'Join <name> on Velta'; helper toasts, no errToast in ui.js", () => {
  assert.match(fn, /group \? t\("Join \{name\} on Velta", \{ name: title \}\) : t\("Chat with me on Velta"\)/);
  const helper = ui.slice(ui.indexOf("export async function shareInviteLink("), ui.indexOf("export function showInvite("));
  assert.match(helper, /toast\(t\("Couldn't share the link: "\)/);
  assert.doesNotMatch(ui.replace(/\/\/.*$/gm, ""), /\berrToast\(/, "ui.js has no errToast");
  for (const k of ["Join {name} on Velta", "Chat with {name} on Velta"]) for (const l of [ru, fr]) assert.ok(l[k]?.includes("{name}") && l[k].includes("Velta"), k);
});

test("in-chat invite cards get a Share button only when sharing is available", async () => {
  const src = readFileSync(new URL("../app/js/invites.js", import.meta.url), "utf8");
  assert.match(src, /if \(!inviteCanShare\(\)\) return "";/);
  assert.match(src, /data-invite-share=/);
  assert.match(src, /shareInviteLink\(shareBtn\.getAttribute\("data-invite-share"\), shareBtn\.getAttribute\("data-share-text"\)\)/);
  assert.equal((src.match(/inviteShareBtn\(/g) || []).length, 3, "full + short cards");
});

test("Your QR code screen shares 'Chat with me on Velta: <link>'", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.ok(app.includes('text: `${t("Chat with me on Velta")}: ${inviteText}`'));
});

test("copy buttons beside Share carry the outline copy icon", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.ok(fn.includes('data-copy>${ICON.copy}<span>${escapeHtml(t("Copy invite link"))}</span>'));
  assert.ok(app.includes('data-copy-link disabled>${ICON.copy}<span>'));
  assert.ok(app.includes('data-share-link disabled>${ICON.share}<span>'));
});

test("create_qr_svg QRs carry the Velta logo, not the Delta Chat overlay", async () => {
  const { brandCoreQrSvg, VELTA_QR_LOGO } = await import("../app/js/qr-encode.js");
  const core = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect/><g transform="translate(48,48)"><path style="fill:#000000" d="M0,0h1v1h-1z" transform="scale(16)"/></g><g transform="translate(208,208) scale(2)"><path style="fill:#ffffff" d="m 24"/><g><path d="x"/></g></g></svg>';
  const out = brandCoreQrSvg(core);
  assert.ok(out.includes(VELTA_QR_LOGO) && out.endsWith("</svg>"));
  assert.doesNotMatch(out, /translate\(208,208\) scale\(2\)/);
  assert.ok(out.includes('transform="translate(48,48)"'), "QR modules untouched");
  assert.equal(brandCoreQrSvg("<svg>other</svg>"), "<svg>other</svg>");
  const rpc = readFileSync(new URL("../app/js/rpc-core.js", import.meta.url), "utf8");
  assert.ok(rpc.includes('brandCoreQrSvg(reencodeCoreQrSvg(await this._call("create_qr_svg", this.accountId, text), text))'));
});

test("core 2.70 create_qr_svg overlays (avatar, icon, none) become the Velta logo", async () => {
  const { brandCoreQrSvg, reencodeCoreQrSvg, VELTA_QR_LOGO } = await import("../app/js/qr-encode.js");
  const head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" xmlns:xlink="http://www.w3.org/1999/xlink"><rect x="0" y="0" width="512" height="512" style="fill:#ffffff"/><g transform="translate(48,48)"><path style="fill:#000000" d="M0,0h1v1h-1z" transform="scale(16)"/></g>';
  const overlays = [
    "", // Overlay::None (e.g. a local-chat ticket)
    '<g transform="translate(202.19,202.19) scale(5.38)"><g transform="translate(2,2)"><path fill="#ffffff" d="M5"/></g></g>', // proxy shield icon
    '<circle cx="256" cy="256" r="56.2" style="fill:#ffffff"/><circle cx="256" cy="256" r="47.2" style="fill:#aa3355"/><text y="277.48" x="256" text-anchor="middle" style="font-size:61px">A</text>', // letter avatar
    '<circle cx="256" cy="256" r="56.2" style="fill:#ffffff"/><defs><clipPath id="avatar-cut"><circle cx="256" cy="256" r="47.2"/></clipPath></defs><image x="208.8" y="208.8" clip-path="url(#avatar-cut)" xlink:href="data:image/jpeg;base64,AAAA"/>', // image avatar
  ];
  for (const o of overlays) {
    const out = brandCoreQrSvg(head + o + "</svg>");
    assert.ok(out.includes(VELTA_QR_LOGO) && out.endsWith("</svg>"), o);
    assert.ok(out.startsWith(head), "QR modules untouched");
    assert.doesNotMatch(out, /avatar-cut|<text|scale\(5\.38\)/);
    assert.equal(brandCoreQrSvg(out), out, "idempotent");
  }
  // The real core writer doubles spaces inside tags (tagger).
  const real = '<svg  xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" xmlns:xlink="http://www.w3.org/1999/xlink" ><rect  x="0" y="0" width="512" height="512" style="fill:#ffffff" /><g  transform="translate(48,48)" ><path  style="fill:#000000" d="M0,0h1v1h-1z" transform="scale(16.64)" /></g><g  transform="translate(202.19,202.19) scale(5.38)" ><g transform="translate(2,2)"><path fill="#ffffff" d="M5"/></g></g></svg>';
  const realOut = brandCoreQrSvg(real);
  assert.ok(realOut.includes(VELTA_QR_LOGO) && !realOut.includes("scale(5.38)"));
  // reencodeCoreQrSvg keeps the module path shape brandCoreQrSvg relies on.
  const re = reencodeCoreQrSvg(head + overlays[1] + "</svg>", "https://example.org/proxy");
  assert.ok(brandCoreQrSvg(re).includes(VELTA_QR_LOGO));
});

test("brandAnyQrSvg brands bare QRs at any viewBox and stays idempotent", async () => {
  const { brandAnyQrSvg, VELTA_QR_LOGO } = await import("../app/js/qr-encode.js");
  // A mock-core QR: square viewBox, no core logo group.
  const bare = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33"><rect width="33" height="33" fill="#fff"/><path transform="translate(4,4)" fill="#000" d="M0,0h1v1h-1z"/></svg>';
  const out = brandAnyQrSvg(bare);
  assert.ok(out.includes(VELTA_QR_LOGO), "plate injected");
  assert.ok(out.includes('transform="scale(0.064453125)"'), `scaled from the 512 design: ${out}`);
  assert.match(out, /<\/svg>$/);
  assert.equal(brandAnyQrSvg(out), out, "already-branded QR returned as-is");
  // Core-branded QRs still swap the Delta overlay (delegates to brandCoreQrSvg).
  const core = '<svg viewBox="0 0 512 512"><g transform="translate(208,208) scale(2)"><path d="x"/></g></svg>';
  assert.ok(brandAnyQrSvg(core).includes(VELTA_QR_LOGO));
  // Non-square / unparsable viewBox: never corrupt the svg.
  assert.equal(brandAnyQrSvg('<svg viewBox="0 0 33 44"></svg>'), '<svg viewBox="0 0 33 44"></svg>');
  assert.equal(brandAnyQrSvg("<svg></svg>"), "<svg></svg>");
  // The Loop invite modal runs every QR through it.
  const p2p = readFileSync(new URL("../app/js/p2p.js", import.meta.url), "utf8");
  assert.ok(p2p.includes("brandAnyQrSvg(svg)"));
});

test("QR container fills the dialog width and stays square", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const box = css.slice(css.indexOf(".qr-box {"), css.indexOf("}", css.indexOf(".qr-box {")));
  assert.match(box, /width: 100%; max-width: 520px; aspect-ratio: 1;/);
  assert.match(css, /\.qr-box svg \{ width: 100%; height: 100%; display: block; \}/);
  assert.doesNotMatch(css, /\.qr-box svg \{ width: 280px/);
});
