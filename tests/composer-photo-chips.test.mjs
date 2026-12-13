// The composer media strip: WebP/2k photo toggles (the #509 Settings keys,
// surfaced where the attachment is staged), Replace for every staged kind,
// and the crop modal filling the real modal box instead of a 420×320 cap.
// image-compress.js stays lazy (tests/lazy-modules gate), so chat-view owns
// the key literals — the first test here pins them equal.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const html = read("../app/index.html");
const cv = read("../app/js/chat-view.js");
const css = read("../app/css/main.css");

test("the strip's key literals are the ones image-compress.js owns", () => {
  const ic = read("../app/js/image-compress.js");
  const literal = (src, name) => src.match(new RegExp(`${name} = "([^"]+)"`))[1];
  assert.equal(literal(ic, "COMPRESS_KEY"), "velta-compress-photos");
  assert.equal(literal(ic, "RESIZE_KEY"), "velta-resize-photos");
  assert.match(cv, /webp: "velta-compress-photos", resize2k: "velta-resize-photos"/);
  // …and chat-view must not pull the module into the static boot graph.
  assert.doesNotMatch(cv, /^import .*image-compress\.js/m);
});

test("strip markup: WebP/2k chips sit with Crop/Replace, hidden by default", () => {
  const actions = html.match(/<div class="media-preview-actions">[\s\S]*?<\/div>/)[0];
  assert.match(actions, /id="btn-media-webp"[^>]*class="btn-text mp-toggle"[^>]*hidden/);
  assert.match(actions, /id="btn-media-2k"[^>]*class="btn-text mp-toggle"[^>]*hidden/);
  assert.match(actions, /aria-pressed="true"/);
  // The aria labels are the #509 Settings strings — already translated, the
  // i18n gate covers fr/ru parity for data-i18n-aria keys.
  assert.match(actions, /data-i18n-aria="Compress photos to save relay space"/);
  assert.match(actions, /data-i18n-aria="Resize photos to 2k"/);
});

test("chips toggle the #509 keys on the strip; pressed mirrors the send policy", () => {
  assert.match(cv, /\[\["btn-media-webp", PHOTO_KEYS\.webp\], \["btn-media-2k", PHOTO_KEYS\.resize2k\]\]/);
  // Settings convention: on = key unset, off = "0"; toggling "0" removes it.
  assert.match(cv, /localStorage\.getItem\(key\) === "0"\) localStorage\.removeItem\(key\);\s*else localStorage\.setItem\(key, "0"\)/);
  assert.match(cv, /webpChip\.hidden = k2Chip\.hidden = pm\.kind !== "image"/);
  assert.match(cv, /webpChip\.setAttribute\("aria-pressed", String\(photoSettingOn\(PHOTO_KEYS\.webp\)\)\)/);
  assert.match(cv, /k2Chip\.setAttribute\("aria-pressed", String\(photoSettingOn\(PHOTO_KEYS\.resize2k\)\)\)/);
  // The !pm branch hides the chips again.
  assert.match(cv, /webpChip\.hidden = true; k2Chip\.hidden = true/);
});

