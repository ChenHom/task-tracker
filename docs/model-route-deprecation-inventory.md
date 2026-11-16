# AI 模型 ID 與淘汰公告盤點

盤點日期：2026-11-16（Asia/Taipei）

## 結論摘要

本輪只做唯讀盤點，沒有修改程式、設定、金鑰，也沒有執行 `npm run sim` 或任何 sweep。

既有設計文件 [2026-09-26-sim-model-route-update-design.md](superpowers/specs/2026-09-26-sim-model-route-update-design.md) 描述的是 `user04: gpt-5.4-mini -> gpt-5.6-luna` 與 Owner opening `claude-sonnet-5 -> claude-opus-5-5`。目前 task-tracker 實際程式已是 `user04/user05: gpt-5.6-luna`，但 Owner 全情境共用 `claude-sonnet-5-5`；因此該設計文件是歷史變更基線，不可直接當作目前路由清冊。

目前在本 repo 可直接查證的正式路由：

| repo／檔案 | 路由／模型 | 呼叫方式 | 公告通知收件人 | 覆核狀態 | 後端路由驗收 | 前端畫面驗收 | 來源與實際行為不一致 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| task-tracker `sim/run.ts` | user02/04/05/06：Codex `gpt-5.6-*`；Owner：Claude `claude-sonnet-5-5`，fallback Codex `gpt-5.6-sol` | CLI | 未查證 | 程式碼已查證；官方淘汰狀態待對應 CLI 文件確認 | 既有 `sim/run.test.ts` route assertions；本 task 不改 code | 未查證（此路由不由前端選擇） | 未查證；無已核實第三方案例 |
| task-tracker `src/agent.ts` | Owner `claude-sonnet-5-5` / `gpt-5.6-sol`；members `gpt-5.6-sol/terra/luna` | production adapter／CLI route | 未查證 | 程式碼已查證；官方淘汰狀態未查證 | production tests 只驗 route wiring，未見公告自動核對 | 未查證（未見前端模型選擇） | 未查證；無已核實第三方案例 |
| task-tracker `sim/production/runner.ts` | Owner 預設 `gpt-5.6-sol`（`SIM_PROD_OWNER_MODEL` 可覆寫）；member 預設 `gpt-5.6-terra`（`SIM_PROD_MEMBER_MODEL` 可覆寫） | production Codex CLI；實際部署是否設定 env 覆寫未查證 | 未查證 | 程式碼已查證；官方淘汰狀態與部署 env 未查證 | production tests 只驗 route wiring，未見公告自動核對 | 未查證（未見前端模型選擇） | 未查證；無已核實第三方案例 |
| local-rag-gateway | `nomic-embed-text`、`qwen2.5:7b-instruct-q5_K_M` | Ollama 本機 HTTP | 未查證 | repo 設定已查證；非三家雲端淘汰頁範圍 | 無模型淘汰驗收 | 未查證 | 未查證；無已核實第三方案例 |
| job-risk-radar | `OLLAMA_MODEL || gemma4:e4b` | Ollama 本機 HTTP | 未查證 | repo 程式碼已查證；非三家雲端淘汰頁範圍 | 無模型淘汰驗收 | 未查證 | 未查證；無已核實第三方案例 |

「來源與實際行為不一致」欄只接受已知第三方案例及其連結；本輪沒有查到可核實案例，因此不把測試缺口寫成案例。

補充：production／Goal 路由也可能由資料庫 `agents.primary_model`／`fallback_model` 設定；`src/agent.ts` 定義欄位，`sim/goalCoordinator.ts:118` 讀取 Owner route。因此程式碼 grep 看不到正式環境實際使用的 ID；本輪未唯讀查詢正式 `agents` 表，該值未查證。

## 既有文件對照

可重跑：

```sh
rg -n -i --glob '!node_modules/**' --glob '!dist/**' \
  'gpt-|claude-|gemini-|\bo[0-9]\b|model|MODEL' \
  src sim docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md
```

實際對照結果（2026-11-16；指令以 `head -60` 限制輸出，以下逐行保留該次實際輸出）：

