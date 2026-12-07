import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

// Stub DOM: tests/helpers/fake-dom.mjs (only the surface ChatView touches).
installChatViewGlobals();
const { ChatView, voiceFileExt } = await import("../app/js/chat-view.js");
const { closeAllPopups, confirmModal, confirmDeleteMessagesModal, showModal } = await import("../app/js/ui.js");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const message = (id, chatId = 7) => ({ id, chatId, from: 1, text: `message ${id}`, ts: 1700000000000, viewtype: "text", fromContact: { name: "Me" } });
const page = (...messages) => ({ messages, hasMore: true });

function setup(t) {
  const node = installFakeDocument();
  const frames = installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async id => page(message(10, id)),
    markRead: async () => {},
  });
  let changed = 0, forwarded = 0, live = 0;
  const view = new ChatView(core, { onChatsChanged: () => changed++, onForward: () => forwarded++ });
  // Rendering/layout is not under test; all lifecycle, data and action methods are real.
  view._createScroller = function () { this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} }; };
  view.startLive = () => live++;
  const switchTo = id => {
    core.accountEpoch++;
    view.close();
    closeAllPopups();
    core.accountId = id;
    core.accountEpoch++;
  };
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, node, frames, switchTo, changed: () => changed, forwarded: () => forwarded, live: () => live };
}

for (const stage of ["getChat", "getMessages", "markRead"]) {
  test(`close during open's ${stage} cannot resurrect the view`, async t => {
    const { view, core, live, node } = setup(t);
    const pending = deferred(), entered = deferred();
    core[stage] = () => { entered.resolve(); return pending.promise; };
    const opening = view.open(7);
    await entered.promise;
    view.close();
    pending.resolve(stage === "getChat" ? { id: 7, kind: "single" } : stage === "getMessages" ? page(message(99)) : undefined);
    assert.equal(await opening, false);
    assert.equal(view.chat, null);
    assert.deepEqual(view.items, []);
    assert.equal(view.vs, null);
    assert.equal(node("composer-input").disabled, true);
    assert.equal(live(), 0);
  });
}

test("a chat switch keeps the open history until the next page arrives", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const kept = view.items.length;
  assert.ok(kept > 0);
  const pending = deferred(), entered = deferred();
  core.getMessages = () => { entered.resolve(view.items.length); return pending.promise; };
  const opening = view.open(8);
  assert.equal(await entered.promise, kept);
  assert.equal(view.chat.id, 7);
  pending.resolve(page(message(11, 8)));
  assert.equal(await opening, true);
  assert.equal(view.chat.id, 8);
  assert.ok(view.items.some(i => i.msg?.id === 11));

  const again = deferred(), started = deferred();
  core.getMessages = () => { started.resolve(); return again.promise; };
  const abandoned = view.open(9);
  await started.promise;
  view.close();
  again.resolve(page(message(12, 9)));
  assert.equal(await abandoned, false);
  assert.equal(view.chat, null);
  assert.deepEqual(view.items, []);
});

test("old open cannot replace a newer chat or reopen after an account round trip", async t => {
  const { view, core, switchTo } = setup(t);
  const pending = deferred();
  const getChat = core.getChat;
  core.getChat = () => pending.promise;
  const opening = view.open(7);
  switchTo("B");
  switchTo("A");
  core.getChat = getChat;
  assert.equal(await view.open(8), true);
  pending.resolve({ id: 7, kind: "single" });
  assert.equal(await opening, false);
  assert.equal(view.chat.id, 8);
});

