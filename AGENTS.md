# Velta website — Agent Guide (`website` branch)

## 1. What this branch is

This branch is the GitHub Pages source for **https://velta.cc** (custom domain
via `CNAME`, `.nojekyll`, cert managed by GitHub). It contains ONLY the
website — the application code lives on `master`. Hard rules for anything
shipped here:

- **Zero third parties.** Every asset is vendored and served from velta.cc
  itself: `css/velta.css` + `fonts/` (the design), `admin/elena.js`
  (@elenajs/core). The admin's styles are inline in `admin/index.html`.
  No CDNs, no external fonts. One scoped exception: the Cloudflare Web
  Analytics beacon (cookieless, no consent banner needed) measures site
  traffic only — disclosed in the footer. The Velta apps themselves carry
  no analytics or telemetry of any kind; the hero fact "Telemetry: None"
  describes the app.
- **No required JavaScript.** Every page is a complete `.html` document
  that renders fully without JS. The only page script is `js/site.js`
  (progressive enhancement: mirrors the news list onto the home page,
  updates `/version.txt`, `<velta-share>`, `<velta-news-pager>`, and the
  `.perf` "Expand table" dialog button) — optional.
  Theming is pure `prefers-color-scheme`; there is no theme UI by choice.
  The CMS under `admin/` is a tool, not a page.