```text
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:1:# Sim Model Route Update Design
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:5:Update two explicit model routes in the legacy sim harness so they match the currently available CLI models:
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:7:- Route `user04` work from Codex `gpt-5.4-mini` to `gpt-5.6-luna`.
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:8:- Route Owner opening and ideation work from Claude `claude-sonnet-5` to `claude-opus-5-5`.
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:12:Change only `MEMBER_RUNNERS` for `user04` and `OWNER_OPEN_MODEL` in `sim/run.ts`. Keep Owner review, safe discussion, notification, fallback, effort, tools, timeouts, and every other member route unchanged.
docs/superpowers/specs/2026-09-26-sim-model-route-update-design.md:18:Add focused assertions to `sim/run.test.ts` for the `user04` work model and Owner opening model. Follow red-green verification, then run:
sim/trace.test.ts:5:  run_id: 'tick-1', session_id: null, task_id: 't1', actor: 'coordinator', model: null, round: null,
sim/trace.test.ts:62:    db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
sim/trace.test.ts:66:    // 舊：[阿凱-r1] 開始（codex/gpt-5.6-terra）
sim/trace.test.ts:67:    ['session.started [阿凱-r1] codex/gpt-5.6-terra retry=0',
sim/trace.test.ts:68:      fixture({ event: 'session.started', actor: '阿凱-r1', detail: 'codex/gpt-5.6-terra retry=0' })],
src/agent.test.ts:44:  primaryModel: 'Gemini 3.7 Flash (High)',
src/agent.test.ts:47:  { adapter: getAgent(member.agent_id, db)?.primary_adapter, model: getAgent(member.agent_id, db)?.primary_model },
src/agent.test.ts:48:  { adapter: 'agy', model: 'Gemini 3.7 Flash (High)' },
src/agent.test.ts:77:db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
src/agent.test.ts:79:db.prepare('INSERT INTO workspace_members_read_model (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
src/agent.test.ts:88:    adapter: attempt === 'fallback' ? 'claude' : 'codex', model: 'm', attempt,
sim/goalAdapters.test.ts:8:const input: AdapterInput = { prompt: 'do work', cwd: '/tmp/work', model: 'model-1' };
sim/goalAdapters.test.ts:10:  command: 'agy', args: ['--model', 'model-1', '--mode', 'accept-edits', '--print', 'do work'], cwd: '/tmp/work',
sim/goalAdapters.test.ts:13:  command: 'claude', args: ['-p', 'do work', '--model', 'model-1', '--allowedTools', ''], cwd: '/tmp/work',
sim/goalAdapters.test.ts:74:  assert.strictEqual(denied.attempt, 'primary', 'AGY permission failure 不得換另一個 AGY model 重試');
sim/goalAdapters.test.ts:88:    { runner: 'codex', model: 'm' },
sim/escalateNotify.test.ts:18:CREATE TABLE tasks_read_model (
sim/escalateNotify.test.ts:23:db.prepare("INSERT INTO tasks_read_model (task_id, title) VALUES ('t1', '[BUG] guard 卡住')").run();
src/member.test.ts:56:// ── seedOwner：invited + joined → read model 有 Owner ──
src/member.test.ts:60:// ── 生命週期：invite（未 joined 不進 read model）→ join → role_changed → removed ──
src/member.test.ts:65:assert.strictEqual(getMemberRole(WS, 'bob', db), 'Member', 'joined 後 read model 應有 Member');
src/member.test.ts:71:assert.strictEqual(getMemberRole(WS, 'bob', db), null, 'removed 後應從 read model 消失');
src/mainDiscussion.test.ts:26:db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
src/mainDiscussion.test.ts:36:  'INSERT INTO workspace_members_read_model (workspace_id, user_id, role, joined_at)',
src/mainDiscussion.test.ts:47:  'INSERT INTO tasks_read_model (task_id, workspace_id, title, status, priority, version)',
src/mainDiscussion.test.ts:188:const taskCountBefore = (db.prepare('SELECT COUNT(*) c FROM tasks_read_model').get() as { c: number }).c;
src/mainDiscussion.test.ts:209:  (db.prepare('SELECT COUNT(*) c FROM tasks_read_model').get() as { c: number }).c,
src/notification.ts:103:    `SELECT m.user_id FROM workspace_members_read_model m
src/notification.ts:131:        `INSERT INTO notifications_read_model
src/notification.ts:140:      .prepare('UPDATE notifications_read_model SET read_at = ? WHERE notification_id = ?')
src/notification.ts:146:      .prepare('DELETE FROM notifications_read_model WHERE source_task_id = ?').run(taskId);
src/notification.ts:161:         FROM notifications_read_model
src/notification.ts:224:         FROM notifications_read_model
src/notification.ts:229:         .prepare('SELECT COUNT(*) AS c FROM notifications_read_model WHERE recipient_id = ?')
src/notification.ts:238:         FROM notifications_read_model
src/notification.ts:252:         FROM notifications_read_model
```