test("same-account close and reopen invalidates old work without an epoch change", async t => {
  const { view, core, node, changed } = setup(t);
  await view.open(7);
  const pending = deferred();
  core.sendMessage = () => pending.promise;
  node("composer-input").value = "sending";
  const sending = view._send();
  const epoch = core.accountEpoch;
  view.close();
  await view.open(7);
  pending.resolve(message(99));
  await sending;
  assert.equal(core.accountEpoch, epoch);
  assert.deepEqual([...view.msgIndex.keys()], [10]);
  assert.equal(changed(), 0);

  const loading = deferred();
  const getChat = core.getChat;
  core.getChat = () => loading.promise;
  const opening = view.open(8);
  core.getChat = getChat;
  await view.open(7);
  loading.resolve({ id: 8, kind: "single" });
  assert.equal(await opening, false);
  assert.equal(view.chat.id, 7);
});

test("reload rejects same-ID results from another account and from A-B-A", async t => {
  const { view, core, switchTo } = setup(t);
  await view.open(7);
  const getMessages = core.getMessages;
  for (const target of ["B", "A"]) {
    const pending = deferred();
    core.getMessages = () => pending.promise;
    const loading = view.onMsgsChanged(7);
    switchTo(target);
    core.getMessages = getMessages;
    await view.open(7);
    pending.resolve(page(message(99)));
    await loading;
    assert.deepEqual([...view.msgIndex.keys()], [10]);
  }
  const pending = deferred();
  core.getMessages = () => pending.promise;
  const loading = view.onMsgsChanged(7);
  switchTo("B");
  switchTo("A");
  core.getMessages = getMessages;
  await view.open(7);
  pending.resolve(page(message(100)));
  await loading;
  assert.deepEqual([...view.msgIndex.keys()], [10]);
});

test("epoch alone invalidates async results and immediate actions", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  const pending = deferred();
  core.getMessages = () => pending.promise;
  const loading = view.onMsgsChanged(7);
  core.accountEpoch += 2;
  pending.resolve(page(message(99)));
  await loading;
  core.sendMessage = () => assert.fail("stale view sent a message");
  node("composer-input").value = "old account";
  await view._send();
  await view.onIncoming(7, message(100));
  view.onMsgsDeleted(7, [10]);
  assert.deepEqual([...view.msgIndex.keys()], [10]);
});

test("deletion filters indexed IDs without array membership scans (#740)", async t => {
  const { view } = setup(t);
  await view.open(7);
  const ids = [10];
  ids.filter = function (predicate, thisArg) {
    const filtered = Array.prototype.filter.call(this, predicate, thisArg);
    filtered.includes = () => assert.fail("deleted IDs must use Set.has()");
    return filtered;
  };
  view.onMsgsDeleted(7, ids);
  assert.equal(view.msgIndex.has(10), false);
  assert.equal(view.items.some(it => it.type === "msg" && it.msg.id === 10), false);
});

test("an older tail request cannot undo a newer tail", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  // Throttle off: this exercises the reload-ordering race between two
  // overlapping refetches, not burst coalescing.
  view.tailRefetchGapMs = 0;
  const older = deferred(), newer = deferred();
  core.getMessages = () => older.promise;
  const first = view.onMsgsChanged(7);
  core.getMessages = () => newer.promise;
  const second = view.onMsgsChanged(7);
  newer.resolve(page(message(10), message(11)));
  await second;
  older.resolve(page(message(10)));
  await first;
  assert.deepEqual([...view.msgIndex.keys()], [10, 11]);
});

for (const rejectOld of [false, true]) {
  test(`old pagination ${rejectOld ? "rejection" : "completion"} cannot clear the newer loading flag`, async t => {
    const { view, core, switchTo } = setup(t);
    await view.open(7);
    const getMessages = core.getMessages;
    const old = deferred(), next = deferred();
    core.getMessages = () => old.promise;
    const first = view._loadOlder();
    switchTo("B");
    core.getMessages = getMessages;
    await view.open(7);
    core.getMessages = () => next.promise;
    const second = view._loadOlder();
    if (rejectOld) old.reject(new Error("old request failed"));
    else old.resolve(page(message(1)));
    await first;
    assert.equal(view.loadingMore, true);
    assert.deepEqual([...view.msgIndex.keys()], [10]);
    next.resolve({ messages: [message(5)], hasMore: false });
    await second;
    assert.equal(view.loadingMore, false);
    assert.equal(view.hasMore, false);
    assert.deepEqual(view.items.filter(i => i.type === "msg").map(i => i.msg.id), [5, 10]);
  });
}

