# task-tracker 個資欄位與流向一頁快照

> 查核時間：2026-11-25（Asia/Taipei）。範圍限本 repo 的原始碼與既有盤點文件；
> 未讀取附件內容、正式日誌內容、cookie／token 值或實際 AI prompt。這是工程風險快照，
> 不是法律意見，也不代表已符合台灣個人資料保護法。

## 快照

| 範圍 | 已查證的欄位與流向 | 風險／缺口 | 查核方法與證據 |
| --- | --- | --- | --- |
| Auth、忘記／重設密碼 | `users` 保存 email、name、password hash；`sessions` 保存 session id、user id、建立與到期時間。每次登入成功或失敗都在 `login_events` 保存嘗試的 email、可選 user id、success、IP、user-agent、時間。重設資料庫只保存 user id、token 的 SHA-256 digest、到期與使用時間；重設成功會使該 user 的 sessions 全部失效。 | `POST /api/auth/forgot-password` 會把含**明文 reset token** 的完整 localhost link 寫到 `console.log`，在 systemd 服務下會進 journal；這是目前最明確的 credential exposure 風險。沒有找到 email 或 password 被另寫入應用 log 的路徑。`login_events` 沒有 retention／清理證據。 | `rg -n "login_events|password_resets|reset link|console\\.|clientIp" src/{schema,auth,server}.ts`；證據：`src/schema.ts` 的三張表、`src/auth.ts` 的 `recordLoginEvent()`／`hashToken()`／`resetPassword()`、`src/server.ts` 的 login／forgot／reset routes。只讀碼，未讀 journal。 |
| 稽核 API | `/api/audit` 直接讀 `event_store`；事件 metadata 可含 actor id、IP、user-agent、request id，且 API 要求該 workspace 的 Admin+。它涵蓋走 event store 的 task／member／workspace 等 domain events。 | 登入成功／失敗只在 `login_events`，忘記／重設密碼直接寫一般資料表，兩者都不在 `/api/audit`。因此 `/api/audit` **不涵蓋**登入失敗或 password reset；權限變更若走 member event 才涵蓋。event store 與 login events 都沒有已查證保存期限。 | `rg -n "getAuditTrail|metadata_json|requestId|recordLoginEvent|resetPassword" src`；證據：`src/audit.ts`、`src/eventStore.ts`、`src/server.ts` request context 與 audit route、`src/auth.ts`。 |
| 附件 metadata、檔案與備份 | DB `attachments` 只存 attachment id、task id、原始檔名、伺服器 UUID 檔名、MIME、size；實體檔固定在 `data/attachments/`。API list 不回 stored name。原始檔名會先取 basename、去控制字元／引號；讀取前要求 UUID 並以 `realpathSync` 檢查仍在附件目錄內。 | schema **沒有 uploader id 與 uploaded_at**，故目前不能從附件 row 回答誰在何時上傳。現有 `docs/backup-restore-drill.md` 的唯讀查核未找到 task-tracker 正式備份鏈路；附件備份位置仍是 `UNKNOWN`。server route 沒有附件專用 access log；nginx／journal 是否記 IP、URL 或檔名及其 retention 未在本 repo 查證。 | `rg -n "attachments|sanitizeFilename|resolveInside|Content-Disposition" src/{schema,attachment,server}.ts`；證據：`src/attachment.ts`、`src/server.ts` attachment routes、`docs/backup-restore-drill.md`。本輪未開附件、未列正式附件目錄。 |
| Browser storage、cookie、錯誤 | Auth cookie 由 server 設定為 `HttpOnly; SameSite=Strict`，可由 `COOKIE_SECURE=1` 加 `Secure`，前端 JS 不讀 cookie。`sessionStorage` 保存 `user_email`、`user_name`、workspace 專案 filter 與 archived toggle；`localStorage` 只保存通知每頁筆數 `notif-page-size`。前端 API wrapper 會把後端 JSON `error` 原樣放進 `Error.message`。 | email 與顯示名稱是可識別資訊，會保留到該 browser tab 的 sessionStorage 被清除／tab 結束；logout 會清兩者。filter key 含 workspace id、value 可含 project id。錯誤訊息會保留 server 回傳的使用者輸入片段風險；本輪未找到前端直接連外 URL、analytics 或監控 SDK。 | `rg -n "localStorage|sessionStorage|document.cookie|https?://|fetch\\(" public --glob '*.js'`；證據：`public/js/state.js`、`public/js/api.js`、`public/js/views/{kanban,notifications}.js`。只查 key 與 request/error 欄位，未讀實際 storage。 |
| 外部 AI prompt 來源 | Legacy member workflow 會送 task id、工作目錄、允許路徑、data scope、驗收條件與留言；Owner review 會送 task id、head SHA、工作目錄、驗收條件的摘要與留言。Goal discussion 會送 objective、success criteria、assignment、最近六則留言、peer contributions 與 allowlist repo 檔案內容。主工作區 notification discussion 會送 actor 顯示名稱／profile、task title／description、來源留言與上下文留言；符合限制的 PNG/JPEG/GIF 會下載到暫存目錄並開放模型讀取，manifest 含 attachment id、MIME、size，不含原始檔名。 | task 標題、描述、留言、repo 內容與圖片附件可能包含個資，會送往設定的外部託管 agent/model。成員 email 用於登入、roster 與 routing；已查 prompt builder 沒有把 email 當固定 prompt 欄位，但自由文字本身仍可能含 email。外部 provider retention、區域與刪除能力不在本 repo 證據範圍。 | `rg -n "memberPrompt|ownerPrompt|buildGoalDiscussionPacket|buildDiscussionPacket|createAttachmentDiscussionContext" sim`；證據：`sim/production/runner.ts`、`sim/goalDiscussion.ts`、`sim/run.ts`。本輪只查 prompt 組裝欄位，未執行 live AI、未讀實際 prompt。 |
| 事故通報與可查驗紀錄 | 可回查資料包括 `login_events`、event store payload／metadata、request id、task-tracker journal，以及 DB／附件現況。既有操作文件提供 `journalctl --user -u task-tracker.service` 查法。 | 沒有從本 repo 找到個資事故的通報 owner、alternate、判斷門檻、受影響者清冊產生程序、對外通報時限或證據保存／legal hold 流程。現有紀錄也無法完整關聯 password reset、某次 login event、session 與後續 domain event。 | `rg -n "incident|通報|legal hold|login_events|request_id|journalctl" docs src deploy`；證據：`docs/operations.md`、`docs/security/incident-response-tabletop-baseline.md`、上述 auth／audit schema。 |

