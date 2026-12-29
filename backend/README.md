# 私人後端

跑在 Cloudflare Workers 的私人版訓練台。輸入密碼後才看得到頁面和資料。頁面就是 repo 根目錄的 `index.html`，每次部署自動帶上最新版。

| 內容 | 放在哪裡 |
| --- | --- |
| 程式碼 | 這個公開 repo，不含任何密碼或金鑰 |
| 登入密碼、日後的 Garmin 與 AI 金鑰 | Cloudflare 的 Secret，存入後看不到內容 |
| 騎乘紀錄、登入狀態 | Durable Object 內的 SQLite 資料庫，沒有公開入口 |

## 第一次部署

1. 註冊 [Cloudflare](https://dash.cloudflare.com/sign-up)，使用 Workers Free 方案。
2. 到 [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → **Create application** → **GitHub**，只授權並選擇 `My-trainer`。
3. 專案名稱填 `my-trainer`（必須和 `wrangler.jsonc` 相同），Root directory 填 `backend`，Build command 留空，Deploy command 維持 `npx wrangler deploy`，然後按 **Save and Deploy**。
4. 到 Worker 的 **Settings → Variables and Secrets → Add**，類型選 **Secret**，名稱填 `APP_PASSWORD`，值用密碼管理器產生至少 20 個字元的隨機密碼，再按 **Deploy**。沒設定之前，網站會全部鎖住。
5. 開啟 Worker 的 `workers.dev` 網址並登入，再到 `/status` 確認顯示「後端正常」。

之後推到 `main` 就會自動部署。

## AI 教練

登入後開啟 `/coach`。它用 [Garmin Connect 個人 API](https://developer.garmin.com/gc-developer-program/personal/personal-faq/)（唯讀）讀取一年內的活動摘要和近期的睡眠、HRV、安靜心率、最大攝氧量、體重，由程式算出現況，再交給 Claude 規劃方向和四週菜單。

在 Worker 的 **Settings → Runtime variables and secrets** 新增兩個 **Secret**（不是 Builds 裡的那一組）：

| 名稱 | 來源 |
| --- | --- |
| `GARMIN_API_KEY` | [Garmin 個人 API 金鑰](https://connect.garmin.com/app/settings/personalApiToken)，最長一年，到期要換 |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com/settings/keys)，依用量計費；沒設定時仍可看數據分析 |

- 活動名稱、GPS 位置和姓名不會存入資料庫，也不會送給 Claude。送出的是統計數字，以及你填寫的目標和補充。
- 瓦數、時數和 TSS 由程式計算，並檢查 AI 排的日期、天數和時數；不符合時會列在菜單上方。
- 同步和產生菜單在背景執行。菜單每天最多產生 5 次，失敗也算一次。

## 登入

- 每台裝置登入一次，有效 90 天。
- 同一個來源輸錯 10 次，鎖定 15 分鐘。
- 更換 `APP_PASSWORD` 後，所有裝置都要重新登入。

## API

除了登入以外都需要登入狀態，寫入只接受同一個網站送出的請求。

| 路徑 | 用途 |
| --- | --- |
| `GET /api/rides?before=<毫秒時間>` | 依時間由新到舊，每次最多 50 筆，不含逐秒數據 |
| `GET /api/rides/<id>` | 單筆完整紀錄 |
| `PUT /api/rides/<id>` | 新增或覆寫：`{ "startedAt": 毫秒時間, "summary": {}, "samples": [] }`，上限 1.9 MB |
| `DELETE /api/rides/<id>` | 刪除 |
| `GET /api/coach?today=<日期>` | 作業狀態、現況分析和菜單 |
| `PUT /api/coach/profile?today=<日期>` | 儲存目標和可騎時間 |
| `POST /api/coach/sync?today=<日期>`、`POST /api/coach/plan?today=<日期>` | 開始同步或產生菜單，立即回應 202 |

`summary` 和 `samples` 的欄位還沒定案，訓練台頁面目前也還不會呼叫這些 API。

## 本機開發

需要 Node.js 22.19 以上。

```sh
npm ci
echo 'APP_PASSWORD=只給本機用的二十個字元以上密碼-local-only' > .dev.vars   # 已排除在 git 之外
npm run dev
npm test
```
