import test from "node:test";
import assert from "node:assert/strict";
import { CallManager } from "../app/js/calls.js";

// Hang-up during outgoing setup must cancel the attempt: late async results
// must never place a call, leave mic/camera tracks running, or overwrite the
// idle state after teardown.

class FakePC {
  constructor(cfg, iceGatheringState = "complete") {
    this.cfg = cfg;
    this.iceGatheringState = iceGatheringState;
    this.localDescription = { type: "offer", sdp: "offer-sdp" };
    this.listeners = new Map();
    this.closed = false;
  }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  completeIce() {
    this.iceGatheringState = "complete";
    for (const fn of this.listeners.get("icegatheringstatechange") || []) fn();
  }
  createDataChannel() { return { addEventListener() {}, close() {}, readyState: "connecting" }; }
  addTrack(track) { return { track }; }
  addTransceiver(k) { return { kind: k?.kind || k, sender: { track: null, async replaceTrack(t) { this.track = t; } } }; }
  getTransceivers() { return []; }
  getSenders() { return []; }
  async createOffer() { return { type: "offer", sdp: "offer-sdp" }; }
  async createAnswer() { return { type: "answer", sdp: "answer-sdp" }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) { this.remoteDescription = d; }
  close() { this.closed = true; }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeStream(kind = "audio") {
  const tracks = [{ kind, stopped: false, enabled: true, stop() { this.stopped = true; }, getSettings: () => ({ facingMode: "user" }) }];
  return {
    tracks,
    getAudioTracks: () => (kind === "audio" ? tracks : []),
    getVideoTracks: () => (kind === "video" ? tracks : []),
    getTracks: () => tracks.slice(),
    addTrack(t) { tracks.push(t); },
    removeTrack(t) { const i = tracks.indexOf(t); if (i >= 0) tracks.splice(i, 1); },
  };
}

const flushMicrotasks = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function harness(t, overrides = {}) {
  const calls = { placed: [], ended: [] };
  const core = new EventTarget();
  let nextId = 4321;
  core.placeOutgoingCall = async (chatId, info, hasVideo) => {
    const id = nextId++;
    calls.placed.push({ chatId, info, hasVideo, id });
    return id;
  };
  core.endCall = async (msgId) => { calls.ended.push(msgId); };
  core.iceServers = async () => {
    if (overrides.iceGate) await overrides.iceGate.promise;
    return [{ urls: ["stun:stun.example:3478"] }];
  };
  core.getChat = async () => ({ name: "Alice" });
  core.acceptIncomingCall = async () => {};
  core.callInfo = async () => ({ sdpOffer: "offer-sdp", hasVideo: false });

  const notes = [];
  const pcs = [];
  const streams = [];
  const state = {
    perms: { microphone: "granted", camera: "granted" },
    ...overrides,
  };
  const rtcpFactory = (cfg) => {
    const pc = new FakePC(cfg, state.iceGatheringState || "complete");
    pcs.push(pc);
    return pc;
  };
  const getUserMedia = async (constraints) => {
    const gate = constraints.video ? state.videoGumGate : state.micGumGate;
    if (gate) await gate.promise;
    const s = fakeStream(constraints.video ? "video" : "audio");
    streams.push(s);
    return s;
  };
  const permission = async (kind) => {
    if (state.permGate && kind === "microphone") await state.permGate.promise;
    return state.perms[kind];
  };
  const coreApi = new Proxy(core, {
    get(target, prop) {
      if (prop === "placeOutgoingCall" && state.placeGate) {
        return async (...args) => {
          const id = await target.placeOutgoingCall(...args);
          await state.placeGate.promise;
          return id;
        };
      }
      return Reflect.get(target, prop);
    },
  });
  const mgr = new CallManager(coreApi, rtcpFactory, getUserMedia, (m) => notes.push(m), undefined, () => {}, {
    permission,
    enumerateDevices: async () => [],
  });
  mgr.endedVisibleMs = 5;
  mgr.bind();
  t.after(() => { mgr.teardown(true); });
  return { mgr, calls, notes, pcs, streams, state };
}

async function until(cond, label) {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error("condition not reached: " + label);
}

async function withTimeout(promise, ms = 1000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("startOutgoing hung instead of returning after hangUp")), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function assertIdleClean(h) {
  assert.equal(h.mgr.state, "idle");
  assert.equal(h.mgr.callMsgId, null);
  assert.equal(h.mgr.localStream, null);
  assert.equal(h.mgr.camTrack, null);
  assert.equal(h.mgr.pc, null);
  assert.equal(h.calls.placed.length, 0, "no call placed after hang-up");
  for (const s of h.streams) for (const t of s.tracks) assert.equal(t.stopped, true, "opened track left running");
}

test("hang-up while mic permission pending, then granted: no call, mic never opened", async (t) => {
  const permGate = deferred();
  const h = harness(t, { permGate });
  const started = h.mgr.startOutgoing(7, "Alice");
  await flushMicrotasks();
  assert.equal(h.mgr.state, "outgoing");
  h.mgr.hangUp();
  assert.equal(h.mgr.state, "idle");
  permGate.resolve();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assertIdleClean(h);
  assert.deepEqual(h.calls.ended, []);
});

test("hang-up while getUserMedia mic request pending: late stream tracks are stopped, no call placed", async (t) => {
  const micGumGate = deferred();
  const h = harness(t, { micGumGate });
  const started = h.mgr.startOutgoing(7, "Alice");
  await flushMicrotasks();
  assert.equal(h.mgr.state, "outgoing");
  h.mgr.hangUp();
  micGumGate.resolve();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assertIdleClean(h);
  assert.equal(h.streams.length, 1);
});

test("hang-up during camera open stops late camera track and never places", async (t) => {
  const videoGumGate = deferred();
  const h = harness(t, { videoGumGate });
  const started = h.mgr.startOutgoing(7, "Alice", { video: true });
  await until(() => h.streams.length > 0, "mic stream opened");
  await flushMicrotasks();
  assert.equal(h.mgr.state, "outgoing");
  h.mgr.hangUp();
  videoGumGate.resolve();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assertIdleClean(h);
  for (const s of h.streams) for (const tr of s.tracks) assert.equal(tr.stopped, true);
});

test("hang-up while ICE servers request pending: never creates pc or places call", async (t) => {
  const iceGate = deferred();
  const h = harness(t, { iceGate });
  const started = h.mgr.startOutgoing(7, "Alice");
  await flushMicrotasks();
  h.mgr.hangUp();
  iceGate.resolve();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assert.equal(h.pcs.length, 0, "no RTCPeerConnection created after cancel");
  assertIdleClean(h);
});

test("hang-up during ICE gathering: placeOutgoingCall never runs", async (t) => {
  const h = harness(t, { iceGatheringState: "gathering" });
  const started = h.mgr.startOutgoing(7, "Alice");
  await until(() => h.pcs.length > 0, "pc created");
  await flushMicrotasks();
  h.mgr.hangUp();
  for (const pc of h.pcs) pc.completeIce();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assert.equal(h.pcs[0].closed, true, "pc closed by hang-up");
  assertIdleClean(h);
});

test("hang-up while placeOutgoingCall RPC in flight: ends placed core call and stays idle", async (t) => {
  const placeGate = deferred();
  const h = harness(t, { placeGate });
  const started = h.mgr.startOutgoing(7, "Alice");
  await until(() => h.pcs.length > 0, "pc created");
  await flushMicrotasks();
  await until(() => h.calls.placed.length > 0, "placeOutgoingCall reached core");
  h.mgr.hangUp();
  placeGate.resolve();
  assert.equal(await withTimeout(started), false);
  await flushMicrotasks();
  assert.equal(h.calls.placed.length, 1);
  assert.deepEqual(h.calls.ended, [h.calls.placed[0].id], "late placed call is ended on core");
  assert.equal(h.mgr.state, "idle");
  assert.equal(h.mgr.callMsgId, null);
  assert.equal(h.mgr.localStream, null);
  for (const s of h.streams) for (const tr of s.tracks) assert.equal(tr.stopped, true);
});

test("stale placeOutgoingCall completion never clobbers or ends a newer outgoing call", async (t) => {
  const firstGate = deferred();
  const h = harness(t, { placeGate: firstGate });
  const first = h.mgr.startOutgoing(7, "Alice");
  await until(() => h.calls.placed.length === 1, "first placeOutgoingCall reached core");
  h.mgr.hangUp();
  h.state.placeGate = null;
  assert.equal(await withTimeout(h.mgr.startOutgoing(7, "Alice")), true);
  const secondMsgId = h.mgr.callMsgId;
  assert.ok(secondMsgId && secondMsgId !== 4321, "second call has its own msgId");
  assert.equal(h.mgr.state, "outgoing");
  firstGate.resolve();
  assert.equal(await withTimeout(first), false);
  await flushMicrotasks();
  assert.equal(h.mgr.state, "outgoing", "newer call still ringing");
  assert.equal(h.mgr.callMsgId, secondMsgId, "newer call msgId untouched");
  assert.deepEqual(h.calls.ended, [4321], "only stale call ended on core, newer call not ended");
});
