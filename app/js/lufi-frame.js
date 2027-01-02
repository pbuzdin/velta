// Pure Lufi slice crypto + frame serialization, shared by the page (fallback
// and API compatibility) and the module worker (lufi-worker.js). Imports only
// vendored SJCL so the worker bundle has no DOM/i18n/node:fs dependencies.
import sjcl from "../vendor/sjcl.js";

// Lufi's SJCL build ships no bytes codec — go through hex.
const bits = (bytes) => sjcl.codec.hex.toBits(Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""));

export function encryptSlice(key, b64, { salt, iv }) {
  return sjcl.encrypt(key, b64, { salt: bits(salt), iv: bits(iv) });
}

export function buildPartFrame(meta, encrypted) {
  return `${JSON.stringify(meta)}XXMOJOXX${JSON.stringify(encrypted)}`;
}

// One slice frame from plain inputs (Uint8Array salt/iv survive postMessage clone).
export function encryptPartFrame({ key, b64, salt, iv, meta }) {
  return buildPartFrame(meta, encryptSlice(key, b64, { salt, iv }));
}
