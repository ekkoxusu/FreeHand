#!/usr/bin/env bash
# Deploy this checkout to vm118 (/home/ubuntu/freehand) without touching home, .env or docker-compose.yml.
# Builds locally (fetching the voice assets first), backs up the remote app + compose + Dockerfile, mirrors
# the repo into /home/ubuntu/freehand/app, syncs the root Dockerfile, rebuilds the container and verifies
# local/public health. On failure it restores the backup and rebuilds the previous image.
# Usage: scripts/deploy-vm118.sh [--check] [--skip-tests]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${VM118_HOST:-vm118}"
REMOTE="${VM118_DIR:-/home/ubuntu/freehand}"
APP="$REMOTE/app"
COMPOSE="$REMOTE/docker-compose.yml"
BACKUP_DIR="$REMOTE/backups"
LABEL="${DEPLOY_LABEL:-phase1b}"
LOCAL_URL="http://127.0.0.1:18799/"
PUBLIC_URL="${PUBLIC_URL:-https://su.46666666.xyz/}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)
MODE=deploy
SKIP_TESTS=0

usage() {
  sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
}
for arg in "$@"; do
  case "$arg" in
    --check) MODE=check ;;
    --skip-tests) SKIP_TESTS=1 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown argument: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

say() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }
remote() { "${SSH[@]}" "$HOST" "$@"; }

cd "$ROOT"
branch="$(git rev-parse --abbrev-ref HEAD)"
commit="$(git rev-parse --short HEAD)"
say "source: $branch @ $commit"
[[ "$branch" != "HEAD" ]] || die "detached HEAD; check out the branch to deploy"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  die "working tree has uncommitted changes; commit first so the deploy matches a commit"
fi
for tool in node npm python3 uv rsync curl; do
  command -v "$tool" >/dev/null || die "$tool is required locally"
done
say "tools: node $(node --version), npm $(npm --version), uv $(uv --version | awk '{print $2}')"

[[ -f "$ROOT/Dockerfile" ]] || die "root Dockerfile is required"
remote "test -d '$APP' && test -f '$COMPOSE'" || die "remote layout missing under $REMOTE"
remote "command -v docker >/dev/null && command -v rsync >/dev/null && command -v curl >/dev/null" \
  || die "remote host is missing docker/rsync/curl"
remote "cd '$REMOTE' && docker compose config -q" || die "remote compose config is invalid"

VOICE_FILES=(
  sherpa-onnx-wasm-main-asr.wasm sherpa-onnx-asr.js encoder.onnx decoder.onnx joiner.onnx tokens.txt
  sherpa-onnx-wasm-main-asr.js
)
if [[ "$MODE" == check ]]; then
  for f in "${VOICE_FILES[@]}"; do
    [[ -s "frontend/public/voice/$f" ]] || say "voice asset missing locally: $f (deploy would fetch it)"
  done
else
  say "checking/fetching voice assets (scripts/voice-assets.py)"
  python3 scripts/voice-assets.py || die "voice asset download failed; nothing was deployed"
fi

if [[ ! -d frontend/node_modules ]]; then
  if [[ "$MODE" == check ]]; then
    say "frontend/node_modules missing (deploy would run npm ci)"
  else
    say "installing frontend dependencies (npm ci)"
    (cd frontend && npm ci --no-audit --no-fund) || die "npm ci failed"
  fi
fi

if [[ "$MODE" == deploy ]]; then
  if [[ "$SKIP_TESTS" == 0 ]]; then
    (cd frontend && npm test) || die "frontend tests failed"
    (cd frontend && npm run ui:check) || die "UI skill check failed"
  fi
  say "building frontend"
  (cd frontend && npm run build) || die "frontend build failed"
fi

INDEX="$ROOT/src/freehand/web/index.html"
[[ -f "$INDEX" ]] || die "built web index is missing"
bundle="$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' "$INDEX" | head -1 | sed 's|.*/||')"
style="$(grep -oE '/assets/style-[A-Za-z0-9_-]+\.css' "$INDEX" | head -1 | sed 's|.*/||')"
[[ -n "$bundle" && -f "$ROOT/src/freehand/web/assets/$bundle" ]] || die "built JS bundle is missing"
[[ -n "$style" && -f "$ROOT/src/freehand/web/assets/$style" ]] || die "built CSS bundle is missing"
for f in "${VOICE_FILES[@]}"; do
  [[ -s "$ROOT/src/freehand/web/voice/$f" ]] || die "voice asset missing from build output: $f"
done
say "built bundle: $bundle + $style"

RSYNC_EXCLUDES=(
  --exclude=.git --exclude=.venv/ --exclude=node_modules/ --exclude=__pycache__/ --exclude='*.pyc'
  --exclude='*.egg-info/' --exclude=.pytest_cache/ --exclude=.DS_Store --exclude=.claude/
  --exclude=home/ --exclude=backups/ --exclude='.env' --exclude='.env.*' --exclude=Dockerfile
  --exclude='*.bak*' --exclude='*.log'
)
rsync_cmd=(rsync -az --checksum --omit-dir-times --delete --itemize-changes
  -e "ssh -o BatchMode=yes -o ConnectTimeout=15" "${RSYNC_EXCLUDES[@]}" "$ROOT/" "$HOST:$APP/")