## 最小後續清單

1. 另開小範圍安全修補：停止把明文 password-reset token 寫入 journal；保留本機開發取 token 的安全替代流程與測試。
2. 指定 auth／DB／附件／AI 資料流的 data owner 與 incident primary、alternate；再決定 `login_events`、event store、journal 與備份的保存期限。
3. 若附件需要稽核追溯，另案評估新增 uploader id 與 uploaded_at；不得從缺少的欄位反推操作者。
4. 在啟用或變更外部 AI route 前，維護「送出欄位、provider、區域、retention、刪除管道」清冊；附件仍維持 allowlist、大小上限與暫存清理。

## 可重跑的唯讀查核

```bash
rg -n "login_events|password_resets|reset link|console\\.|clientIp|getAuditTrail|metadata_json" src
rg -n "attachments|sanitizeFilename|resolveInside|Content-Disposition" src docs/backup-restore-drill.md
rg -n "localStorage|sessionStorage|document.cookie|https?://|fetch\\(" public --glob '*.js'
rg -n "memberPrompt|ownerPrompt|buildGoalDiscussionPacket|buildDiscussionPacket|createAttachmentDiscussionContext" sim
rg -n "incident|通報|legal hold|request_id|journalctl" docs src deploy
```

## 法規與本輪限制

- 台灣個資法 2025 修正的**施行日期未定**。
- 事故**通報辦法未定**；本文件不自訂法定時限或門檻。
- task-tracker、主機／備份、外部 AI provider 與對外聯絡的**分工仍有缺口**。
- 本輪沒有讀附件或日誌內容，沒有修改 `src/`、`deploy/`、`sim/`、正式 DB、systemd 或 live AI，也沒有驗證外部 provider 的實際保留政策。
