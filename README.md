# TWSTOCK 台股即時看盤與模擬交易應用程式

免外部相依套件（僅需 Node.js >= 22），結合 **證交所 TWSE / 櫃買中心 TPEx 即時行情 API**、**每秒更新 SSE 即時看盤 Web Dashboard**、**本地 SQLite 虛擬資金與模擬撮合引擎**，以及**可在應用程式開啟時直接操控的 CLI / 互動式終端機**。

## 快速啟動

於 `C:\Users\USER\Documents\Tool\twstock-app` 目錄下執行（若執行 `npm link` 後可在任意目錄直接使用 `twstock`）：

```powershell
# 背景啟動應用程式並自動開啟瀏覽器即時看盤畫面
.\twstock.cmd start

# 或前景啟動（方便檢視執行狀態）
.\twstock.cmd serve --open
```

## 應用程式開啟時使用 CLI 即時操作

```powershell
# 自由設定虛擬資金
.\twstock.cmd cash set 5000000       # 直接設定虛擬現金為 500 萬
.\twstock.cmd cash deposit 1000000   # 儲值 100 萬
.\twstock.cmd cash withdraw 500000   # 提領 50 萬
.\twstock.cmd reset --cash 3000000   # 重置所有持倉與紀錄，初始資金設為 300 萬

# 操控開啟中的看盤畫面與自選股
.\twstock.cmd focus 2330             # 切換畫面焦點至台積電 (2330)
.\twstock.cmd watch add 2317         # 加入鴻海到自選股
.\twstock.cmd watch rm 2317          # 移除自選股
.\twstock.cmd quote 2330 --stream    # 在終端機每秒刷新即時行情與五檔

# 模擬買進 / 賣出 / 撤單與紀錄查詢
.\twstock.cmd buy 2330 1 --lot               # 市價買進 1 張 (1000 股)
.\twstock.cmd buy 0050 500 --price 91.5      # 限價 91.5 買進 500 股
.\twstock.cmd sell 2330 1000                 # 市價賣出 1000 股
.\twstock.cmd cancel 3                       # 撤銷委託單 #3
.\twstock.cmd positions                      # 查看持倉與未實現損益
.\twstock.cmd trades                         # 查看買賣成交紀錄
.\twstock.cmd orders                         # 查看委託單
.\twstock.cmd account                        # 查看虛擬資產總覽

# 進入互動式 REPL 模式（連續輸入指令不中斷）
.\twstock.cmd shell

# 調整輪詢頻率（毫秒）與關閉程式
.\twstock.cmd config interval 1000
.\twstock.cmd stop
```
