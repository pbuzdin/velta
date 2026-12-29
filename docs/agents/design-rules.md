# Design and visual rules (moved from root AGENTS §6.4)

Full original §6.4 text moved here on 2026-12-28 during the AGENTS budget
restructure. Root AGENTS §6.4 carries the condensed rules and checklist.

### 6.4 Visual design
- Token snapshot: `design/velta-design-system.html` + `.svg`. Header version
  matches APP_VERSION. 2px spacing grid; odd steps on the ladder are amber
  documented exceptions (bubble `7 10 6`, composer `13`, `btn-primary` `11`
  vertical, ±5 media bleed margins, micro `1`/`1.5`/`3` chips; pin-tray `9` is a
  radius exception, not padding) — do not snap them to even pixels. Paddings are
  guarded by `tests/padding-grid.test.mjs`: documented + micro values pass, known
  unlisted legacy entries sit in an exact grandfather list that must shrink when
  touched, and new off-grid paddings fail.
- **No pure black or pure white.** Opaque text and surface colors stay in the
  soft families: whites `#f2f2f5`/`#f4f4f4`, blacks `#0b0b10`–`#1c1c26`
  (`avatar.js` states the rule for fingerprint tiles; keep it everywhere).
  Exception: the opt-in "Pure black (AMOLED)" setting (`velta-amoled`, `html[data-theme=dark][data-amoled]`) sets only `--bg`/`--bg-chat` to #000; elevated surfaces stay grey; covered by the `amoled` theme in `scripts/e2e-contrast.mjs`.
- **WCAG AA contrast (≥ 4.5:1)** for every text/background pair. Measure with
  the WCAG relative-luminance formula and composite translucent layers over
  their real bubble color first — e.g. reply quotes sit on
  `--bg-reply` over `--bg-bubble-out`, not on a plain background. The
  `.msg-quote` palette block in `app/css/main.css` documents the current
  per-theme/per-side choices (5.2–7.0 : 1). Generic accent/dim tokens often
  fail on colored bubbles (accent on `--bg-bubble-out` measures 2.58 : 1), so
  always measure the actual combination. Bubble-internal `.btn-text`
  actions ("Show Full Message…", transfer Retry) are scoped per surface in
  main.css: `.msg-row.out` uses `--text-meta-out`, light incoming a darkened
  `#1a68b8`, brutal incoming `--accent-2` — raw accent fails on all three
  (3.0/2.85/1.67 plus 4.19 on brutal incoming). Keep new inline buttons on
  those scoped rules, not bare `.btn-text` inside a bubble.
- **Identity avatars (user contacts)** always render the color matrix as the
  background — never a solid color. The matrix uses equal-height rows
  (3 squares / 2 rects / 2 rects / 3 squares), deterministic per-fingerprint
  colors, and never places similar hues on neighboring cells (see
  `colorForCell` in `avatar.js`). The fingerprint glyph sits on a soft-black
  badge (`#1c1c1c`) in soft white (`#f4f4f4`); a contact's photo replaces the
  glyph as a rounded square padded inside the matrix with a thin dark ring.
  On a fine pointer with hover, a custom photo (`.velta-avatar-photo`) in the
  chat header and the profile sheet grows to fill the tile, matching message
  rows (#39). Group/channel avatars are exempt (solid color + photo/initials).


- **Contrast is a hard rule for every text (2026-10-20).** All text meets
  WCAG AA: **4.5:1** for normal text, **3:1** for large text (>= 24px, or
  >= 18.66px bold) and for meaningful icons and UI borders. It must hold in
  **dark, light and brutal**, on **incoming and outgoing bubbles**, and with
  **custom accents** (Chat appearance; test at least a dark, a mid and a
  light accent such as yellow `#f2e14c`). Accent-colored text uses
  `--accent-text` (UI) / `--accent-text-in` (inside bubbles); ink on accent
  fills is `--on-accent`; sender names go through `senderColorVars`
  (chat-view.js); a custom accent derives every one of them with
  `deriveAccent` (chat-appearance.js), which must keep them >= 4.5:1.
- **Tokens only in reworked areas.** Calls, the group call bar/app, Chat
  appearance, device info, settings export, multi-device note, message
  labels: colors come from custom properties; `var(--x, #hex)` fallbacks are
  banned app-wide (every token is defined). `tests/design-token-guard.test.mjs`
  enforces it; the 1:1 call screen uses the `--call-*` tokens.
- **UI change checklist** (before committing any UI change):
  1. Tokens, not raw colors/sizes; new tokens go into `:root`, light and
     brutal as needed, and into `design/velta-design-system.html` + `.svg`
     (restamp the header with APP_VERSION and the date).
  2. `node --test tests/**/*.test.mjs` (includes `bubble-label-contrast` and
     `design-token-guard`).
  3. `node scripts/e2e-contrast.mjs` (mock core; every theme × default,
     dark, mid and yellow accent; lists each offending element with its
     ratio; `--quick` = default + yellow, as in CI). Zero violations.
  4. `node scripts/e2e-narrow-overflow.mjs` after layout changes.
  5. Built-in webxdc apps (Beam, Circle) changed:
     `node scripts/e2e-xdc-contrast.mjs [--shots DIR]` (dark/light ×
     in Velta / not in Velta at 360px; also fails on horizontal overflow,
     a raw id in the text or a wrong velta.cc line). Zero violations.
- **Full contrast run takes ~20 min** (`--quick` alone is ~7 min, mostly
  waits). Give it that budget: a caller time limit kills the browser and
  the script then dies with "Target page, context or browser has been
  closed" — that is the timeout, not a real failure.
- **Webxdc design tokens.** A webxdc cannot load Velta's CSS, so each
  built-in app bundles `velta-tokens.css` (colors, radii, font size from
  main.css's dark `:root` and light blocks, light via
  `prefers-color-scheme`, plus a `--sp-*`/`--fs-*` scale), generated by
  `node tools/build-builtin-xdc.mjs` into `app/webxdc/{send-direct,group-call}/`.
  Never edit the copies; `design-token-guard` fails when one drifts from
  main.css or when the apps use raw colors/font sizes. The velta.cc line
  shows only without `webxdc.veltaCall`; never mention any other velta.cc
  host in the apps.
