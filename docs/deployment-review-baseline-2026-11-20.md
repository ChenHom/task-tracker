# 跨 repo AI 代理變更到自動部署：唯讀盤點基線

查核時間：2026-11-20（Asia/Taipei）

查核工作區：`/home/hom/code/task-tracker/sim-work/user05`

查核目的：確認本 repo 的部署觸發、driver 代 commit、部署前 gate、服務重啟風險與清單維護邊界。這是唯讀盤點；本次未修改 `src/`、`deploy/`，未啟動 live AI、timer 或正式部署。

## 結論摘要

1. **最小高風險路徑已確認**：`deploy/sim-autodeploy.path` 監看 canonical repo `/home/hom/code/task-tracker/.git/refs/heads/master` 與 `packed-refs`；變更後執行 `sim-autodeploy.service`，再由 `deploy/sim-autodeploy.sh` build、重啟 `task-tracker.service`，最後讀 `/api/health` 的 `rev`。腳本自身不是由工作樹任意路徑搜尋，因此目前盤點到的繞過風險是「誰能改 master ref／canonical repo 或 unit」，不是檔名複製。
2. **部署前 gate 只有 build，不跑測試**：腳本註解與實作均顯示它等待進行中的 sim 後執行 `npm run build`；測試責任留在合併階段。build 失敗不重啟，health readback 不符則回報失敗並維持舊部署標記。
3. **driver 身分可由本地 commit author 觀察，但沒有分支保護證據**：截至本工作區可見的近期 deploy 變更，commit author 為 `bot109 <bot109@bot.com>`；這只能證明 Git 歷史中的 author，不能證明遠端分支保護或人工審查已強制套用。
4. **重啟有短暫中斷風險**：正式 unit 使用 `Restart=always`、`RestartSec=3`，但盤點到的前端／API 降級重試或維護頁不在 `deploy/` 單元定義內。本次未對 localhost live service 做驗收。
5. **RSSHub 與 harness 應列第二階段**：它們不在本 repo 的本次改動範圍；要盤點其 merge/deploy 流程，應另案以各自 repo 的 head、unit、CI 記錄建立證據，不在本文件直接修改。

## 1. 本 repo 的高風險部署路徑

### 已查紀錄與方法

查閱：`deploy/sim-autodeploy.path`、`deploy/sim-autodeploy.service`、`deploy/sim-autodeploy.sh`、`deploy/task-tracker.service`。可重跑：

```sh
nl -ba deploy/sim-autodeploy.path
nl -ba deploy/sim-autodeploy.service
nl -ba deploy/sim-autodeploy.sh
nl -ba deploy/task-tracker.service
```

### 證據

- `deploy/sim-autodeploy.path:5-7` 的兩個 `PathModified` 只指向 canonical repo 的 `master` ref 與 `packed-refs`，並指定 `sim-autodeploy.service`。
- `deploy/sim-autodeploy.service:5-7` 是 oneshot，固定執行 `/home/hom/code/task-tracker/deploy/sim-autodeploy.sh`。
- `deploy/sim-autodeploy.sh:4-15` 預設 repo、state、target service 與 health URL；`cd` 到 repo 後以 `git rev-parse master` 讀目標。
- `deploy/sim-autodeploy.sh:23-39` 最多三次重新讀取 head，build 期間若 head 變動就重試；`npm run build` 失敗會退出且不重啟。
- `deploy/sim-autodeploy.sh:49-72` 正式模式先確認 head 未變，再 `systemctl --user restart task-tracker.service`，讀 `/api/health` 的 `rev`；只有完全相等才寫入 `deployed_rev`。
- 目前看到的腳本沒有依檔名搜尋、複製或 fallback repo 的邏輯；因此「複製／改名部署腳本」不會被 path unit 自動觸發，除非同時修改已安裝 unit、path 或其固定執行目標。這是根據檔案內容的路徑分析，不是對主機權限的完整安全保證。

### 尚未能由 repo 證明的事項

本 repo 不包含遠端 Git provider 的 branch protection、required review、部署帳號 ACL 或 installed unit 的實際啟用狀態；這些必須由 Git provider 與主機上的 systemd 狀態另行提供證據。不能把這份 repo 盤點當成已啟用保護的證明。