test("current pagination failure releases its loading flag", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  core.getMessages = async () => { throw new Error("offline"); };
  await view._loadOlder();
  assert.equal(view.loadingMore, false);
  assert.equal(view.hasMore, true);
});

test("draft text and reply belong to account plus chat, not the current core ID at close", async t => {
  const { view, core, node, switchTo } = setup(t);
  await view.open(7);
  node("composer-input").value = "A's draft";
  view._setReply(view.msgIndex.get(10));
  const replyA = view.replyTo;
  core.accountId = "B";
  core.accountEpoch++;
  view.close();
  view.close();
  core.accountEpoch++;
  await view.open(7);
  assert.equal(node("composer-input").value, "");
  assert.equal(view.replyTo, null);
  node("composer-input").value = "B's draft";
  await view.open(8);
  assert.equal(node("composer-input").value, "");
  await view.open(7);
  assert.equal(node("composer-input").value, "B's draft");
  switchTo("A");
  await view.open(7);
  assert.equal(node("composer-input").value, "A's draft");
  assert.equal(view.replyTo, replyA);
  assert.equal(node("reply-preview").hidden, false);
  node("composer-input").value = "";
  view.replyTo = null;
  view.close();
  await view.open(7);
  assert.equal(node("composer-input").value, "");
  assert.equal(view.replyTo, null);
});

test("voice file extension prefers m4a, then ogg, then webm", () => {
  assert.deepEqual(voiceFileExt(() => false), { mime: "", ext: "webm" });
  assert.deepEqual(voiceFileExt(t => t === "audio/mp4"), { mime: "audio/mp4", ext: "m4a" });
  assert.deepEqual(voiceFileExt(t => String(t).startsWith("audio/ogg")), { mime: "audio/ogg;codecs=opus", ext: "ogg" });
});

test("a pwa image send writes the blob into the wasm core", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const session = view._session;
  window.__TAURI__ = undefined;
  const writes = [];
  core.transport = { writeCoreFile: async (path, bytes) => { writes.push({ path, n: bytes.length }); } };
  let sent;
  core.sendMessage = async (_id, data) => { sent = data; return message(99); };
  const blob = new Blob([Uint8Array.from([9, 8, 7])], { type: "image/png" });
  view.pendingMedia = { kind: "image", blob, url: "blob:pending", corePath: null, name: "shot.png" };
  const orig = URL.revokeObjectURL;
  URL.revokeObjectURL = () => {};
  try {
    await view._sendPendingMedia(session);
  } finally {
    URL.revokeObjectURL = orig;
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].n, 3);
  assert.match(writes[0].path, /^\/uploads\/image-\d+\.png$/);
  assert.equal(sent.file, writes[0].path);
  assert.equal(sent.filename, "shot.png");
  assert.equal(sent.viewtype, "image");
});

test("a voice send includes the recording file", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const session = view._session;
  let sent;
  core.sendMessage = async (id, data) => { sent = { id, data }; return message(99); };
  window.__TAURI__ = { core: { invoke: async (command, args) => {
    if (command === "resolve_upload_path") return "/data/" + args.filename;
    if (command === "plugin:fs|write_file") return;
  } } };
  await view._sendVoiceFile(session, new Blob([Uint8Array.from([1, 2, 3])]), "m4a");
  assert.equal(sent.id, 7);
  assert.equal(sent.data.viewtype, "voice");
  assert.match(sent.data.file, /\/data\/voice-\d+\.m4a$/);
  assert.match(sent.data.filename, /^voice-\d+\.m4a$/);
  assert.ok(view.msgIndex.has(99));
});