test("Replace reopens the picker for every staged kind (image, video, file)", () => {
  assert.match(cv, /btn-media-replace"\)\.addEventListener\("click", \(\) => \{\s*const pm = this\.pendingMedia;\s*if \(pm\) this\._sendAttachment\(pm\.kind\);/);
});

test("cropper fills the modal: measured fit, DPR-sharp backing, tokens", () => {
  assert.match(cv, /cropFitScale\(img\.naturalWidth, img\.naturalHeight, stage\.clientWidth, stage\.clientHeight\)/);
  assert.match(cv, /Math\.min\(2, window\.devicePixelRatio \|\| 1\)/);
  assert.doesNotMatch(cv, /420 \/ img\.naturalWidth/, "the hardcoded 420×320 cap is gone");
  assert.doesNotMatch(cv, /#0b0b10/, "no raw slab color in the cropper markup");
  // The old inline styles moved to token classes (Apply uses the audited pair).
  assert.match(cv, /class="btn-text btn-primary" data-apply/);
  assert.match(css, /\.crop-stage \{[^}]*flex: 1;/, "the stage fills the modal body");
  assert.match(css, /\.crop-stage \{[^}]*background: var\(--bg-hover\);/);
  assert.match(css, /\.mp-toggle\[aria-pressed="true"\] \{ background: var\(--accent\); color: var\(--on-accent\); \}/);
  assert.match(css, /\.crop-sel \{[^}]*border: 2px solid var\(--text\);/);
});

test("crop modal fills the window on desktop/tablet", () => {
  // openImageCropper tags the modal; ≥601px overrides the 33%-pane column.
  assert.match(cv, /modal\.classList\.add\("modal-crop"\)/);
  assert.match(css, /@media \(min-width: 601px\) \{[\s\S]*?\.modal\.modal-crop \{[^}]*width: var\(--vw\);/,
    "fullscreen width overrides the clamp(300px, 33vw, 420px) column");
  assert.match(css, /\.modal\.modal-crop \{[^}]*height: var\(--dvh\);/,
    "full height, not the list-bar-stopped task-modal height");
  assert.match(css, /\.modal\.modal-crop \.modal-body \{ flex: 1; \}/,
    "the stage gets every row under the head");
});

test("all four crop corners are draggable", () => {
  // The selection math is crop-geometry.js and is tested by behaviour in
  // tests/crop-geometry.test.mjs. Here only the wiring: the cropper uses it
  // for every corner, the move, the new selection and the tap guard.
  assert.match(cv, /import \{ CROP_CORNERS, CROP_MIN_SIZE, cropBoxBetween, cropCornerPoint, moveCropBox, resizeCropBox \} from "\.\/crop-geometry\.js";/);
  assert.match(cv, /CROP_CORNERS\.map\(c => `<div data-handle data-corner="\$\{c\}" class="crop-handle"><\/div>`\)/);
  // A handle carries its corner into the drag.
  assert.match(cv, /corner: h\.dataset\.corner/);
  assert.match(cv, /box = resizeCropBox\(drag\.orig, drag\.corner, p\.x, p\.y, canvas\.width, canvas\.height\);/);
  assert.match(cv, /box = moveCropBox\(drag\.orig, p\.x - drag\.sx, p\.y - drag\.sy, canvas\.width, canvas\.height\);/);
  assert.match(cv, /box = cropBoxBetween\(drag\.sx, drag\.sy, p\.x, p\.y, canvas\.width, canvas\.height\);/);
  assert.match(cv, /if \(box\.w < CROP_MIN_SIZE \|\| box\.h < CROP_MIN_SIZE\) box = drag\.orig;/);
  // drawSel positions every handle from its corner, not just the old
  // bottom-right one.
  assert.match(cv, /for \(const h of handles\) \{\s*const at = cropCornerPoint\(box, h\.dataset\.corner\);/);
  // The inline math is gone: one place decides what a drag does.
  assert.doesNotMatch(cv, /drag\.corner\.includes\("w"\)/);
  assert.doesNotMatch(cv, /box\.x = Math\.min\(Math\.max\(0, drag\.orig\.x/);
  // Diagonal cursor pairs.
  assert.match(css, /\.crop-handle\[data-corner="nw"\], \.crop-handle\[data-corner="se"\] \{ cursor: nwse-resize; \}/);
  assert.match(css, /\.crop-handle\[data-corner="ne"\], \.crop-handle\[data-corner="sw"\] \{ cursor: nesw-resize; \}/);
});

test("on touch a crop handle is a 44px target", () => {
  // The visible square stays 20px; a coarse pointer gets 12px more on every
  // side through the pseudo-element.
  assert.match(css, /\.crop-handle \{ position: absolute; width: 20px; height: 20px;/);
  const block = css.slice(css.indexOf("@media (pointer: coarse) {", css.indexOf(".crop-handle")));
  assert.match(block.slice(0, block.indexOf("\n}\n")), /\.crop-handle::after \{ content: ""; position: absolute; inset: -12px; \}/);
});

test("the strip explains WHY a photo sends as-is, at stage time", () => {
  assert.match(cv, /_photoSkipNote\(pm\) \{/);
  assert.match(cv, /sniffImage\(bytes\)/, "verdict from the bytes, like the send path");
  assert.match(cv, /createImageBitmap\(pm\.blob\)/, "dimensions decide the 2k verdict");
  // Computed during staging, joined into the route line, recomputed on a chip flip.
  assert.match(cv, /pm\.photoNote = await this\._photoSkipNote\(pm\)/);
  assert.match(cv, /pm\?\.photoNote \|\| ""/);
  assert.match(cv, /this\._photoSkipNote\(cur\)\.then/);
  // Every verdict string is a wired key (i18n gate covers fr/ru parity).
  for (const s of ["Animated — sends as is", "Unsupported format — sends as is", "Under 256 KB — sends as is", "Over 64 MB — sends as is", "Already within 2k — sends as is", "Has transparency — sends as is", "Lossless PNG — sends as is", "HEIC needs WebP on to resize — sends as is"]) {
    assert.match(cv, new RegExp(`t\\("${s}"\\)`));
  }
});

test("the sent filename matches the BYTES, not the picked name (#561)", () => {
  // The transcode wins the extension: photo.jpg transcoded → photo.webp on
  // both sides; a same-format 2k resample keeps its name.
  assert.match(cv, /filename = transcoded \? `\$\{base\}\.\$\{safeExt\}` : \(pm\.name \|\| stored\)/);
  assert.doesNotMatch(cv, /filename = pm\.name \|\| stored/, "the picked name must not mask a transcode");
  // The disk-stored name derives from the actual blob type (a JPEG resample
  // is no longer stored as .webp), and the Dash offer learns the new size.
  assert.match(cv, /const stored = `\$\{pm\.kind\}-\$\{Date\.now\(\)\}\.\$\{safeExt\}`/);
  assert.match(cv, /pm\.size = sendBlob\.size/);
});
