#!/usr/bin/env bash
# master 變動時自動 lint + build + restart task-tracker.service，並以 /api/health 的 rev 做 readback。
# 由 sim-autodeploy.path 觸發；失敗時回復前次 dist/ 並保持服務穩定（完整測試屬合併階段責任）。
set -euo pipefail
REPO="${SIM_AUTODEPLOY_REPO:-/home/hom/code/task-tracker}"
STATE="${SIM_AUTODEPLOY_STATE_DIR:-/home/hom/.local/state/sim-autodeploy}"
TARGET_SERVICE="${SIM_AUTODEPLOY_TARGET_SERVICE:-task-tracker.service}"
HEALTH_URL="${SIM_AUTODEPLOY_HEALTH_URL:-http://localhost:3000/api/health}"
HEALTH_RETRIES="${SIM_AUTODEPLOY_HEALTH_RETRIES:-5}"
HEALTH_INTERVAL="${SIM_AUTODEPLOY_HEALTH_INTERVAL:-2}"
export npm_config_cache="${npm_config_cache:-/tmp/sim-autodeploy-npm-cache}"
LOG="$STATE/deploy.log"
BACKUP_DIR=""

cleanup() {
  if [ -n "${BACKUP_DIR:-}" ]; then
    rm -rf "$BACKUP_DIR"
  fi
}
trap cleanup EXIT

read_health_rev() {
  local body
  body=$(curl -sf --max-time 10 "$HEALTH_URL" 2>/dev/null) || {
    echo "readback-failed"
    return 0
  }
  printf '%s' "$body" | node -e "
    let d='';
    process.stdin.on('data',c=>d+=c).on('end',()=>{
      try {
        const j=JSON.parse(d);
        if (j && j.status === 'ok' && j.db === true && typeof j.rev === 'string' && j.rev.length > 0) {
          console.log(j.rev);
          return;
        }
      } catch {}
      console.log('readback-failed');
    });
  " || echo "readback-failed"
}

restore_dist() {
  if [ -d "${BACKUP_DIR:-}/dist" ]; then
    rm -rf "$REPO/dist"
    cp -a "$BACKUP_DIR/dist" "$REPO/dist"
  fi
}

mkdir -p "$STATE"
cd "$REPO"
INITIAL_HEAD=$(git rev-parse master)
DEPLOYED=$(cat "$STATE/deployed_rev" 2>/dev/null || echo none)
[ "$INITIAL_HEAD" = "$DEPLOYED" ] && exit 0
# ponytail: sweep 進行中就等（最多 30 分），避免重啟打斷 in-flight session
for _ in $(seq 60); do
  pgrep -f '\.bin/tsx sim/run\.ts' >/dev/null || break
  sleep 30
done

# Backup the last known dist/ once before entering the retry loop so a retry never overwrites it.
if [ -d "$REPO/dist" ]; then
  BACKUP_DIR=$(mktemp -d "$STATE/dist-backup.XXXXXX")
  cp -a "$REPO/dist" "$BACKUP_DIR/dist"
fi

