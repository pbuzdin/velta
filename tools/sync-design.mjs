#!/usr/bin/env node
// Refresh /design/ and /design/components/ on the website branch from a main
// repo checkout's generated fragments (docs/design-tokens.html and
// docs/design-components.html).
// Usage: node tools/sync-design.mjs /path/to/master-checkout
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const master = resolve(process.argv[2] || "../velta");
const readMaster = (p) => readFileSync(resolve(master, p), "utf8");
const tokensFrag = readMaster("docs/design-tokens.html");
const compFrag = readMaster("docs/design-components.html");

const stampMatch = tokensFrag.match(/Source: app\/css\/main\.css#([0-9a-f]+) · v([^\s]+)\./);
if (!stampMatch) throw new Error("unrecognized stamp in docs/design-tokens.html");
const [, cssHash, version] = stampMatch;
const cssCommit = execFileSync("git", ["-C", master, "log", "-1", "--format=%h", "--", "app/css/main.css"], { encoding: "utf8" }).trim();
const cssDate = execFileSync("git", ["-C", master, "log", "-1", "--format=%cs", "--", "app/css/main.css"], { encoding: "utf8" }).trim();

const inner = (frag, open, close) => {
  const a = frag.indexOf(open);
  const b = frag.indexOf(close, a + open.length);
  if (a < 0 || b < 0) throw new Error(`missing markers ${open} / ${close}`);
  return frag.slice(a + open.length, b).trim();
};

const panels = inner(tokensFrag, "<!-- GENERATED:START -->", "<!-- GENERATED:END -->");
const afterPanels = tokensFrag.slice(tokensFrag.indexOf("<!-- GENERATED:END -->"));
const legendTable = afterPanels.slice(afterPanels.indexOf('<p class="legend">'), afterPanels.indexOf("<!-- GENERATED-TABLE:END -->")).trim();
const compInner = inner(compFrag, "<!-- GENERATED:START -->", "<!-- GENERATED:END -->");

function spliceMarked(text, startMarker, endMarker, fallbackRange, replacement) {
  const a = text.indexOf(startMarker);
  const b = text.indexOf(endMarker, a + startMarker.length);
  const block = `${startMarker}\n${replacement}\n${endMarker}`;
  if (a >= 0 && b >= 0) return text.slice(0, a) + block + text.slice(b + endMarker.length);
  const [s, e] = fallbackRange(text);
  return text.slice(0, s) + block + text.slice(e);
}

const indexPath = "design/index.html";
let indexHtml = readFileSync(indexPath, "utf8");
const sectionHtml = `<section id="sec-colors">\n  <h2 id="colors">Colors</h2>\n  <div class="cols" data-tab="dark">\n${panels}\n  </div>\n\n${legendTable}\n</section>`;
indexHtml = spliceMarked(indexHtml, "<!-- GENERATED:TOKENS:START -->", "<!-- GENERATED:TOKENS:END -->", (t) => {
  const s = t.indexOf('<section id="sec-colors">');
  const e = t.indexOf("</section>", s) + "</section>".length;
  if (s < 0 || e <= s) throw new Error("sec-colors section not found in design/index.html");
  return [s, e];
}, sectionHtml);
indexHtml = indexHtml.replace(/<p class="sub">Generated token reference ·.*<\/p>/, () =>
  `<p class="sub">Generated token reference · built from <span class="mono">app/css/main.css</span> @ <span class="mono">${cssCommit}</span> · v${version} · ${cssDate} · regenerate with <span class="mono">node tools/gen-design-tokens.mjs</span> in the app repo, then <span class="mono">node tools/sync-design.mjs</span> here</p>`);
writeFileSync(indexPath, indexHtml);

const compPath = "design/components/index.html";
let compHtml = readFileSync(compPath, "utf8");
compHtml = spliceMarked(compHtml, "<!-- GENERATED:COMPONENTS:START -->", "<!-- GENERATED:COMPONENTS:END -->", (t) => {
  const s = t.indexOf("<style>\n.vc {");
  const scriptAt = t.indexOf("<script>", s);
  const e = t.lastIndexOf("</div>", scriptAt) + "</div>".length;
  if (s < 0 || e <= s) throw new Error("component style/stage block not found in design/components/index.html");
  return [s, e];
}, compInner);
compHtml = compHtml.replace(/<p class="sub">The controls Velta actually ships.*<\/p>/, () =>
  `<p class="sub">The controls Velta actually ships — styles extracted verbatim from <span class="mono">app/css/main.css</span> @ <span class="mono">${cssCommit}</span> (v${version}, ${cssDate}) and scoped to this stage, with the states forced side by side. Usage rules live in the <a href="/design/#components">component contracts</a>; the tokens behind them are on the <a href="/design/">reference page</a>.</p>`);
writeFileSync(compPath, compHtml);

console.log(`synced /design and /design/components from main.css @ ${cssCommit} (css #${cssHash}, v${version}, ${cssDate})`);