test("voice without a recorder does not send an empty voice message", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  let sent = false;
  core.sendMessage = () => { sent = true; };
  await view._sendAttachment("voice");
  assert.equal(sent, false);
});

for (const voice of [false, true]) {
  test(`stale ${voice ? "voice" : "text"} send cannot append after A-B-A`, async t => {
    const { view, core, node, switchTo, changed } = setup(t);
    await view.open(7);
    const pending = deferred();
    core.sendMessage = (chatId, data) => {
      assert.equal(chatId, 7);
      if (!voice) assert.deepEqual(data, { text: "hello", quoteId: 10 });
      return pending.promise;
    };
    node("composer-input").value = "hello";
    view._setReply(view.msgIndex.get(10));
    const sending = voice ? view._sendAttachment("voice") : view._send();
    switchTo("B");
    switchTo("A");
    await view.open(7);
    pending.resolve(message(99));
    await sending;
    assert.deepEqual([...view.msgIndex.keys()], [10]);
    assert.equal(changed(), 0);
  });
}

for (const stage of ["picker", "copy", "send"]) {
  test(`switching during attachment ${stage} never retargets the file`, async t => {
    const { view, core, switchTo, changed } = setup(t);
    await view.open(7);
    const pending = deferred(), entered = deferred();
    const calls = [];
    window.__TAURI__ = { core: { invoke: async command => {
      if (command === "js_log") return;
      if (command === "encrypt_upload") return;
      calls.push(command);
      if (command === "plugin:dialog|open") {
        if (stage === "picker") { entered.resolve(); return pending.promise; }
        return "content://photo";
      }
      if (command === "plugin:fs|read_file" || command === "read_media_bytes") return [1, 2, 3]; // image bytes for the preview
      assert.equal(command, "resolve_content_uri");
      if (stage === "copy") { entered.resolve(); return pending.promise; }
      return "/data/photo.png";
    } } };
    core.sendMessage = (id, data) => {
      assert.equal(core.accountId, "A");
      assert.equal(id, 7);
      assert.equal(data.file, "/data/photo.png");
      calls.push("send");
      entered.resolve();
      return pending.promise;
    };
    let sending = view._sendAttachment("image");
    if (stage === "send") {
      // Since the inline attachment strip (e94d858) a picked image becomes
      // pending media above the composer (caption = composer text) and the
      // composer's Send dispatches it — no preview modal any more.
      await sending;
      assert.ok(view.pendingMedia, "picked image is pending in the composer strip");
      assert.equal(view.pendingMedia.corePath, "/data/photo.png");
      sending = view._send();
    }
    await entered.promise;
    switchTo("B");
    await view.open(7);
    pending.resolve(stage === "picker" ? "content://photo" : stage === "copy" ? "/data/photo.png" : message(99));
    await sending;
    assert.equal(calls.includes("send"), stage === "send");
    if (stage === "picker") assert.deepEqual(calls, ["plugin:dialog|open"]);
    assert.deepEqual([...view.msgIndex.keys()], [10]);
    assert.equal(changed(), 0);
  });
}

test("several gallery images send as separate messages, one stays in the strip", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.replyTo = { id: 10, text: "hi" };
  const sent = [];
  core.sendMessage = (_id, data) => {
    sent.push(data);
    return message(100 + sent.length);
  };
  const dialogs = [];
  window.__TAURI__ = { core: { invoke: async (command, args) => {
    if (command === "js_log") return;
    if (command === "plugin:dialog|open") {
      dialogs.push(args.options.multiple);
      return dialogs.length === 1 ? ["content://a", "content://b"] : ["content://one"];
    }
    if (command === "resolve_content_uri") return `/data/${args.filename}.jpg`;
    if (command === "plugin:fs|read_file" || command === "read_media_bytes") return [1, 2, 3];
    if (command === "encrypt_upload") return;
    throw new Error(command);
  } } };
  await view._sendAttachment("image");
  assert.deepEqual(dialogs, [true]);
  assert.equal(view.pendingMedia, null);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].viewtype, "image");
  assert.equal(sent[1].viewtype, "image");
  assert.equal(sent[0].quoteId, 10);
  assert.equal(sent[1].quoteId, null);
  assert.notEqual(sent[0].file, sent[1].file);
  await view._sendAttachment("image");
  assert.deepEqual(dialogs, [true, true]);
  assert.equal(view.pendingMedia?.corePath.startsWith("/data/"), true);
  assert.equal(sent.length, 2);
});

