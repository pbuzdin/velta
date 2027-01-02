import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import sjcl from "../app/vendor/sjcl.js";
import { encryptSlice, buildPartFrame, encryptPartFrame } from "../app/js/lufi-frame.js";
import { handleEncryptRequest } from "../app/js/lufi-worker.js";
import { lufiUpload, LUFI_SLICE, createLufiEncryptor } from "../app/js/lufi.js";

globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

function mockServer() {
  const frames = [];
  const metas = [];
  const files = new Map();
  let n = 0;
  return {
    frames, metas, files,
    transport: {
      closed: 0,
      async send(text) {
        frames.push(text);
        const [head, payload] = text.split("XXMOJOXX");
        const meta = JSON.parse(head);
        metas.push(meta);
        if (meta.cancel) return JSON.stringify({ success: true });
        let short = meta.id;
        if (meta.part === 0) { short = `W${++n}x`; files.set(short, { parts: [], token: `tok${n}` }); }
        files.get(short).parts[meta.part] = payload;
        return JSON.stringify({ success: true, short, token: files.get(short).token, delay: 1, created_at: 1000 });
      },
      async close() { this.closed++; },
    },
  };
}

const reader = (bytes) => async (j) =>
  Buffer.from(bytes.subarray(j * LUFI_SLICE, (j + 1) * LUFI_SLICE)).toString("base64");

function fakeWorkerFactory({ holdPart = -1, failPart = -1, onHold = null } = {}) {
  const workers = [];
  const factory = () => {
    const w = {
      posted: [],
      terminated: 0,
      onmessage: null,
      onerror: null,
      postMessage(msg) {
        this.posted.push(msg);
        const part = msg.meta?.part;
        if (part === holdPart) { onHold?.(msg); return; }
        setTimeout(() => {
          if (this.terminated) return;
          if (part === failPart) {
            this.onmessage?.({ data: { id: msg.id, ok: false, error: "boom slice" } });
            return;
          }
          const frame = handleEncryptRequest(msg);
          this.onmessage?.({ data: { id: msg.id, ok: true, frame } });
        }, 1);
      },
      terminate() { this.terminated++; },
    };
    workers.push(w);
    return w;
  };
  return { factory, workers };
}

test("lufi-frame and worker handler produce exact Lufi wire frames", () => {
  const key = "k".repeat(43) + "=";
  const b64 = Buffer.from("hello lufi slice").toString("base64");
  const salt = Uint8Array.from({ length: 8 }, (_, i) => i + 1);
  const iv = Uint8Array.from({ length: 16 }, (_, i) => 32 - i);
  const meta = { total: 1, part: 0, size: 16, name: "a.txt", type: "", delay: 1, del_at_first_view: false, zipped: false, id: null, i: 0 };
  const direct = buildPartFrame(meta, encryptSlice(key, b64, { salt, iv }));
  assert.equal(encryptPartFrame({ key, b64, salt, iv, meta }), direct);
  assert.equal(handleEncryptRequest({ key, b64, salt, iv, meta }), direct);
  const payload = direct.split("XXMOJOXX")[1];
  assert.equal(sjcl.decrypt(key, JSON.parse(payload)), b64);
});

test("lufiUpload encrypts via worker, uploads decryptable slices, and closes worker once", async () => {
  const bytes = randomBytes(LUFI_SLICE + 1234);
  const srv = mockServer();
  const fw = fakeWorkerFactory();
  const res = await lufiUpload({
    server: "https://lufi.example",
    file: { name: "big.bin", size: bytes.length, type: "" },
    readSlice: reader(bytes),
    transport: srv.transport,
    delay: 7,
    workerFactory: fw.factory,
  });
  assert.equal(fw.workers.length, 1, "one worker reused for all slices");
  assert.equal(fw.workers[0].posted.length, 2);
  assert.equal(fw.workers[0].terminated, 1, "worker terminated in finally");
  assert.equal(srv.transport.closed, 1);
  const key = new URL(res.url).hash.slice(1);
  const f = srv.files.get(res.short);
  const out = Buffer.concat(f.parts.map(p => Buffer.from(sjcl.decrypt(key, JSON.parse(p)), "base64")));
  assert.ok(out.equals(bytes), "worker-encrypted slices decrypt to original file");
});

test("cancel mid-worker-encryption terminates worker at once and sends server cancel frame", async () => {
  const bytes = randomBytes(LUFI_SLICE * 2);
  const srv = mockServer();
  const ctrl = new AbortController();
  let resolveHoldSeen;
  const holdSeen = new Promise(r => { resolveHoldSeen = r; });
  const fw = fakeWorkerFactory({
    holdPart: 1,
    onHold: () => {
      resolveHoldSeen();
      // Abort while part 1 is inside the worker (parked here).
      setTimeout(() => ctrl.abort(), 2);
    },
  });
  const p = lufiUpload({
    server: "https://lufi.example",
    file: { name: "big.bin", size: bytes.length, type: "" },
    readSlice: reader(bytes),
    transport: srv.transport,
    delay: 1,
    signal: ctrl.signal,
    workerFactory: fw.factory,
  });
  await holdSeen;
  await assert.rejects(p, (e) => e?.name === "LufiCancelled");
  assert.ok(srv.metas.some(m => m.cancel === true && m.id === "W1x"), "partial upload cancelled on server");
  assert.equal(fw.workers[0].terminated, 1, "worker terminated");
  assert.equal(srv.transport.closed, 1);
});

test("worker slice error rejects cleanly and closes worker + socket", async () => {
  const srv = mockServer();
  const fw = fakeWorkerFactory({ failPart: 0 });
  await assert.rejects(lufiUpload({
    server: "https://lufi.example",
    file: { name: "a.bin", size: 100, type: "" },
    readSlice: async () => "AAAA",
    transport: srv.transport,
    delay: 1,
    workerFactory: fw.factory,
  }), /boom slice/);
  assert.equal(fw.workers[0].terminated, 1);
  assert.equal(srv.transport.closed, 1);
});

test("createLufiEncryptor falls back inline only when Worker is absent", async () => {
  const enc = createLufiEncryptor({});
  const frame = await enc.encrypt({
    key: "k".repeat(43) + "=",
    b64: "YQ==",
    salt: new Uint8Array(8),
    iv: new Uint8Array(16),
    meta: { total: 1, part: 0, size: 1, name: "x", type: "", delay: 1, del_at_first_view: false, zipped: false, id: null, i: 0 },
  });
  assert.ok(frame.includes("XXMOJOXX"));
  enc.close();
});
