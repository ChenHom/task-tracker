# macOS 安裝與重建指南（`orchestrator` Profile）

這套設定讓你在全新的 macOS 主機上，不帶入舊主機的 `user01~30@test.local`，直接以 **系統管理者 `tenno` + 4 位分工明確的 Agent** 重建一套乾淨的 Task Tracker。

## 1. 帳號與角色分工

以 `TASK_TRACKER_PROFILE=orchestrator` 初始化後，系統只會建立以下 **5 個帳號**（皆為系統內部登入識別，不是可收信信箱）：

| 帳號識別 | 名稱 | 系統／Agent 角色 | 職責 |
| --- | --- | --- | --- |
| `tenno@task-tracker.local` | `tenno` | 系統管理者（人類） | 自動成為全部工作區的 Owner/Admin，管理全部專案、Agent 設定與權限，保留人工介入權 |
| `orchestrator@task-tracker.local` | `主控 Agent` | `owner`（`orchestrator`） | 工作統籌：拆解需求、建立與派發 Task、追蹤進度，依 QA 結果決定結案或退回 |
| `builder@task-tracker.local` | `實作 Agent` | `member`（`implementer`） | 執行開發、提交變更與驗證證據 |
| `qa@task-tracker.local` | `QA Agent` | `member`（`qa`） | 獨立檢查成果、執行測試、回報缺陷，不通過就交回主控 Agent 安排修正 |
| `knowledge@task-tracker.local` | `知識管理 Agent` | `member`（`knowledge`） | 透過外部 RAG 系統與查詢 skill 整理、更新及提供專案文件，保留來源與版本，支援其他 Agent |

典型流程：`需求 → 主控 Agent 拆解派工 → 實作 Agent → QA Agent → 主控 Agent 確認結案`；知識管理 Agent 全程透過外部 RAG skill 提供文件並整理成果。

## 2. 前置需求

- **Node.js ≥ 22.x**（建議安裝 Node 24 LTS，例如 `brew install node@24` 或透過 `nvm`）
- **Git**

## 3. 一鍵初始化與安裝

```bash
git clone https://github.com/ChenHom/task-tracker.git
cd task-tracker

# 建議：指定初始密碼（未指定時 init:host 會自動產生隨機高強度密碼並印出一次）
export TASK_TRACKER_ADMIN_PASSWORD='<自訂系統管理者密碼>'
export TASK_TRACKER_AGENT_PASSWORD='<自訂Agent密碼>'

# 安裝依賴、編譯 TypeScript、重建新主機帳號與主協作工作區，並產生 launchd plist
chmod +x deploy/macos/setup.sh
./deploy/macos/setup.sh --workspace "預設專案"
```

啟動服務（背景常駐）：

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.task-tracker.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.task-tracker.archive-done.plist
```

驗證健康狀態：

```bash
curl -sS http://127.0.0.1:3000/api/health
curl -sS http://127.0.0.1:3000/api/config
```

打開 `http://127.0.0.1:3000`，以 `tenno@task-tracker.local` 登入。

## 4. 使用者與權限管理（CLI）

因無公開註冊介面，新增成員或重設密碼透過 `npm run init:host` 管理（務必帶 `TASK_TRACKER_PROFILE=orchestrator`）：

```bash
# 新增一般人類使用者（未給 --password 會自動產生隨機密碼）
TASK_TRACKER_PROFILE=orchestrator npm run init:host -- --add-user dev@task-tracker.local "開發者"

# 重設任一帳號密碼並清除該帳號所有既有 session
TASK_TRACKER_PROFILE=orchestrator npm run init:host -- --reset-password tenno@task-tracker.local

# 將 4 位 Agent 加入既有工作區（主控為 Admin，其餘三位為 Member）
TASK_TRACKER_PROFILE=orchestrator npm run init:host -- --join-agents <workspace-uuid>
```

當其他人建立新工作區時，`tenno@task-tracker.local` 會由系統自動加入為 `Admin`；啟動時也會將既有 active 工作區中的 `tenno` 自動同步至 `Admin` 以上。

## 5. `launchd` 常用管理指令

```bash
# 程式碼更新後重新編譯並重啟
npm run build
launchctl kickstart -k gui/$(id -u)/com.task-tracker.server

# 查看 log
tail -n 50 ~/Library/Logs/task-tracker.log ~/Library/Logs/task-tracker.err.log

# 停止並卸載
launchctl bootout gui/$(id -u)/com.task-tracker.server
launchctl bootout gui/$(id -u)/com.task-tracker.archive-done
```