dockerfile_sync=(rsync -az --checksum --omit-dir-times
  -e "ssh -o BatchMode=yes -o ConnectTimeout=15" "$ROOT/Dockerfile" "$HOST:$REMOTE/Dockerfile")

if [[ "$MODE" == check ]]; then
  say "read-only check: rsync dry-run against $HOST:$APP and $HOST:$REMOTE/Dockerfile"
  "${rsync_cmd[@]}" --dry-run --no-times
  "${dockerfile_sync[@]}" --dry-run --no-times
  local_code="$(remote "curl -sS -m 10 -o /dev/null -w '%{http_code}' '$LOCAL_URL'" 2>/dev/null || true)"
  public_code="$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$PUBLIC_URL" 2>/dev/null || true)"
  say "current health: local=$local_code public=$public_code; would deploy $bundle"
  exit 0
fi

stamp="$(date +%Y%m%d-%H%M%S)"
backup_app="$BACKUP_DIR/app-before-${LABEL}-${stamp}.tgz"
backup_compose="$BACKUP_DIR/docker-compose-before-${LABEL}-${stamp}.yml"
backup_dockerfile="$BACKUP_DIR/Dockerfile-before-${LABEL}-${stamp}"
BACKUP_DONE=0
ROLLED_BACK=0
HEADER="$(mktemp)"
cleanup() { rm -f "$HEADER"; }
rollback() {
  local code=$?
  cleanup
  if [[ $code -ne 0 && "$BACKUP_DONE" == 1 && "$ROLLED_BACK" == 0 ]]; then
    ROLLED_BACK=1
    set +e
    printf '[deploy] FAILED (exit %s); restoring app and compose from backup\n' "$code" >&2
    if remote "rm -rf '$APP.rollback-tmp' && mv '$APP' '$APP.rollback-tmp' \
        && tar -C '$REMOTE' -xzf '$backup_app' && cp -p '$backup_compose' '$COMPOSE' \
        && cp -p '$backup_dockerfile' '$REMOTE/Dockerfile' \
        && rm -rf '$APP.rollback-tmp'"; then
      if remote "cd '$REMOTE' && docker compose build >/dev/null && docker compose up -d"; then
        printf '[deploy] rolled back to pre-deploy app and compose\n' >&2
      else
        printf '[deploy] rollback container rebuild failed; backup: %s\n' "$backup_app" >&2
      fi
    else
      printf '[deploy] rollback restore failed; backup: %s\n' "$backup_app" >&2
    fi
  fi
}
trap rollback EXIT

say "backing up remote app, compose and Dockerfile to $BACKUP_DIR"
remote "mkdir -p '$BACKUP_DIR' && tar -C '$REMOTE' -czf '$backup_app' app \
  && cp -p '$COMPOSE' '$backup_compose' && cp -p '$REMOTE/Dockerfile' '$backup_dockerfile'" \
  || die "remote backup failed"
BACKUP_DONE=1

say "syncing repository to $HOST:$APP"
"${rsync_cmd[@]}" || die "rsync failed"

say "syncing Dockerfile to $HOST:$REMOTE/Dockerfile"
"${dockerfile_sync[@]}" || die "Dockerfile sync failed"

say "rebuilding and restarting container"
remote "cd '$REMOTE' && docker compose build && docker compose up -d" || die "docker compose build/up failed"

say "waiting for local health at $LOCAL_URL"
deadline=$((SECONDS + 90))
local_code=""
while (( SECONDS < deadline )); do
  local_code="$(remote "curl -sS -m 5 -o /dev/null -w '%{http_code}' '$LOCAL_URL'" 2>/dev/null || true)"
  [[ "$local_code" == 200 ]] && break
  sleep 2
done
[[ "$local_code" == 200 ]] || die "local health check failed (status ${local_code:-none})"
remote "curl -sS -m 10 '$LOCAL_URL'" | grep -q "$bundle" || die "local page does not serve $bundle"
say "local health OK ($bundle)"

say "checking public health at $PUBLIC_URL"
public_body="$(curl -fsS -m 30 "$PUBLIC_URL")" || die "public homepage fetch failed"
grep -q "$bundle" <<<"$public_body" || die "public page does not serve $bundle"
public_body="$(curl -fsS -m 30 "${PUBLIC_URL%/}/assets/$bundle")" || die "public bundle fetch failed"
grep -q "spatial-bot-pills" <<<"$public_body" || die "public bundle lacks spatial-bot-pills marker"
grep -q "turn-status" <<<"$public_body" || die "public bundle lacks turn-status marker"

for f in "${VOICE_FILES[@]}"; do
  expected="$(wc -c < "$ROOT/frontend/public/voice/$f" | tr -d ' ')"
  curl -fsS -m 180 -D "$HEADER" -o /dev/null "${PUBLIC_URL%/}/voice/$f" \
    || die "public voice asset failed: $f"
  length="$(tr -d '\r' < "$HEADER" | awk 'tolower($1)=="content-length:" {print $2}' | tail -1)"
  [[ "$length" == "$expected" ]] \
    || die "public voice asset $f Content-Length $length != $expected"
done
say "public health OK; voice assets 200 with matching Content-Length"

say "deployed $branch @ $commit ($bundle); backups: $backup_app, $backup_compose, $backup_dockerfile"
trap - EXIT
cleanup
