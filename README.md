# AI 事故熱點分析與即時預警系統 (原型)

本專案為「AI 分析車輛事故熱點與即時預警系統」的前端原型，依系統分析與設計文件實作。

## 執行方式

直接以瀏覽器開啟 `index.html` 即可（需連網以載入 Leaflet / OpenStreetMap / OSRM）。

## 資料來源（直接讀取 SQLite 資料庫）

本版本**不再使用預先產生的 `hotspots.js`**。瀏覽器端以 [sql.js](https://sql.js.org/) 載入 SQLite 資料庫，啟動時直接查詢：

- `traffic_accidents`：台中市 2026 年 8 月交通事故，共 93,355 筆
- `DBSCAN_RESULTS`：DBSCAN 聚類結果（ε=40m, minPts=8），共 4,013 個熱點
- `AI_ANALYSIS`：AI 分析文字（15 個重點熱點）
- `severity_type` / `visibility_type`：受傷類型與視線障礙代碼字典

資料庫檔案：`data/accidents.db`。為了讓 `index.html` 能直接用 `file://` 開啟（瀏覽器基於安全性無法 `fetch` 本機檔案），資料庫以 gzip + base64 內嵌於 `data/db-data.js`，啟動時解壓後交給 sql.js 查詢；`vendor/sqljs-wasm-data.js` 則內嵌 sql.js 的 WebAssembly 檔。

### 更新資料庫

當 `accidents.db` 更新（重新執行 DBSCAN / AI 分析）後，重新產生內嵌資料即可：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-db-data.ps1 -DbPath "C:\path\to\accidents.db"
```

## 功能

- 直接查詢 SQLite：`DBSCAN_RESULTS` 熱點、`AI_ANALYSIS` 分析文字、字典表
- 紅/黃/綠風險熱點（漸層圓形、無邊框）
- 依行政區、風險等級篩選
- GPS 即時定位 + 接近熱點/社群回報時語音預警（Web Speech API, zh-TW）
- AI 分析結果一併納入語音警示與詳情面板
- 沿道路模擬行車（OSRM），以按鈕/方向鍵手動步進
- 即時路況社群回報（localStorage、頻率限制、可刪除）
- 熱點詳細卡片（熱點編號、事故數、座標、尖峰時段、死亡/受傷、受傷類型、視線障礙、行政區、時段分布）
- 側邊欄收合、深色/淺色模式

## 結構

- `index.html` 主頁面
- `style.css` 樣式
- `app.js` 應用邏輯（含資料庫載入與查詢）
- `data/accidents.db` SQLite 原始資料庫
- `data/db-data.js` 內嵌用資料庫（gzip + base64，由 tools 產生）
- `vendor/sql-wasm.js` sql.js 載入器
- `vendor/sqljs-wasm-data.js` sql.js WebAssembly（base64）
- `tools/build-db-data.ps1` 由資料庫重新產生 `data/db-data.js`

## 備註

- 所有前端檔案皆為 ASCII（中文以 HTML entities / JS `\uXXXX` 表示），避免跨裝置編碼問題。
- 熱點編號顯示格式為 `H` + 至少三位數（例如 H000、H001、H4019）。
- 受傷類型、視線障礙名稱直接來自資料庫字典表（`severity_type`、`visibility_type`），不再寫死於程式碼。
- sql.js 為 MIT 授權（https://github.com/sql-js/sql.js）。
