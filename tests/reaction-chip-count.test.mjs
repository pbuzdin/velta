import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { reactionChipsHtml } = await import("../app/js/chat-view.js");

const body = html => html.match(/data-react="[^"]*">([\s\S]*)<\/button>/)[1];

test("plain emoji chips show count only above 1, aria-label matches visible label", () => {
  const one = reactionChipsHtml([{ emoji: "👍", count: 1, mine: false }]);
  assert.equal(body(one), `<span class="reaction-chip-text">👍</span>`);
  assert.match(one, /aria-label="👍"/);

  const many = reactionChipsHtml([{ emoji: "👍", count: 3, mine: true }]);
  assert.equal(body(many), `<span class="reaction-chip-text">👍</span> 3`);
  assert.match(many, /class="reaction-chip mine"/);
  assert.match(many, /aria-label="👍 3/);
});

test("inline RFC 9078 noted chips show the note once and never a count number", () => {
  const emoji = "🔥\u00A0Love\u00A0it";
  for (const count of [1, 4]) {
    const html = reactionChipsHtml([{ emoji, count, mine: true, notes: [] }]);
    assert.match(html, /class="reaction-chip mine has-note"/);
    assert.equal(body(html), `<span class="reaction-chip-text">${emoji}</span>`);
    assert.doesNotMatch(body(html), /reaction-chip-note/);
    assert.match(html, /aria-label="🔥\u00A0Love\u00A0it, your reaction, tap to remove"/);
  }
});

test("legacy header-note chips hide count and do not duplicate inline note", () => {
  const html = reactionChipsHtml([{
    emoji: "🚀", count: 2, mine: false,
    notes: [{ contactId: 1, note: "Ship <it>", isFromSelf: false }, { contactId: 2, note: "Now", isFromSelf: false }],
  }]);
  assert.match(html, /reaction-chip has-note/);
  assert.equal(body(html), `<span class="reaction-chip-text">🚀</span> <span class="reaction-chip-note">Ship &lt;it&gt; +1</span>`);

  const mixed = reactionChipsHtml([{
    emoji: "🚀\u00A0Inline", count: 1, mine: true,
    notes: [{ contactId: 1, note: "Inline", isFromSelf: true }],
  }]);
  assert.equal(body(mixed), `<span class="reaction-chip-text">🚀\u00A0Inline</span>`);
});
