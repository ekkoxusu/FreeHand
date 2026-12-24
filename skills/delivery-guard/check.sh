#!/usr/bin/env bash
# Delivery guard for the deployed Su web app.
# Usage: skills/delivery-guard/check.sh url <base-url>
# Verifies the homepage, its referenced bundle markers and the local voice assets without printing secrets.
set -euo pipefail

usage() { printf 'usage: %s url <base-url>\n' "${0##*/}" >&2; }
[[ $# -eq 2 && "$1" == "url" ]] || { usage; exit 2; }
BASE="${2%/}"
FAILS=0
PASS() { printf 'PASS %s\n' "$*"; }
FAIL() { printf 'FAIL %s\n' "$*"; FAILS=$((FAILS + 1)); }

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

HOME_CODE="$(curl -sS -m 30 -o "$TMP" -w '%{http_code}' "$BASE/" || true)"
if [[ "$HOME_CODE" == 200 ]]; then
  PASS "homepage 200 ($BASE/)"
else
  FAIL "homepage status ${HOME_CODE:-none} ($BASE/)"
fi
BUNDLE="$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' "$TMP" | head -1 || true)"
STYLE="$(grep -oE '/assets/style-[A-Za-z0-9_-]+\.css' "$TMP" | head -1 || true)"
if grep -q '<title>Su</title>' "$TMP" && [[ -n "$BUNDLE" && -n "$STYLE" ]]; then
  PASS "homepage points to ${BUNDLE##*/} + ${STYLE##*/}"
else
  FAIL "homepage is missing the Su title or bundle/style references"
fi

if [[ -n "$BUNDLE" ]]; then
  JS_CODE="$(curl -sS -m 60 -o "$TMP" -w '%{http_code}' "$BASE$BUNDLE" || true)"
  if [[ "$JS_CODE" == 200 ]] && grep -q 'spatial-bot-pills' "$TMP" && grep -q 'turn-status' "$TMP"; then
    PASS "bundle ${BUNDLE##*/} has spatial-bot-pills and turn-status markers"
  else
    FAIL "bundle ${BUNDLE##*/} status ${JS_CODE:-none} or markers missing"
  fi
fi
if [[ -n "$STYLE" ]]; then
  CSS_CODE="$(curl -sS -m 30 -o /dev/null -w '%{http_code} %{size_download}' "$BASE$STYLE" || true)"
  read -r css_status css_size <<<"$CSS_CODE"
  if [[ "$css_status" == 200 && "${css_size:-0}" -gt 0 ]]; then
    PASS "style ${STYLE##*/} 200 ($css_size bytes)"
  else
    FAIL "style ${STYLE##*/} status ${css_status:-none}"
  fi
fi

VOICE_ASSETS=(
  "sherpa-onnx-wasm-main-asr.wasm:11840286"
  "sherpa-onnx-asr.js:42778"
  "encoder.onnx:21621684"
  "decoder.onnx:1888682"
  "joiner.onnx:1795562"
  "tokens.txt:48697"
  "sherpa-onnx-wasm-main-asr.js:95337"
)
for entry in "${VOICE_ASSETS[@]}"; do
  name="${entry%%:*}"
  expected="${entry##*:}"
  read -r code length <<<"$(python3 - "$BASE/voice/$name" <<'PY'
import sys, urllib.error, urllib.request
url = sys.argv[1]
try:
    with urllib.request.urlopen(url, timeout=30) as response:
        print(response.status, response.headers.get("Content-Length", 0))
except urllib.error.HTTPError as error:
    print(error.code, 0)
except Exception:
    print(0, 0)
PY
)"
  if [[ "$code" == 200 && "$length" == "$expected" ]]; then
    PASS "/voice/$name 200 content-length=$length"
  else
    FAIL "/voice/$name status=${code:-none} content-length=${length:-none} expected=$expected"
  fi
done

if [[ "$FAILS" -eq 0 ]]; then
  printf 'PASS delivery guard: %s\n' "$BASE"
  exit 0
fi
printf 'FAIL delivery guard: %d check(s) failed for %s\n' "$FAILS" "$BASE" >&2
exit 1
