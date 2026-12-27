# AI 事故熱點分析與即時預警系統 (原型)

本專案為「AI 分析車輛事故熱點與即時預警系統」的前端原型，依系統分析與設計文件實作。

## 執行方式

本版本必須透過本機伺服器開啟（例如 VS Code Live Server，或在本目錄启动任一靜態伺服器後瀏覽 `http://localhost:<port>/index.html`）。直接雙擊以 `file://` 開啟會因瀏覽器安全性無法 `fetch` 本機資料庫，畫面會提示「請透過本機伺服器（localhost）開啟此網頁」。Leaflet / OSM 圖磚、OSRM 路線仍需連網。

## 資料來源（直接讀取 SQLite 資料庫）

本版本**不使用任何由資料庫匯出的 `.js` / `.json` 靜態資料檔**。瀏覽器端以 [sql.js](https://sql.js.org/) 直接 `fetch('./accidents.db')` 取得原始資料庫（轉為 `ArrayBuffer` → `new Uint8Array()` → `new SQL.Database(buf)`），啟動時直接查詢下列既有資料表：

- `traffic_accidents`：台中市 2026 年 8 月交通事故，共 93,355 筆
- `DBSCAN_RESULTS`：DBSCAN 聚類結果（DB 內 radius 欄位為 80.0），共 4,013 個熱點
- `AI_ANALYSIS`：AI 分析文字（15 個重點熱點）
- `severity_type` / `visibility_type`：受傷類型與視線障礙代碼字典

資料庫檔案：`accidents.db`（原始檔，直接讀取，不經轉檔或 Base64 內嵌）。`vendor/sql-wasm.js` 為 sql.js 載入器，`vendor/sql-wasm.wasm` 為其 WebAssembly 檔（由 `initSqlJs({ locateFile: file => './vendor/' + file })` 自動載入）。

### 更新資料庫

直接替換根目錄的 `accidents.db` 即可（不需重新產生任何內嵌資料），重新整理網頁便會讀取新資料。

### 社群回報接收端（寫入 user_report）

前端 `addReport()` 仍以 `localStorage.trafficReports` 為本機紀錄，並同時 best-effort POST 到本機接收端，將回傳寫入 `accidents.db` 的 `user_report` 資料表（不混入 `traffic_accidents`）。

啟動接收端（另開終端機，需保持執行）：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\report_receiver.ps1 -Port 8787
```

- `GET http://127.0.0.1:8787/api/health`
- `POST http://127.0.0.1:8787/api/user-report`（JSON：`id,type,description,lat,lng,confidence,status,createdAt,deviceId`）
- `DELETE http://127.0.0.1:8787/api/user-report/<id>`（亦相容 `DELETE /api/user-report?id=<id>`）
- CORS 預檢 `OPTIONS` 回 204，允許 `GET, POST, DELETE, OPTIONS` 與 `Content-Type`。
- 接收端會自動確保 `user_report` schema（`lat/lng REAL`、`id PRIMARY KEY`）、驗證必填欄位與經緯度範圍、以參數化 SQL + `ON CONFLICT(id) DO UPDATE` 冪等寫入，並回傳 `inserted/updated` 結果；刪除則在交易內以 `DELETE FROM user_report WHERE id = ?` 執行，存在回 200 `{"ok":true,"deleted":1,...}`、不存在回 404 `deleted:0`、空/無效 id 回 400。
- 前端popup「刪除」按鈕維持 `localStorage` 刪除流程，並 best-effort 呼叫 DELETE API；接收端沒開或回 404 只記 console 提示，不阻斷 UI。
- 批次匯入外部 CSV/JSON 可用 `python .\scripts\import_user_report.py --db .\accidents.db --source .\scripts\sample_data\user_reports.sample.csv`。

本機 DELETE 測試：
```powershell
curl.exe -s -i -X DELETE http://127.0.0.1:8787/api/user-report/R2000000000001
curl.exe -s -i -X DELETE "http://127.0.0.1:8787/api/user-report?id=R2000000000001"
```

## 功能

- 直接查詢 SQLite：`DBSCAN_RESULTS` 熱點、`AI_ANALYSIS` 分析文字、字典表
- 紅/黃/綠風險熱點（漸層圓形、無邊框，依 `DBSCAN_RESULTS.risk` 欄位）
- 依行政區、風險等級篩選
- GPS 即時定位 + 接近熱點/社群回報時語音預警（Web Speech API, zh-TW）；所有播報收斂至單一 FIFO 佇列、不中斷正在播報的句子，狀態以 `hotspot:<id>` / `report:<id>` 獨立追蹤，離開警戒半徑 + 20m 緩衝且逾 20 秒冷卻後重置，可重複觸發；僅逾時卡死或手動關閉語音時重置佇列
- AI 分析結果一併納入語音警示與詳情面板
- 沿道路模擬行車（OSRM），以按鈕/方向鍵手動步進
- 即時路況社群回報（localStorage、頻率限制、可刪除；接收端啟動時同步寫入 `user_report`）
- 熱點詳細卡片（熱點編號、事故數、座標、尖峰時段、死亡/受傷、受傷類型、視線障礙、行政區、時段分布）
- 側邊欄收合、深色/淺色模式

## 結構

- `index.html` 主頁面
- `style.css` 樣式
- `app.js` 應用邏輯（含資料庫載入與查詢、回報 API 同步）
- `accidents.db` SQLite 原始資料庫（直接 `fetch('./accidents.db')`，含 `user_report` 表）
- `vendor/sql-wasm.js` sql.js 載入器
- `vendor/sql-wasm.wasm` sql.js WebAssembly
- `scripts/report_receiver.ps1` 本機 HTTP 接收端（POST/DELETE 同步 `user_report`）
- `scripts/import_user_report.py` CSV/JSON 批次匯入腳本
- `scripts/sample_data/` 範例來源檔、`scripts/backups/` 自動備份目錄

## 備註

- 所有前端檔案皆為 ASCII（中文以 HTML entities / JS `\uXXXX` 表示），避免跨裝置編碼問題。
- 熱點編號顯示格式為 `H` + 至少三位數（例如 H000、H001、H4019）。
- 受傷類型、視線障礙名稱直接來自資料庫字典表（`severity_type`、`visibility_type`），不再寫死於程式碼。
- sql.js 為 MIT 授權（https://github.com/sql-js/sql.js）。
