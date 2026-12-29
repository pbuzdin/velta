import test from "node:test";
import assert from "node:assert/strict";

// Text-selection replies travel as "> fragment\n\nreply". With .msg-text's
// white-space: pre-wrap, the blank separator line used to render as an empty
// line right below the quote.
globalThis.HTMLElement = class {};
globalThis.customElements = { get() {}, define() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { addEventListener() {} };
const { renderMarkdown } = await import("../app/js/markdown.js");

test("fragment quote: the blank separator before the reply is not rendered", () => {
  assert.equal(renderMarkdown("> пока\n\nДо свидания!"), "<blockquote>пока</blockquote>До свидания!");
});

test("multi-line fragment quote keeps its inner line breaks, no trailing one", () => {
  assert.equal(renderMarkdown("> a\n> b\n\nreply"), "<blockquote>a\nb</blockquote>reply");
  assert.equal(renderMarkdown("> a\n> b\n>\n\nreply"), "<blockquote>a\nb</blockquote>reply");
  assert.equal(renderMarkdown("> \n> a\n\nreply"), "<blockquote>a</blockquote>reply");
});

test("intentional extra blank lines after a quote are kept", () => {
  assert.equal(renderMarkdown("> пока\n\n\nДо"), "<blockquote>пока</blockquote>\nДо");
});

test("other block spacing is unchanged", () => {
  assert.equal(renderMarkdown("text\n\n> q"), "text\n<blockquote>q</blockquote>");
  assert.equal(renderMarkdown("- a\n\ntext"), "<ul><li>a</li></ul>\ntext");
  assert.equal(renderMarkdown("a\n\nb"), "a\n\nb");
  assert.equal(renderMarkdown("> q\n\n- a"), "<blockquote>q</blockquote><ul><li>a</li></ul>");
});