for (const stage of ["download", "message"]) {
  test(`stale media ${stage} completion cannot fetch or update the new account`, async t => {
    const { view, core, switchTo } = setup(t);
    await view.open(7);
    const pending = deferred(), entered = deferred();
    let fetched = 0;
    core.downloadFullMessage = () => {
      if (stage === "download") { entered.resolve(); return pending.promise; }
      return Promise.resolve();
    };
    core.getMessage = () => { fetched++; entered.resolve(); return pending.promise; };
    const downloading = view._downloadMedia(10);
    await entered.promise;
    switchTo("B");
    await view.open(7);
    pending.resolve({ ...message(10), text: "old download" });
    await downloading;
    assert.equal(fetched, stage === "message" ? 1 : 0);
    assert.equal(view.msgIndex.get(10).msg.text, "message 10");
  });
}

test("stale context and reaction callbacks cannot act on identical IDs", async t => {
  const { view, core, node, switchTo, forwarded } = setup(t);
  await view.open(7);
  core.starMessages = core.addReaction = core.deleteMessages = () => assert.fail("stale menu dispatched RPC");
  view._msgContextMenu(view.msgIndex.get(10), 20, 20);
  // Reaction chip buttons (the quick emoji, not the tray toggle) plus the
  // action chips all live in the one bar now.
  const actions = [...node("popups").querySelector(".ctx-menu").querySelectorAll("button")]
    .filter(b => !b.className.includes("msg-react-more") && !b.className.includes("msg-bar-more"));
  switchTo("B");
  await view.open(7);
  for (const action of actions) await action.fire("click");
  assert.equal(forwarded(), 0);
  assert.equal(view.replyTo, null);
  assert.equal(view.selection.size, 0);
  assert.equal(node("popups").children.length, 0);
});

test("delete confirmation is cancelled on switch; in-flight delete cannot clear new selection", async t => {
  const { view, core, node, switchTo, changed } = setup(t);
  await view.open(7);
  let deleted = 0;
  const pending = deferred(), entered = deferred();
  core.deleteMessages = () => { deleted++; entered.resolve(); return pending.promise; };
  const cancelled = view._delete([10]);
  switchTo("B");
  await cancelled;
  assert.equal(deleted, 0);
  await view.open(7);
  view.deleteUndoMs = 0; // the hold commits on the next tick; the test must not wait 10s
  const deleting = view._delete([10]);
  const button = node("popups").querySelectorAll("button").find(b => b.textContent === "Delete for me");
  await button.fire("click");
  await entered.promise;
  switchTo("A");
  await view.open(7);
  view.selection.add(10);
  pending.resolve();
  await deleting;
  assert.equal(deleted, 1);
  assert.equal(view.selection.has(10), true);
  assert.equal(changed(), 0);
});

test("switch after confirmation click but before its continuation prevents delete dispatch", async t => {
  const { view, core, node, switchTo } = setup(t);
  await view.open(7);
  core.deleteMessages = () => assert.fail("stale confirmation dispatched delete");
  const deleting = view._delete([10]);
  node("popups").querySelectorAll("button").find(b => b.textContent === "Delete for me").fire("click");
  switchTo("B");
  await deleting;
});

