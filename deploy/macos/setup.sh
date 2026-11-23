#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
PLIST_DIR="${HOME}/Library/LaunchAgents"
LOG_DIR="${TASK_TRACKER_LOG_DIR:-${HOME}/Library/Logs}"
WORKSPACE_NAME=""
NO_BUILD=0
NO_INIT=0
DRY_RUN_PLIST=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --workspace)
      [ "$#" -ge 2 ] || { echo "缺少 --workspace 參數值" >&2; exit 1; }
      WORKSPACE_NAME="$2"
      shift 2
      ;;
    --plist-dir)
      [ "$#" -ge 2 ] || { echo "缺少 --plist-dir 參數值" >&2; exit 1; }
      PLIST_DIR="$2"
      shift 2
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --no-init)
      NO_INIT=1
      shift
      ;;
    --dry-run-plist)
      DRY_RUN_PLIST=1
      shift
      ;;
    *)
      echo "未知參數：$1" >&2
      exit 1
      ;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "找不到 node，請先安裝 Node.js >= 22（建議 Node 24 LTS）" >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -e "console.log(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node 版本過舊（目前 v$("$NODE_BIN" -e "console.log(process.versions.node)")），需要 Node.js >= 22" >&2
  exit 1
fi

cd "$REPO_DIR"

if [ "$NO_BUILD" -eq 0 ]; then
  npm install
  npm run build
fi

if [ "$NO_INIT" -eq 0 ]; then
  if [ -n "$WORKSPACE_NAME" ]; then
    TASK_TRACKER_PROFILE=orchestrator npm run init:host -- --workspace "$WORKSPACE_NAME"
  else
    TASK_TRACKER_PROFILE=orchestrator npm run init:host
  fi
fi

mkdir -p "$PLIST_DIR"
if [ "$DRY_RUN_PLIST" -eq 0 ]; then
  mkdir -p "$LOG_DIR"
fi

render_plist() {
  local template="$1"
  local output="$2"
  "$NODE_BIN" -e "
    const fs = require('fs');
    const [tplPath, outPath, repoDir, nodeBin, logDir] = process.argv.slice(1);
    const content = fs.readFileSync(tplPath, 'utf8')
      .split('__REPO_DIR__').join(repoDir)
      .split('__NODE_BIN__').join(nodeBin)
      .split('__LOG_DIR__').join(logDir);
    fs.writeFileSync(outPath, content, 'utf8');
  " "$template" "$output" "$REPO_DIR" "$NODE_BIN" "$LOG_DIR"
}

SERVER_PLIST="$PLIST_DIR/com.task-tracker.server.plist"
ARCHIVE_PLIST="$PLIST_DIR/com.task-tracker.archive-done.plist"
render_plist "$SCRIPT_DIR/com.task-tracker.server.plist.template" "$SERVER_PLIST"
render_plist "$SCRIPT_DIR/com.task-tracker.archive-done.plist.template" "$ARCHIVE_PLIST"

echo "已產生 launchd plist："
echo "  - $SERVER_PLIST"
echo "  - $ARCHIVE_PLIST"

if [ "$DRY_RUN_PLIST" -eq 1 ]; then
  exit 0
fi

UID_NUM="$(id -u)"
echo ""
echo "啟動與管理指令："
echo "  launchctl bootstrap gui/${UID_NUM} \"$SERVER_PLIST\""
echo "  launchctl bootstrap gui/${UID_NUM} \"$ARCHIVE_PLIST\""
echo "  launchctl kickstart -k gui/${UID_NUM}/com.task-tracker.server"
echo "  launchctl bootout gui/${UID_NUM}/com.task-tracker.server"