這是該命令的完整前 60 行，不是摘要或以省略號改寫的代表行。

- 設計文件列出的 `gpt-5.4-mini` 與 `claude-sonnet-5` 只出現在歷史設計文字，未出現在目前 `sim/run.ts` 主要 route 定義。
- 目前 `sim/run.ts` 的 user04 與 user05 都是 `codex/gpt-5.6-luna`。
- 目前 Owner route 是 `claude/claude-sonnet-5-5`，fallback 是 `codex/gpt-5.6-sol`；這與設計文件的 Owner opening `claude-opus-5-5` 不一致，且程式註解表示同一路由涵蓋開場、中場、收尾、repair、巡檢。
- `src/agent.ts` 的 production agent definitions 與上述現行 route 一致；本輪沒有證據顯示它已接到公告／淘汰自動檢查。

跨 repo 第一輪搜尋指令：

```sh
rg -n -i --hidden --glob '!**/node_modules/**' --glob '!**/.git/**' \
  --glob '!**/dist/**' --glob '!**/.venv/**' --glob '!**/sim-logs/**' \
  'gpt-[0-9]|claude-[a-z0-9.-]+|gemini-[a-z0-9.-]+|\bo[0-9]\b|OLLAMA_MODEL|model' \
  /home/hom/code /home/hom/services
```

實際命中（排除模板、Codex log 與 node_modules 後的代表性結果）：

- `/home/hom/code/task-tracker/sim/run.ts`、`src/agent.ts`：Codex `gpt-5.6-sol/terra/luna`、Claude `claude-sonnet-5-5`。
- `/home/hom/services/local-rag-gateway/.env`、`init.env`、`rag_gateway/app/main.py`：Ollama `nomic-embed-text`、`qwen2.5:7b-instruct-q5_K_M`。
- `/home/hom/services/job-risk-radar/src/app/composition-root.ts`：Ollama `process.env.OLLAMA_MODEL || 'gemma4:e4b'`。
- 其他命中包含文件模板、測試 placeholder 或歷史工具文字，不能在沒有執行路徑證據時列為正式模型 route；本輪標為未查證，不推測。

## 官方淘汰頁（2026-11-16 重讀）

| 廠商 | 官方頁 | 本次讀取結果 | 覆核狀態 |
| --- | --- | --- | --- |
| Anthropic | https://docs.anthropic.com/en/docs/about-claude/model-deprecations | 頁面說明 Active／Legacy／Deprecated／Retired，並列出退休日與替代品；本次頁面列出 `claude-sonnet-5`，但未列出 `claude-sonnet-5-5`，後者狀態未查證 | 官方頁已逐字讀取；CLI route 對應未查證 |
| OpenAI | https://platform.openai.com/docs/deprecations | 本次搜尋未取得可穩定讀取的官方淘汰頁內容；不能以 pricing 或模型快取推論淘汰狀態 | 未查證 |
| Google | https://ai.google.dev/gemini-api/docs/deprecations | 頁面說明 Gemini API stable／preview 的 shutdown schedule 與 replacement；本 repo 盤點到的 `gemma4:e4b` 是 Ollama 本機模型，不屬於 Gemini API 清單 | 官方頁已讀取；本機 Ollama route 非此頁範圍 |

## 靜默改導向與遷移驗收缺口

高優先觀察：Google 頁面的 deprecation 是 API endpoint shutdown；若供應商在 shutdown 前改導向，單靠 HTTP 成功或既有 route wiring 測試可能看不到行為改變。現有 task-tracker tests 沒有對三家官方公告頁、模型 metadata、回應模型識別或 CLI 可用性做週期性核對。這是盤點結果，不在本 task 新增 gate。

本次 `gemini-2\.5` 查詢（`rg -n 'gemini-2\.5' /home/hom/code /home/hom/services -g '!node_modules' -g '!*.lock' | head -20`）有命中，但不在 task-tracker route：

