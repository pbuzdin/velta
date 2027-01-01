import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #1186: bound decompression and HTTP response allocation at the core layer
// before base64 JSON encoding or http_cache writes.
const webxdc = readFileSync(new URL("../core/src/webxdc.rs", import.meta.url), "utf8");
const http = readFileSync(new URL("../core/src/net/http.rs", import.meta.url), "utf8");
const api = readFileSync(new URL("../core/deltachat-jsonrpc/src/api.rs", import.meta.url), "utf8");
const net = readFileSync(new URL("../core/src/net.rs", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/core-patches.yml", import.meta.url), "utf8");

test("get_blob enforces streaming byte cap before CRC check and manifest uses 1 MiB cap", () => {
  const fn = webxdc.slice(webxdc.indexOf("async fn get_blob("), webxdc.indexOf("impl Message {"));
  assert.ok(fn.includes("AsyncReadExt::take(&mut reader, limit)"));
  assert.ok(fn.indexOf("buf.len() <= max_bytes") < fn.indexOf("reader.compute_hash()"));
  assert.match(webxdc, /const MAX_WEBXDC_BLOB_BYTES: usize = 32 \* 1024 \* 1024;/);
  assert.match(webxdc, /const MAX_WEBXDC_MANIFEST_BYTES: usize = 1024 \* 1024;/);
  assert.doesNotMatch(fn, /read_to_end_checked/);
});

test("get_http_response uses bounded uncached reader and upstream read_url_blob keeps old path", () => {
  const m = api.slice(api.indexOf("async fn get_http_response("), api.indexOf("/// Forward messages to another chat.", api.indexOf("async fn get_http_response(")));
  assert.match(m, /read_url_blob_capped/);
  assert.match(m, /32 \* 1024 \* 1024/);
  assert.ok(http.includes("pub async fn read_url_blob_capped"));
  assert.ok(net.includes("pub use http::{Response as HttpResponse, read_url, read_url_blob, read_url_blob_capped};"));
  assert.ok(http.includes("strict_tls && max_bytes.is_none()"));
  assert.match(http, /fetch_url_with_limit\(context, original_url, strict_tls, None\)/);
});

test("cap regression tests are named for CI test(velta) nextest filter", () => {
  for (const name of [
    "test_velta_webxdc_blob_rejects_over_limit_entry",
    "test_velta_webxdc_blob_keeps_valid_entry_with_crc",
    "test_velta_capped_http_rejects_content_length_before_reading_body",
    "test_velta_capped_http_rejects_stream_over_limit_without_length",
    "test_velta_capped_http_accepts_within_limit",
  ]) assert.ok(webxdc.includes(name) || http.includes(name), name);
  assert.match(ci, /test\(velta\)/);
});