- **Design provenance.** The look comes from a self-contained static
  scaffold (Grok app-builder output, 2026-10-18); the framework around it
  (React/Vite/Vercel/pglite) was discarded. The full original scaffold is
  kept untracked in `design/` (excluded via `.git/info/exclude`) — do not
  commit or deploy it. Tracked exceptions: `design/index.html` (token reference,
  https://velta.cc/design/), `design/components/index.html` (component preview,
  https://velta.cc/design/components/), `design/astryx/index.html`, and
  `design/icons/index.html` (icon size/look review sheet with browser-local
  feedback export, https://velta.cc/design/icons/), plus
  `design/maintenance.html` and `design/velta-design-system.svg`. Because
  `design/` is in `.git/info/exclude`, stage new pages there with `git add -f`.
  Regenerate `/design/icons/` from a master checkout with
  `node tools/gen-icon-sheet.mjs /path/to/master` (`--check` fails when stale);
  it reads `app/js/icons.js` and `app/css/main.css` and measures real DOM probes
  in Chromium (Playwright from master's `scripts/node_modules`, or Edge/Chrome).
  Token cards, pair table, and preview blocks on `/design/` and
  `/design/components/` are embedded from the main repo's generated
  `docs/design-tokens.html` and `docs/design-components.html`: refresh with
  `node tools/sync-design.mjs /path/to/master-checkout` after regenerating
  those on `master`.
- **Privacy sweep before every commit.** The private relay identifiers must
  never enter this (public) branch — run the identifier sweep described in
  the main repo's AGENTS (private relay host/IP/pattern list) and require
  zero hits. Note: the old Sveltia bundle once contained a minified variable
  whose name matched the private relay shorthand; Sveltia is gone, but
  re-check any vendored bundle.

Local checkout: `C:\Users\pave\Velta\velta-website` (separate worktree; the
main checkout stays on master). Shell cwd resets between Bash calls — use
`git -C <path>`.

## 2. Layout

```
index.html                       home: hero, product, features, privacy, platforms, download, news, help, support
about/developing/comparison.html secondary pages (.page)
core/ relay/                     public maps of the core quilt and the relay fork (.page)
404.html                         not-found page
news/                            news index + posts (release notes, guide)
_partials/                       nav.html, footer.html (chrome) + reusable blocks — source of truth
css/velta.css                    the design (tokens, light/dark, layout) + generic content layer at the end
fonts/                           self-hosted IBM Plex Sans + Newsreader (woff2)
js/site.js                       progressive enhancement: news mirror, version.txt, velta-share, news pager, .perf Expand table dialog
v-logo.svg beam-logo.svg favicon.svg
admin/                           elena.js (vendored), backend-github.js (host adapter), admin.js (the CMS), admin.test.mjs
cms/                             the CMS self-description: what it is + the four-operation backend contract
design/                          untracked Grok scaffold + tracked /design reference & component preview pages
tools/sync-design.mjs            embeds master docs/design-tokens.html + design-components.html into /design pages
version.txt                      latest released version (bare "1.4.78"), copied here by master release.yml
CNAME .nojekyll
```

## 2a. Download links and "Latest release"

- Download buttons use version-less URLs
  `https://github.com/pbuzdin/velta/releases/latest/download/Velta-{android-arm64.apk,windows-x64-setup.exe,macos-universal.dmg}`
  (stable-named copies uploaded by master `release.yml`); never put a version in them.
- "Latest release: vX.Y.Z" in `index.html` `#download` (`[data-latest-version]`) is static
  text so it never renders blank. After every release, master `release.yml` (job
  `website-version`) commits `version.txt` and rewrites that text on this branch.
  `js/site.js` also fetches same-origin `/version.txt` and updates the text (the GitHub
  `releases/latest/download/version.txt` has no CORS headers, so it is not fetched directly).
- Bump the `site.js?v=N` cache-buster on every page and in `admin/admin.js` when site.js changes.

## 3. The assembly model (read before editing)

The CMS (`admin/admin.js`) is an **assembler** that commits via the GitHub
Contents API. Source of truth is split:

- `_partials/nav.html` / `_partials/footer.html` — shared chrome. Nav links
  carry `data-nav="<key>"`; the assembler swaps the active page's key to
  `aria-current="page"` and strips the rest.
- `_partials/<name>.html` — reusable blocks, pulled into page bodies with
  `<!-- include:name -->` (§4).
- Each page's editable body sits between `<!-- CMS:START -->` /
  `<!-- CMS:END -->`. In the served file this section holds the EXPANDED
  form (includes resolved); in the CMS editor it shows the collapsed form
  (includes as one line).

Consequences:

- **Pages on disk are artifacts.** Saving a page or pressing "Rebuild pages
  from partials" in the CMS regenerates the whole document from partials +
  body. Hand edits to a page's chrome are overwritten by the next assembly —
  chrome belongs to the partials; edit those, then rebuild.
- `<title>`, meta description, the active nav key and the `<main>` class
  (`page` on secondary pages, `news` on the news index, none on home) are
  extracted from the existing page on assembly. To change them, hand-edit
  the page (git) — the CMS preserves but does not edit them.
- **Extensionless links do not work** on GitHub Pages (`/news/slug` 404s);
  always link `news/slug.html`.
- **Wide tables break mobile pages** (seen on `/cms/`, fixed at the content
  layer 2026-10-21): `main.page table` is `display: block; overflow-x: auto`,
  so an over-wide table scrolls in place instead of stretching the page —
  but a phone still has to pan it. Prefer lists for host/option comparisons;
  keep tables to short cells, and put long code paths in `<pre>` blocks.
- **Benchmark `.perf` tables** put `<table class="perf">` inside
  `<div class="perf-scroll" tabindex="0">` (shared rules live in `css/velta.css`,
  no per-post `<style>`). `js/site.js` injects an "Expand table" button on every
  `.perf-scroll` holding a `table.perf`: opens the live node in a full-viewport
  `<dialog>` with sticky column headers; Esc/Close restores it to its exact slot.
- **Navigation speed comes from Speculation Rules, not JS routing.** Every
  page head (and the assembler template) carries a
  `<script type="speculationrules">` block that prerenders same-site links
  on hover — Chromium navigations are effectively instant; Firefox/Safari
  ignore the block and navigate normally. Do not add pjax/ajax page
  swapping on top of it. `/web/` and `/admin/` are excluded from
  prerendering (PWA, CMS tool). Keep the block in the pages and the
  assembler template in sync.
- Assembly is one commit per file (the Contents API has no batch commit).
- Page `<head>` and head-only files: `404.html` also has body markers and is
  assembled like the rest.

### The CMS at a glance

`/admin/` — sign in with a GitHub PAT (Contents read/write; kept in
localStorage). Reads work signed-out. Four groups:

- **Pages** — the root pages. The editor is a live split: body text left,
  the page rendered with the real site CSS in a sandboxed iframe right
  (debounced while typing, includes expanded, follows the OS theme).
  "Hide/Show preview" toggles the split.
- **News** — `news/index.html` + the posts. "New post" (name, title, type,
  date, summary) creates `news/<name>.html` from the shared post template —
  breadcrumb, kicker, title, date, summary, `div.body`, aside, mirroring the
  existing posts — and inserts the index line at the top of
  `news/index.html` itself, so publishing is one step.
- **Media** — `assets/*`. The editor's "Upload image" button commits the
  file (images only, ≤10 MB, name sanitized and date-stamped) and inserts
  `<img src="/assets/…">` at the cursor. Listed under Media; deletable.
- **Blocks** — `_partials/*`, edited raw; create and delete included
  (nav/footer protected). After changing a block, "Rebuild pages from
  partials" re-applies it to every page.

News pagination (`admin/news-pages.js`, shared by the CMS, `tools/news-pages.mjs`
and the tests): archive pages `news/page-N/` are numbered from the OLDEST post,
10 per page. `/news/` shows the newest 10 + an "Older news" page list
(`data-pages="N"`). "New post" writes the post, prepends it to the newest page
(or creates page N+1 when page N has 10) and rewrites `/news/`. Archive pages
link only to older pages (`rel="prev"`) and `/news/`, so they never change once
a newer page exists. At view time `<velta-news-pager>` (js/site.js) fetches
/news/, reads `data-pages` and adds links to the newer pages + "Newer →"
(progressive enhancement; without JS only older links show). Canonical/prev/robots head tags survive save and rebuild
(`headExtraOf`). `tools/news-pages.mjs --init` was the one-time split.

Commit math: page save = 1 commit, post creation = 3 (the post, its archive page, /news/) — was 2 (the post + its index
line), full rebuild = one per page.

## 4. Include semantics

`<!-- include:name -->` in a body expands at save/rebuild to
`<!-- include:name -->…block content…<!-- /include:name -->`.
One regex with an optional group handles both a bare new directive and a
cached expansion; the editor collapses pairs back to the bare directive.
Unknown names are left as-is (an invisible HTML comment — safe no-op, so a
typo cannot corrupt a page). Deleting a block leaves pages with their last
expanded copy. Deleting `nav.html`/`footer.html` is refused by the CMS.

## 5. Verifying a change

```bash
node admin/admin.test.mjs          # assembler + include engine (mirror of admin.js helpers)
```

- `curl https://velta.cc/` after pushing — curl IS the no-JS test: content
  must be present in the served HTML, zero `<script>` tags on pages.
- `curl` each page for 200; `/nope.html` must return the styled 404.
- Admin smoke: `https://velta.cc/admin/` lists Pages + Blocks, opens a page
  in managed mode.

## 6. Gotchas

- **GitHub Pages serves `max-age: 600`.** After pushing `admin.js`, browsers
  (and the in-app browser) show the stale copy for up to 10 minutes.
  Bump the version query in `admin/index.html` (`admin.js?v=N`) when the
  script changes — that busts every cache deterministically. Module imports
  (`backend-github.js?v=N`) need their own bump when they change. Same for
  `site.js`: it is referenced as `/js/site.js?v=N` in every page's chrome
  and in the assembler template — bump N together everywhere on a change
  (a normal reload serves the old script from memory cache, which is how
  the 404 mirror first looked broken).
- **String replacements must use functions** (`raw.replace(re, () => …)`):
  a string replacement interprets `$&` and friends inside user HTML.
- **`_partials/` is publicly served** (a `.nojekyll` site does not hide
  underscore dirs). Accepted — it contains only markup.
- **Last-write-wins.** No draft/PR workflow; a stale PUT 409/422s and the
  CMS reopens the saved version. Assume one editor at a time. Device-local
  drafts are the exception: the editor body persists per path in
  localStorage, is restored on reopen, and is dropped on save and on a
  save conflict (the server version wins).
- **Pushes over SSH fail intermittently** ("access rights") — retry works.
- **Media lives in `assets/`**, uploaded via the CMS (base64 Contents-API
  PUT, one commit per image, ~10 MB practical cap). Reference as
  `<img src="/assets/name">`. Rasters over 1600 px are downscaled to WebP
  automatically on upload; SVG and GIF pass through untouched. Git stores
  every version forever either way.
- **All host access goes through `admin/backend-github.js`** — the
  four-operation contract documented at `/cms/`. Swap that module to run
  the CMS on another git host; nothing else in `admin.js` knows GitHub.
