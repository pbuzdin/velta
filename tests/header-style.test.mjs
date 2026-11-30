import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
installFakeDocument();
const { headerStyle, HEADER_KEY } = await import("../app/js/components.js");

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const ui = readFileSync(new URL("../app/js/ui.js", import.meta.url), "utf8");

function mount(chat) {
  const bar = document.createElement("header");
  bar.className = "chat-head";
  bar.style.setProperty = (k, v) => { bar.style[k] = v; };
  bar.style.removeProperty = (k) => { delete bar.style[k]; };
  const head = new (customElements.get("velta-chat-head"))();
  bar.append(head);
  head.chat = chat;
  head.render();
  return bar;
}

const one = { id: 12, name: "Ada Byron", kind: "single", contactId: 2, avatarColor: "#c6853f" };

test("header style defaults to the opaque gradient", () => {
  localStorage.removeItem(HEADER_KEY);
  assert.equal(headerStyle(), "gradient");
  const bar = mount(one);
  assert.equal(bar.classList.contains("prism-bar"), true);
  assert.equal(bar.classList.contains("wash-bar"), false);
});

test("hue wash paints the bar and leaves the light-ink class off", () => {
  localStorage.setItem(HEADER_KEY, "wash");
  const bar = mount(one);
  assert.equal(bar.classList.contains("wash-bar"), true);
  assert.equal(bar.classList.contains("prism-bar"), false);
  assert.match(bar.style.getPropertyValue?.("--prism-h") || bar.style["--prism-h"], /^\d+$/);
  localStorage.setItem(HEADER_KEY, "off");
  const plain = mount(one);
  assert.equal(plain.classList.contains("wash-bar"), false);
  assert.equal(plain.classList.contains("prism-bar"), false);
  localStorage.removeItem(HEADER_KEY);
});

test("groups stay plain in every mode", () => {
  localStorage.setItem(HEADER_KEY, "wash");
  const bar = mount({ id: 13, name: "Weekend Crew", kind: "group", memberCount: 6 });
  assert.equal(bar.classList.contains("wash-bar"), false);
  assert.equal(bar.classList.contains("prism-bar"), false);
  localStorage.removeItem(HEADER_KEY);
});

test("wash is a 15% background layer and the drawer lists the three choices", () => {
  assert.match(css, /\.chat-head\.wash-bar \{[^}]*color-mix\(in srgb, hsl\(var\(--prism-h, 215\) 55% 46%\) 15%, transparent\)/s);
  assert.match(ui, /name="header-style"/);
  assert.match(ui, /Hue wash/);
  assert.match(ui, /velta-header-style/);
});
