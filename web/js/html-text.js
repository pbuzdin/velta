// Fixed-point HTML tag strip for plain-text extraction from server HTML
// (relay status banner, Lufi/Large-file server errors). Pure and DOM-free so
// node tests can exercise it.
//
// A single replace pass is incomplete: "<scr<script>ipt>..." loses the inner
// tag and the outer one survives. The loop strips until stable, so no tag
// survives — the result is TEXT for textContent sinks, never reinterpreted
// as HTML. Sinks that do interpret HTML must not use this; they must escape.
export function stripTagsToText(html, sep = "") {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    s = s.replace(/<[^>]*>/g, sep);
  } while (s !== prev);
  return sep === " " ? s.replace(/\s+/g, " ").trim() : s.trim();
}