```text
/home/hom/services/serena/scripts/agno_agent.py:19:model = Gemini(id="gemini-2.5-pro-exp-03-25")
/home/hom/services/openclaw-clone/src/config/config.web-search-provider.test.ts:36:          model: "gemini-2.5-flash",
/home/hom/services/openclaw-clone/src/config/schema.help.ts:671:  "tools.web.search.gemini.model": 'Gemini model override (default: "gemini-2.5-flash").',
/home/hom/services/openclaw-clone/src/config/types.tools.ts:479:        /** Model to use for grounded search (defaults to "gemini-2.5-flash"). */
/home/hom/services/openclaw-clone/docs/tools/gemini-search.md:44:            model: "gemini-2.5-flash", // default
/home/hom/services/openclaw-clone/docs/tools/gemini-search.md:85:The default model is `gemini-2.5-flash` (fast and cost-effective). Any Gemini
/home/hom/services/openclaw-clone/ui/src/ui/views/agents-utils.test.ts:55:            fallbacks: ["google/gemini-2.5-pro", "openai/gpt-5.2-mini"],
/home/hom/services/openclaw-clone/ui/src/ui/views/agents-utils.test.ts:67:            model: "google/gemini-2.5-flash",
/home/hom/services/openclaw-clone/ui/src/ui/views/agents-utils.test.ts:75:      "google/gemini-2.5-flash",
/home/hom/services/openclaw-clone/ui/src/ui/views/agents-utils.test.ts:76:      "google/gemini-2.5-pro",
/home/hom/services/openclaw-clone/src/agents/context.ts:251:// "google/gemini-2.5-pro" stored as a raw catalog entry).
/home/hom/services/openclaw-clone/src/agents/context.ts:332:    // (e.g. "google/gemini-2.5-pro" → ref.provider = "google"), the inferred provider would
/home/hom/services/openclaw-clone/src/agents/context.ts:358:    // fallback with model="google/gemini-2.5-pro"), the inferred provider would
/home/hom/services/openclaw-clone/src/agents/context.ts:359:    // construct "google/gemini-2.5-pro" as the qualified key which accidentally
/home/hom/services/openclaw-clone/src/agents/context.ts:371:    // (e.g. "google/gemini-2.5-pro") this IS the raw discovery cache key.
/home/hom/services/openclaw-clone/src/agents/model-selection.test.ts:836:    expect(normalizeModelSelection({ primary: "google/gemini-2.5-flash" })).toBe(
/home/hom/services/openclaw-clone/src/agents/model-selection.test.ts:837:      "google/gemini-2.5-flash",
/home/hom/services/openclaw-clone/src/infra/provider-usage.test.ts:352:            "gemini-2.5-pro": {
/home/hom/services/openclaw-clone/src/infra/provider-usage.test.ts:360:          buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.6 }],
```

因此目前只能說：本次盤點範圍內有其他 repo 的 Gemini 2.5 字串，但沒有找到 task-tracker 寫死的 Gemini 2.5 正式 route；這不代表 task-tracker 完全沒用 Google 模型，`agy` adapter 與 `Gemini 3.7 Flash (High)` 出現在 `src/agent.test.ts` 與 `sim/run.test.ts` 的路由／呼叫斷言中。命中項包含測試、文件與模型選擇程式，未在本 task 進一步判定其部署狀態。現有 task-tracker tests 不能抓到其他 repo 的靜默改導向。

下一個最小重評條件：正式模型 route 變更、供應商公告指定既有 ID、CLI／adapter 回報 unknown model，或季度盤點到期。屆時應先補「ID → 呼叫方式 → 官方狀態 → 行為回歸」對照，再決定是否開實作 task。

## 本文件未涵蓋範圍

- 未盤點 task-tracker 前端 bundle、模型下拉選單或 debug fallback；本輪只檢查後端 route 與明確搜尋命中。
- 未盤點 harness、RSSHub、其他 agent／CLI adapter 的完整呼叫路徑；跨 repo 搜尋命中若沒有執行路徑證據均標為未查證。
- 未對每個 repo 做完整依賴、容器映像或部署主機掃描，也未探測 `/v1/models`、CLI 可用性或供應商 API。
- 未取得 OpenAI 官方淘汰頁穩定內容，因此 OpenAI ID 的官方狀態、通知收件人與行為驗收均維持未查證。
- 未建立自動公告核對、遷移 gate、回歸測試或前端人工驗收；這些屬後續實作範圍。
