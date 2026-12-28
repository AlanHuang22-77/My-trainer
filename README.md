# My-trainer
自製自行車訓練台軟體，目前支援 Garmin Tacx NEO 2T Smart（FE-C over BLE）。

- 開啟：<https://alanhuang22-77.github.io/My-trainer/>（iPad 請用 Bluefy，電腦請用 Chrome 或 Edge）
- 沒有訓練台時，可用頁面上的「模擬模式」
- 測試：`node --test test/protocol.test.mjs`

- 心率：可連接任何標準藍牙心率裝置，例如開啟「廣播心率」的 Garmin 手錶
- 體重：用來計算 W/kg 並送給訓練台模擬坡度，只存在你的瀏覽器

- 私人後端（登入、金鑰、騎乘紀錄）：見 [backend/README.md](backend/README.md)
