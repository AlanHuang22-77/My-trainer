# My-trainer
自製自行車訓練台軟體，目前支援 Garmin Tacx NEO 2T Smart（FE-C over BLE）。

- 開啟：<https://alanhuang22-77.github.io/My-trainer/>（iPad 請用 Bluefy，電腦請用 Chrome 或 Edge）
- 沒有訓練台時，可用頁面上的「模擬模式」
- 測試：`node --test test/protocol.test.mjs`

可另外連接：

- 心率：任何標準藍牙心率裝置，例如開啟「廣播心率」的 Garmin 手錶
- Shimano Di2：在 E-TUBE PROJECT Cyclist 把按鈕指定為 D-FLY 頻道（Ch.1 加、Ch.2 減、Ch.3 回平路；長按為大步）。協定非官方公開，尚未在實機驗證