## 2. driver 代 commit 與人工檢視

### 已查紀錄與方法

以本地 Git 歷史盤點 deploy 路徑：

```sh
git log --since='2026-09-01' --format='%h|%ad|%an|%ae|%s' --date=iso -- deploy
git log --since='2026-09-01' --stat --oneline -- deploy
```

### 證據與限制

截至查核時間，近期涉及 `deploy/` 的可見紀錄包含 `4d5e180`、`932fbaa`、`6b3224a`、`192e9fc`、`0c19b58`；顯示的 author 均為 `bot109 <bot109@bot.com>`。這能把目前 Git 歷史中的 driver/bot 身分與一般個人 author 區分開，但不代表 author 欄位不可偽造，也沒有顯示 review approval 或 branch protection。

本 repo 的部署腳本本身沒有人工確認步驟；`sim-autodeploy.sh` 只讀 `master`、build、restart、health readback。合併前是否有人審查，應查遠端 PR／CI，而非從 commit author 推論。

## 3. 部署前驗證責任

`deploy/sim-autodeploy.sh` 的 gate 是：等待最多 30 分鐘的 in-flight sim、執行 `npm run build`、確認 build 期間 head 沒變；正式重啟後再用 health `rev` 做 readback。它不執行 `npm test` 或相關測試。`deploy/sim-autodeploy.test.ts` 是腳本的隔離測試，覆蓋 head 在等待後更新時仍 build/restart/readback，但不是部署前全 repo 測試。

可重跑的局部確認：

```sh
npx tsx deploy/sim-autodeploy.test.ts
npx tsc --noEmit
```

合併階段仍需由 CI／driver 負責 `npx tsc --noEmit` 與相關測試；自動部署 gate 不能取代它們。

## 4. 服務重啟風險

### 已查紀錄與方法

```sh
nl -ba deploy/task-tracker.service
rg -n 'retry|maintenance|503|502|health|restart' src public deploy docs
```

### 證據

`deploy/task-tracker.service:6-12` 顯示服務工作目錄、Node entrypoint、`ExecReload`、`Restart=always` 與 `RestartSec=3`。這降低意外退出後的長時間不可用，但 restart 本身仍可能造成短暫連線中斷。此次 repo 盤點未找到可據以宣稱前端有維護頁或 API retry 的完整證據，因此不作此結論。

正式服務健康與實際中斷時間屬部署後巡檢責任；依 task 規則，本次不對 `localhost:3000` 做 live 驗收。

## 5. 第二階段：RSSHub 與 harness

本 task 只盤點 task-tracker repo。RSSHub（`/home/hom/services/RSSHub`）與 harness（`/home/hom/code/harness`）是不同 repo；目前沒有足夠授權與同一份不可變 head 證據可把它們併入本基線。後續若要納入，應各自記錄：canonical repo／branch、merge gate、部署 unit/path、服務 health readback、commit author 與遠端 protection；不應以本 repo 的結果代替。

## 6. 路徑分級清單的維護方式

先在本 repo 維持一份受版本控制的清單，至少分成：

- **高風險**：`deploy/`、systemd unit/path、autodeploy script、CI／workflow、認證與 secrets 設定。
- **中風險**：`src/server.ts`、資料 schema／migration、公開 API contract、健康檢查與反向代理設定。
- **一般**：純測試、內部文件與不改 runtime contract 的說明。

每次新增或修改部署入口、unit、workflow、公開路由或資料 migration 時，同一個 PR 必須更新清單並附可重跑查核指令。CI 可先檢查高風險路徑變更，再要求人工 review；清單本身只能作為 gate 的輸入，不能取代遠端 branch protection。每季或每次部署拓撲改動時，以實際 installed unit、path、CI 設定與 repo 路徑重新對照，並在文件留下查核日期與 head SHA。

## 本次範圍與未查項

- 已查 repo 內部署腳本、unit、path、相關腳本測試與本地 Git 歷史。
- 未查遠端 PR／branch protection、GitHub／GitLab audit log、主機 installed unit 的 live 狀態、RSSHub／harness 的 repo 內容與正式服務 restart 行為。
- 未修改 `src/`、`deploy/`；本次只新增本文件。未執行 `npm run sim`、任何 `sim --sweep` 或正式部署。