# HEAD may advance while the sweep is draining, or while build/restart runs.
# Re-read it after the wait and retry a bounded number of times if it moves.
for attempt in $(seq 1 3); do
  HEAD=$(git rev-parse master)
  [ "$HEAD" = "$DEPLOYED" ] && exit 0

  DIRTY_TRACKED=$(git status --porcelain --untracked-files=no)
  DIRTY_RUNTIME=$(git status --porcelain -- src public deploy package.json package-lock.json tsconfig.json)
  if [ -n "$DIRTY_TRACKED" ] || [ -n "$DIRTY_RUNTIME" ]; then
    echo "[$(date -Is)] DIRTY WORKTREE, refusing to deploy $HEAD (was $DEPLOYED)" >>"$LOG"
    printf '%s\n%s\n' "$DIRTY_TRACKED" "$DIRTY_RUNTIME" | sed '/^$/d' >>"$LOG"
    "$REPO/sim/notify-human.sh" "⚠️ autodeploy 拒絕部署於 $HEAD：工作樹有未提交變更（服務仍跑舊版 $DEPLOYED）" || true
    exit 1
  fi

  echo "[$(date -Is)] deploying $HEAD (was $DEPLOYED, attempt=$attempt)" >>"$LOG"
  if ! npm run lint >>"$LOG" 2>&1; then
    echo "[$(date -Is)] LINT FAILED, not restarting" >>"$LOG"
    "$REPO/sim/notify-human.sh" "⚠️ autodeploy lint FAILED at $HEAD（服務仍跑舊版 $DEPLOYED）" || true
    exit 1
  fi
  if ! npm run build >>"$LOG" 2>&1; then
    restore_dist
    echo "[$(date -Is)] BUILD FAILED, restored previous dist, not restarting" >>"$LOG"
    "$REPO/sim/notify-human.sh" "⚠️ autodeploy build FAILED at $HEAD（服務仍跑舊版 $DEPLOYED）" || true
    exit 1
  fi
  BUILT_HEAD=$(git rev-parse master)
  if [ "$BUILT_HEAD" != "$HEAD" ]; then
    echo "[$(date -Is)] HEAD advanced during build: $HEAD -> $BUILT_HEAD; retrying" >>"$LOG"
    continue
  fi
  if [ "${SIM_AUTODEPLOY_SKIP_RESTART:-0}" = 1 ]; then
    if [ "${SIM_AUTODEPLOY_SKIP_BUS_CHECK:-0}" = 1 ]; then
      ACTIVE_STATE=skipped
      SUB_STATE=skipped
    else
      ACTIVE_STATE=$(systemctl --user show "$TARGET_SERVICE" --property=ActiveState --value)
      SUB_STATE=$(systemctl --user show "$TARGET_SERVICE" --property=SubState --value)
    fi
    REV=$(read_health_rev)
    echo "[$(date -Is)] PILOT DRY RUN active=$ACTIVE_STATE/$SUB_STATE health_rev=$REV" >>"$LOG"
    exit 0
  fi
  if [ "$(git rev-parse master)" != "$HEAD" ]; then
    echo "[$(date -Is)] HEAD advanced before restart; retrying" >>"$LOG"
    continue
  fi
  systemctl --user restart "$TARGET_SERVICE"
  REV="readback-failed"
  for _ in $(seq 1 "$HEALTH_RETRIES"); do
    sleep "$HEALTH_INTERVAL"
    REV=$(read_health_rev)
    [ "$REV" = "$HEAD" ] && break
  done
  if [ "$REV" = "$HEAD" ]; then
    echo "$HEAD" >"$STATE/deployed_rev"
    echo "[$(date -Is)] deployed OK rev=$REV" >>"$LOG"
    exit 0
  fi
  CURRENT_HEAD=$(git rev-parse master)
  if [ "$CURRENT_HEAD" != "$HEAD" ]; then
    echo "[$(date -Is)] HEAD advanced during restart: $HEAD -> $CURRENT_HEAD; retrying" >>"$LOG"
    continue
  fi
  echo "[$(date -Is)] READBACK MISMATCH rev=$REV head=$HEAD" >>"$LOG"
  if [ -d "${BACKUP_DIR:-}/dist" ]; then
    restore_dist
    systemctl --user restart "$TARGET_SERVICE" || true
    ROLLBACK_STATUS=failed
    for _ in 1 2 3; do
      sleep "$HEALTH_INTERVAL"
      if [ "$(read_health_rev)" != "readback-failed" ]; then
        ROLLBACK_STATUS=ok
        break
      fi
    done
    echo "[$(date -Is)] ROLLBACK dist restored service_health=$ROLLBACK_STATUS" >>"$LOG"
    "$REPO/sim/notify-human.sh" "⚠️ autodeploy readback 不符（health=$REV, master=$HEAD），已回復舊版 dist（rollback=$ROLLBACK_STATUS）" || true
  else
    "$REPO/sim/notify-human.sh" "⚠️ autodeploy readback 不符：health rev=$REV, master=$HEAD" || true
  fi
  exit 1
done

HEAD=$(git rev-parse master)
echo "[$(date -Is)] HEAD kept changing during deployment; giving up at $HEAD" >>"$LOG"
"$REPO/sim/notify-human.sh" "⚠️ autodeploy HEAD 持續變更，暫停部署於 $HEAD（服務仍跑舊版 $DEPLOYED）" || true
exit 1
