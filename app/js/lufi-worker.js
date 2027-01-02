// Module worker for Lufi large-file encryption (#138 follow-up): runs SJCL
// AES-128-CCM + frame JSON off the WebView main thread. Protocol:
//   in:  { type: "encrypt", id, key, b64, salt, iv, meta }
//   out: { id, ok: true, frame } | { id, ok: false, error }
import { encryptPartFrame } from "./lufi-frame.js";

export function handleEncryptRequest(m) {
  return encryptPartFrame(m);
}

if (typeof self !== "undefined" && typeof window === "undefined") {
  self.onmessage = (e) => {
    const m = e?.data || {};
    if (m.type !== "encrypt") return;
    try {
      self.postMessage({ id: m.id, ok: true, frame: handleEncryptRequest(m) });
    } catch (err) {
      self.postMessage({ id: m.id, ok: false, error: String(err?.message || err) });
    }
  };
}
