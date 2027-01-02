#!/usr/bin/env bash
# Run Tauri's pure-JVM unit tests under gen/android/app/src/test with kotlinc + JUnit 4.
# Gradle's :app:testDebugUnitTest pulls in the Tauri/Rust Android build, so CI runs these directly.
# Every new *Test.kt file in that source dir is picked up automatically; add its pure-JVM
# main source (if new) to MAIN_FILES below.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT/velta-app/src-tauri/gen/android/app/src/main/java/org/velta"
TEST_DIR="$ROOT/velta-app/src-tauri/gen/android/app/src/test"
KOTLIN_VER="2.2.20"

KOTLINC_SHA256="81f0264c9073b5cbbdb3ff8418cf2c5dac076879fc156fa1a6462f5a5acc4420"
JUNIT_SHA256="8e495b634469d64fb8acfa3495a065cbacc8a0fff55ce1e31007be4c16dc57d3"
HAMCREST_SHA256="66fdef91e9739348df7a096aa384a5685f4e875584cce89386a7a47251c4d8e9"

CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/velta-tauri-android-unit"
mkdir -p "$CACHE_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fetch() { # url file sha256
  local url="$1" dest="$2" sha="$3"
  if [ ! -f "$dest" ]; then
    curl -fL --retry 3 -sS -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
  echo "$sha  $dest" | sha256sum -c - >/dev/null || {
    rm -f "$dest"
    echo "checksum mismatch: $url" >&2
    exit 1
  }
}

KOTLIN_ZIP="$CACHE_DIR/kotlin-compiler-$KOTLIN_VER.zip"
JUNIT_JAR="$CACHE_DIR/junit-4.13.2.jar"
HAMCREST_JAR="$CACHE_DIR/hamcrest-core-1.3.jar"
fetch "https://github.com/JetBrains/kotlin/releases/download/v$KOTLIN_VER/kotlin-compiler-$KOTLIN_VER.zip" "$KOTLIN_ZIP" "$KOTLINC_SHA256"
fetch "https://repo1.maven.org/maven2/junit/junit/4.13.2/junit-4.13.2.jar" "$JUNIT_JAR" "$JUNIT_SHA256"
fetch "https://repo1.maven.org/maven2/org/hamcrest/hamcrest-core/1.3/hamcrest-core-1.3.jar" "$HAMCREST_JAR" "$HAMCREST_SHA256"

if command -v unzip >/dev/null 2>&1; then
  unzip -q "$KOTLIN_ZIP" -d "$WORK"
else
  python3 -m zipfile -e "$KOTLIN_ZIP" "$WORK"
fi
KOTLINC_BIN="$WORK/kotlinc/bin/kotlinc"
KOTLIN_STDLIB="$WORK/kotlinc/lib/kotlin-stdlib.jar"
chmod +x "$KOTLINC_BIN"

JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}java"
if ! command -v "$JAVA_BIN" >/dev/null 2>&1; then
  JAVA_BIN=java
fi

ANDROID_JAR=""
for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk" /usr/local/lib/android/sdk; do
  [ -n "$sdk" ] || continue
  found="$(ls -d "$sdk"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "$found" ]; then
    ANDROID_JAR="$found"
    break
  fi
done
if [ -z "$ANDROID_JAR" ]; then
  echo "android.jar not found; set ANDROID_HOME to an SDK with a platform installed" >&2
  exit 1
fi

MAIN_FILES=(
  "$SRC_DIR/BackgroundPolicy.kt"
  "$SRC_DIR/P2pMulticastLock.kt"
  "$SRC_DIR/PushJobGate.kt"
)
mapfile -t TEST_FILES < <(find "$TEST_DIR" -type f -name '*Test.kt' | sort)
if [ "${#TEST_FILES[@]}" -eq 0 ]; then
  echo "no *Test.kt files found in $TEST_DIR" >&2
  exit 1
fi

TEST_CLASSES=()
for f in "${TEST_FILES[@]}"; do
  pkg="$(sed -n 's/^package[[:space:]]\+//p' "$f" | head -1 | tr -d ' \r')"
  TEST_CLASSES+=("${pkg}.$(basename "$f" .kt)")
done

"$KOTLINC_BIN" -nowarn -jvm-target 17 \
  -cp "$JUNIT_JAR:$HAMCREST_JAR:$ANDROID_JAR" \
  -d "$WORK/classes" "${MAIN_FILES[@]}" "${TEST_FILES[@]}"

"$JAVA_BIN" -cp "$WORK/classes:$KOTLIN_STDLIB:$JUNIT_JAR:$HAMCREST_JAR:$ANDROID_JAR" \
  org.junit.runner.JUnitCore "${TEST_CLASSES[@]}"
