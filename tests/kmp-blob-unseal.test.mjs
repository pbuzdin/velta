import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const android = "velta-kmp/composeApp/src/androidMain/kotlin/org/velta/kmp";
const mainActivity = src(`${android}/MainActivity.kt`);
const androidMedia = src(`${android}/AndroidMedia.kt`);
const videoAndroid = src(`${android}/ui/VideoAndroid.kt`);
const mediaEdit = src(`${android}/ui/MediaEditAndroid.kt`);
const rpcShimKt = src(`${android}/core/RpcShim.kt`);
const shimLib = src("velta-kmp/native/rpc-shim/src/lib.rs");
const app = src(`${android}/VeltaApplication.kt`);

const functionBody = (text, signature) => {
  const start = text.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${signature}`);
};

test("shim exposes a streaming unseal-to-file JNI method without the 32 MiB readBlob cap", () => {
  assert.match(shimLib, /fn unseal_blob_to_file\(/);
  assert.match(shimLib, /Java_org_velta_kmp_core_RpcShim_unsealBlobToFile/);
  assert.match(rpcShimKt, /external fun unsealBlobToFile\(src: String, dst: String\): Boolean/);
  const nativeFn = functionBody(shimLib, "fn unseal_blob_to_file(");
  assert.match(nativeFn, /AttachmentReader::open/);
  assert.match(nativeFn, /std::io::copy|io::copy/);
  assert.doesNotMatch(nativeFn, /MAX_READ_BLOB_BYTES|read_all\(/, "unseal-to-file must not buffer the whole blob in RAM or apply readBlob's 32 MiB cap");
});

test("KMP save paths (API 29+ MediaStore and pre-29 SAF dialog) never copy raw blob paths", () => {
  const save = functionBody(mainActivity, "private suspend fun saveToDownloads(");
  assert.doesNotMatch(save, /File\(path\)\.inputStream\(\)/, "saveToDownloads copied raw sealed path");
  const createDoc = mainActivity.slice(mainActivity.indexOf("private val createDocument"), mainActivity.indexOf("private suspend fun openWithSystem"));
  assert.doesNotMatch(createDoc, /File\(path\)\.inputStream\(\)/, "SAF createDocument copied raw sealed path");
  assert.match(save, /BlobUnseal|writeUnsealed/);
  assert.match(createDoc, /BlobUnseal|writeUnsealed/);
});

test("openWithSystem never falls back to raw ciphertext copy or 32 MiB-capped readBlob bytes", () => {
  const open = functionBody(mainActivity, "private suspend fun openWithSystem(");
  assert.doesNotMatch(open, /unsealedBytes\(|File\(path\)\.copyTo\(/);
  assert.match(open, /BlobUnseal/);
});

test("voice/audio playback unseals before MediaPlayer.setDataSource", () => {
  const engine = functionBody(androidMedia, "class AndroidAudioEngine");
  assert.match(engine, /BlobUnseal/);
  const dsIdx = engine.indexOf("setDataSource(");
  assert.ok(dsIdx > 0, "setDataSource present");
  const before = engine.slice(0, dsIdx);
  assert.match(before, /BlobUnseal/);
  assert.match(engine.slice(dsIdx, dsIdx + 60), /setDataSource\((?!path\))/);
});

test("in-app video playback and video info metadata use an unsealed file path", () => {
  assert.doesNotMatch(videoAndroid, /setVideoPath\(path\)/);
  assert.match(videoAndroid, /setVideoPath\(/);
  assert.match(videoAndroid, /BlobUnseal/);
  const info = functionBody(mediaEdit, "actual fun readVideoInfo(");
  assert.doesNotMatch(info, /setDataSource\(path\)/);
  assert.match(info, /BlobUnseal/);
  assert.match(app, /UnsealScratch\.dir\s*=/);
});