test("close cancels settling and queued outgoing scrolling cannot move a new view", async t => {
  const { view, node, frames } = setup(t);
  await view.open(7);
  const oldFrames = [...frames.values()];
  view.scrollEl.scrollTop = 600;
  await view.appendOutgoing(message(11));
  oldFrames.push(...frames.values());
  view.close();
  assert.equal(view._stopSettling, null);
  // Since read tracking (f3b84e7) stop() detaches the user-scroll listeners
  // in its deferred post-settle pass (450 ms without user scroll) — wait for
  // it, then require them gone before the next view attaches its own.
  await sleep(500); // ref'd: setup() unrefs the global setTimeout
  assert.equal(view.scrollEl.listeners.get("wheel").size, 0);
  // The settle listener is gone. The one that remains is the history swipe
  // (#35), bound once for the life of the view, not once per open.
  assert.equal(view.scrollEl.listeners.get("touchstart").size, 1);
  await view.open(8);
  node("history-scroll").scrollTop = 123;
  for (const frame of oldFrames) frame();
  assert.equal(node("history-scroll").scrollTop, 123);
  assert.notEqual(view._stopSettling, null);
});

test("modal dismissal settles confirmations and invokes onClose only once", async t => {
  const { node } = setup(t);
  const confirmation = confirmModal("Delete", "Sure?");
  closeAllPopups();
  assert.equal(await confirmation, false);
  const deletion = confirmDeleteMessagesModal(1, true);
  showModal({ title: "Replacement" });
  assert.equal(await deletion, null);
  closeAllPopups();
  const accepted = confirmModal("Delete", "Sure?");
  await node("popups").querySelectorAll("button").find(b => b.textContent === "Delete").fire("click");
  assert.equal(await accepted, true);
  let closed = 0;
  const modal = showModal({ title: "Owned", onClose: () => closed++ });
  closeAllPopups();
  modal.close();
  assert.equal(closed, 1);
  assert.equal(node("popups").children.length, 0);
});

test("a send finishing after an account switch cannot unarchive the new account's same-id chat", async t => {
  const { view, core, node, switchTo } = setup(t);
  core.getChat = async id => ({ id, kind: "single", unread: 0, encrypted: true, archived: true });
  await view.open(7);
  const pending = deferred();
  const flags = [];
  core.sendMessage = () => pending.promise;
  core.setChatFlags = async (id, f) => { flags.push([core.accountId, id, f]); };
  node("composer-input").value = "hello from A";
  const sending = view._send();
  switchTo("B");
  await view.open(7); // B's chat 7 is archived too
  pending.resolve(message(99));
  await sending;
  assert.deepEqual(flags, [], "A's late send must not touch B's chat flags");
  assert.equal(view.chat.archived, true);

  // Same account: writing from an archived chat still unarchives it (#13).
  core.sendMessage = async () => message(100);
  node("composer-input").value = "hello from B";
  await view._send();
  assert.deepEqual(flags, [["B", 7, { archived: false }]]);
  assert.equal(view.chat.archived, false);
});

// Issue #25: openChat already fetched the chat — the view must not fetch it
// again (getChat used to load the whole chat list, twice per open).
test("open(chatId, chat) uses the handed-over chat; open(chatId) or a mismatched chat fetches it", async t => {
  const { view, core } = setup(t);
  const fetched = [];
  core.getChat = async id => { fetched.push(id); return { id, kind: "single", unread: 0, encrypted: true }; };
  const given = { id: 7, kind: "group", unread: 0, encrypted: true };
  assert.equal(await view.open(7, given), true);
  assert.deepEqual(fetched, []);
  assert.equal(view.chat, given);
  assert.equal(await view.open(8), true);
  assert.deepEqual(fetched, [8]);
  assert.equal(await view.open(9, given), true, "a chat object for another id is not trusted");
  assert.deepEqual(fetched, [8, 9]);
  assert.equal(view.chat.id, 9);
});
