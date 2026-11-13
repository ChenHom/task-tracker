# 自架 LLM 推論端點清冊（唯讀）

盤點日期：2026-11-13。這是季度重跑基線，不是安全合規結論；未使用真實 secret，也未發送推論請求。

## 可重跑檢查

```sh
rg -n -i --hidden --glob '!node_modules/**' --glob '!.git/**' 'Ollama|OLLAMA_HOST|11434|llama\.cpp|vLLM' <repo>
rg -n -i --hidden --glob '!node_modules/**' --glob '!.git/**' 'tools?|tool_calls?|function_calling' <repo>
ss -ltnp
curl -sS -o /tmp/llm-tags -w '%{http_code}\n' --connect-timeout 3 --max-time 5 http://127.0.0.1:11434/api/tags
curl -sS -o /tmp/llm-167-tags -w '%{http_code}\n' --connect-timeout 3 --max-time 5 http://192.168.50.167:11434/api/tags
curl -sS -o /tmp/llm-167-version -w '%{http_code}\n' --connect-timeout 3 --max-time 5 http://192.168.50.167:11434/api/version
```

本輪對指定路徑執行兩組 `rg`：`/home/hom/services/rag-stack`、`/home/hom/services/ai-quota`、`/home/hom/services/stock/tw-day-trading`、`/home/hom/services/job-risk-radar` 可讀；`/home/hom/code/game1`、`/home/hom/services/owner-team-report` 不存在或不可讀，列為未涵蓋。輸出重點：rag-stack 有 Ollama compose／embedding client；job-risk-radar 有 `OLLAMA_BASE_URL` 與 Ollama HTTP client；tw-day-trading 有 MCP tools，但本次掃描未證明其呼叫 Ollama；ai-quota 未找到上述端點關鍵字。tool calling 的命中只代表程式／文件文字存在，不代表端點已啟用。

## 端點清冊

| 端點／綁定 | 網段與驗證層 | 呼叫方／tool calling | 管理方式、執行權限 | 讀回與限制 |
|---|---|---|---|---|
| 本機 `127.0.0.1:11434` | loopback；網路層限制；應用層 UNKNOWN | task-tracker 的 owner-team report 流程可能呼叫；tool calling UNKNOWN | 管理方式、執行帳號、設定路徑 UNKNOWN；需本機 owner 讀回 | `ss -ltnp` 顯示 LISTEN；`GET /api/tags` 成功。未做推論請求。 |
| `192.168.50.167:11434` | LAN；應用層未見驗證（僅 GET 實測） | rag-stack／embedding 呼叫方；`/api/tags` 列出 tools capability，但呼叫方 tool calling 狀態 UNKNOWN | 文件記載 `rag-ollama`、Windows `ragsvc`／排程；執行權限與設定可寫性 UNKNOWN，需 GPU 主機 owner 讀回 | `GET /api/tags` HTTP 200，列出 `gemma4:12b`、`embeddinggemma:latest`；`GET /api/version` HTTP 200，回 `{"version":"0.40.16"}`。 |
| `192.168.50.105:11434` | LAN；驗證層 UNKNOWN | rag-stack 文件曾記 embedding endpoint；tool calling UNKNOWN | 管理方式、執行帳號、設定路徑 UNKNOWN；需摘要主機 owner 讀回 | `GET /api/tags` connection refused；固定 8000、8080 亦 refused。不能據此判定主機無服務。 |
| job-risk-radar `OLLAMA_BASE_URL`（預設 `http://localhost:11434`） | 依部署綁定 UNKNOWN；應用層由程式證據 UNKNOWN | `createOllamaHttpClient`／analysis step；tool calling UNKNOWN | repo 只證明環境變數與 client，服務管理／執行權限 UNKNOWN | 只做 repo 檔案掃描，未對該 repo 的 runtime 發請求。 |

## 網路限制、資料流與重評

本輪只有單一執行來源，無法代表「非白名單來源」實測拒絕，因此網路層拒絕驗證記為未完成；不可把 loopback／LAN 綁定推論成 ACL 已驗證。重評條件是能從非白名單來源取得一次唯讀 GET，並保留來源、時間、HTTP 結果與服務端記錄。

目前沒有證據可填寫故障時 fail-open／fail-close、設定檔可寫權限、保存／刪除責任；上述欄位均維持 UNKNOWN。各主機 owner 可用以下唯讀指令補證據：`ss -ltnp`、服務／排程的唯讀狀態查詢、`getfacl` 或等價權限讀回，以及防火牆規則的唯讀匯出；不要記錄 secret。

已知限制：`systemctl --user` 在本執行環境回報 `Failed to connect to bus: No data available`，無法確認本機 systemd owner；`192.168.50.167` 的 Windows 排程／防火牆未能遠端讀回。以上不影響本輪 repo 掃描與指定 GET，但需要 owner 補證據後才能完成季度基線。
