# 無後端連線對戰與遊戲 App GUI 設計參考指南

本文件總結實作與實機除錯過程中驗證過的**通用連線對戰架構**與 **GUI 設計規則**。後續開發其他回合制／多人對戰 App（棋類、卡牌、益智、桌遊等）時，可直接沿用本架構與規則，無需重新設計或重踩相同的坑。

---

## 一、無後端連線對戰實作架構（Public MQTT over WSS）

透過公開免費的 MQTT over WSS（WebSocket Secure）伺服器取代自建遊戲後端，適合中小型、回合制、低頻訊息的雙人或多人對戰 App。

### 1.1 連線線路與自動備援

```ts
export const PUBLIC_BROKERS = [
  { id: 'line1', name: '對戰主線路', url: 'wss://broker.emqx.io:8084/mqtt' },
  { id: 'line2', name: '備用線路',   url: 'wss://test.mosquitto.org:8081/mqtt' },
] as const;
```

**規則：**
- **瀏覽器／WebView 必須使用 `wss://`**（加密 WebSocket），且路徑須保留 `/mqtt`。
- **對玩家隱藏技術名詞**：UI 介面**絕不**出現 `MQTT`、`WSS`、`EMQX`、`Broker`、`WASM`、`Commit-Reveal` 等字眼，統一使用「線上連網對戰」、「對戰主線路／備用線路」、「連線正常」、「線上公平洗牌」。
- **連線超時自動 Failover**：單一線路 `6~6.5 秒` 未連上即自動切換下一條備用線路。
- **使用原生計時器**：`mqtt.js` 建議設定 `timerVariant: 'native'`，避免舊版 WebView 建立 `Blob` Worker 時拋出 `globalThis is not defined`。

---

### 1.2 Topic 命名空間設計

所有 Topic 統一加上 **App 前綴＋版本號**，避免與公開伺服器上其他開發者衝突：

```text
{app-prefix}/v1/
├── lobby/
│   ├── discover                 # 新進入大廳的玩家廣播 DISCOVER 詢問開放中房間
│   └── events                   # 公開房廣播 ROOM_STATUS (open: true / false)
└── rooms/{roomId}/
    ├── control                  # QoS 1: JOIN, COMMIT, NONCE_B, REVEAL_A, READY, RESIGN, DRAW_*, REMATCH_REQ
    ├── moves                    # QoS 1: 每手動作 { matchId, ply, action, stateHash }
    ├── sync                     # QoS 1: 斷線重連補步 SYNC_REQ / SYNC_RES
    └── presence/{clientId}      # QoS 1 + Retain + LWT: { clientId, nickname, online, state, matchId, ts }
```

---

### 1.3 公開房 vs 私人房 & 缺人房間清單

建立房間時提供兩個明確選項（預設**公開房**）：

| 類型 | 是否廣播到大廳清單 | 是否顯示 6 碼房號 | 適用情境 |
| :--- | :---: | :---: | :--- |
| **公開房** | ✅ 是 | ❌ **不顯示** | 開放所有線上玩家一鍵「**參戰**」 |
| **私人房** | ❌ 否 | ✅ **顯示＋分享邀請** | 僅限朋友透過 6 碼房號或 Deep Link 加入 |

**缺人房間清單（`LobbyDirectory`）運作流程：**
1. 房主建立**公開房**後，立即於 `lobby/events` 發布 `ROOM_STATUS { open: true, roomId, hostName, brokerId }`，並每 **4 秒**重播一次作為保活心跳。
2. 房主同時訂閱 `lobby/discover`，收到新玩家查詢時立即回覆一次 `open: true`。
3. 對手一加入房間或房主離開時，立即發布 `open: false` 將該房間從清單下架。
4. 大廳端每 **3 秒**清除超過 **12 秒**未更新的過期房間，避免殘留殭屍房。
5. **UI 防失焦**：房間清單更新時，只更新 `#open-rooms-body` 的 `innerHTML`，**不要**重繪整個彈窗，避免玩家輸入暱稱或房號時失去焦點。

---

### 1.4 公平洗牌與確定性同步（Commit-Reveal）

無後端保存暗牌／牌堆時，若由房主單方面決定亂數種子，房主理論上可能重開直到抽到好牌。採用輕量 **Commit-Reveal** 流程：

```mermaid
sequenceDiagram
    participant H as 房主 (Host)
    participant B as 公開訊息通道
    participant G as 挑戰者 (Guest)

    G->>B: JOIN { nickname, roomId }
    B-->>H: JOIN
    H->>B: COMMIT { matchId, hashA = SHA256(nonceA), hostSeat }
    B-->>G: COMMIT
    G->>B: NONCE_B { matchId, nonceB }
    B-->>H: NONCE_B
    H->>B: REVEAL_A { matchId, nonceA }
    B-->>G: REVEAL_A
    Note over H,G: 雙方各自驗證 SHA256(nonceA) == hashA<br/>計算 gameSeed = SHA256(nonceA + ":" + nonceB)
    Note over H,G: 第 k 步的隨機事件皆由 deriveTurnSeed(gameSeed, k) 產生
    H->>B: MOVE { matchId, ply, action, stateHash }
    B-->>G: MOVE (驗證 legalActions 與 stateHash 一致)
```

**實作注意事項：**
- 提供純 JS **FIPS 180-4 SHA-256 fallback**，避免非 HTTPS 區網開發或舊版環境缺少 `crypto.subtle`。
- 若同時存在 **WASM 引擎**與 **JS 備援引擎**，所有會影響亂數抽樣的步驟（如洗牌、發牌、隨機事件）必須使用**同一套確定性 JS 抽樣公式**，確保跨版本裝置連網時每一步 `stateHash` 100% 一致。
- 每一筆收到的 `MOVE` 都必須通過本地規則引擎的 `isActionLegal()` 與 `ply` 嚴格遞增檢查；若序號不連續或 `stateHash` 不符，自動發送 `SYNC_REQ` 要求重播同步。

---

### 1.5 心跳偵測、Timeout 倒數與重返原房間

只靠底層 TCP/WebSocket 的 LWT（遺囑）是不夠的——手機按 Home 鍵或切到背景時連線未必立即中斷。建議實作以下 **4 層機制**：

| 層級 | 參數 / 做法 | 目的 |
| :--- | :--- | :--- |
| **應用層心跳** | 對局中每 **4 秒**發布 `presence { state: 'online', ts }` | 主動確認對方 App 真的活著 |
| **背景暫離偵測** | 監聽 `document.visibilitychange`，切背景立即發布 `state: 'away'` | 對手 **1 秒內**即可看到黃燈「暫離」 |
| **兩階段 Timeout** | 收到 `away`/`offline` 或連續 **10 秒**無心跳 → 啟動 **30 秒倒數** | 給短暫切畫面／網路抖動緩衝時間；歸零自動判留線方獲勝 |
| **自動保存 & 一鍵重返** | 每手將 `{ role, roomId, matchId, gameSeed, hostSeat, actions[], updatedAtMs }` 存入 `localStorage`（有效 **90 秒**） | 誤按返回或重開 App 後，大廳跳出「回到原房間」橫幅並自動 `SYNC_REQ` 補齊漏步 |

**「放棄」即時通知規則：**
- 玩家在大廳點擊「放棄」未結束對局時，必須臨時連線該房間 `control` 頻道發送 `RESIGN`，再清除本地存檔。
- 留線玩家收到 `RESIGN` 後，**立即停止倒數、清除存檔並直接退回大廳**，同時以 Toast 提示「`對手「XXX」已放棄對局，您獲勝！`」，絕不讓對手空等 30 秒。

---

## 二、Android WebView 整合與跨版本相容規範

### 2.1 虛擬 HTTPS 來源載入內嵌資源

切勿使用 `file://` 直接載入前端。建議實作 `LocalWebAssetHandler` 攔截 `https://appassets.androidplatform.net/` 讀取 APK `assets/web/`：
- 解決 ES Modules 與 Web Worker 的 CORS 限制。
- `.wasm` 明確回傳 `application/wasm` MIME type。
- 提供完整的 HTTPS Secure Context（可使用 `crypto.subtle` 與 `wss://`）。
- 保留 `android:configChanges="orientation|screenSize|..."`，旋轉螢幕時**不重建 Activity／不重載 WebView／不斷線**。

### 2.2 原生橋接介面（`AndroidBridge`）

| 方法 | 說明 |
| :--- | :--- |
| `setOrientation('portrait' \| 'landscape' \| 'auto')` | 大廳鎖定直向、開局自動切換橫向（`SENSOR_LANDSCAPE`） |
| `setFullscreen(boolean)` | 使用 `WindowInsetsControllerCompat` 切換沉浸式隱藏／顯示系統狀態列與導覽列 |
| `copyText(text)` | 複製私人房號到系統剪貼簿 |
| `shareText(title, text)` | 呼叫 Android 原生分享表單（搭配自訂 Deep Link，例如 `myapp://join?room=XXXXXX`） |

**返回鍵（`onBackPressedDispatcher`）優先順序：**
1. 關閉開啟中的規則說明彈窗
2. 退出全螢幕模式
3. 關閉大廳子選單彈窗
4. 若在對局中，返回大廳（進行中的線上對局保留 `localStorage` 供 90 秒內重返）
5. 最後才交回系統退出 App

### 2.3 舊版 Android WebView（如 Android 8.1 / Chrome 69）相容檢查清單

- `vite.config.ts`：`build.target: 'chrome69'`、`worker: { format: 'iife' }`。
- `polyfills.ts`（於 `main.ts` 最頂端匯入，皆採「不存在才補上」寫法，零影響新版 Chrome）：
  - `Array / String / TypedArray.prototype.at`
  - `String.prototype.replaceAll`
  - `Object.hasOwn`、`Object.fromEntries`
  - `Array.prototype.flat` / `flatMap`
  - `AbortController`
- `index.html` 內嵌極小 script：僅在 `globalThis === 'undefined'` 時補上 `globalThis` 與 `Blob` Worker polyfill。
- 若使用現代 Rust WASM 套件（可能包含 Chrome 85+ 才支援的 Multi-Value Returns），於載入處 `.catch()` 自動切換至與 WASM **通過跨引擎一致性單元測試**的純 JS 備援引擎。
- **權限最小化**：僅申請 `INTERNET` 與 `ACCESS_NETWORK_STATE`，**不要**主動申請 `POST_NOTIFICATIONS`。

---

## 三、通用遊戲 App GUI 設計規則

### 3.1 首頁／大廳設計
- **滿版專屬背景圖**：繪製符合遊戲題材的 9:16 氛圍插畫（**圖片內嚴禁包含任何文字**），中央保留較暗且安靜的區域，上方疊加柔和暗角漸層。
- **圖形化選單**：模式按鈕採用**立體琉璃質感 SVG 圖示按鈕**，禁止使用塞滿說明文字的純文字卡片。
- **極簡懸浮工具鍵**：音效與規則說明做成右上角圓形圖示按鈕。
- **記憶玩家設定**：暱稱等個人設定即時寫入 `localStorage`，下次開啟 App 自動帶入。

### 3.2 對戰畫面與全螢幕體驗
- **大廳直向 → 開打依遊戲性質自動切換方向，並預設沉浸式全螢幕**（隱藏系統狀態列、導覽列、側欄與次要按鈕列），僅保留一條極簡浮動列（目前回合／狀態 ＋ 「🗗 退出全螢幕」）。
- **主畫面自適應縮放公式**：橫向對戰時動態量測容器實際可用寬高，保持精確遊戲區比例（`aspectRatio`）：
  ```ts
  const viewH = Math.min(availH, availW / aspectRatio);
  const viewW = viewH * aspectRatio;
  ```
- **畫面乾淨原則**：移除玩家不需要的除錯資訊或冗長紀錄面板，將空間留給主要互動區域。

### 3.3 版面比例與元件防變形規則
- **強制 1:1 正方形／正圓形容器（相容所有版本 Chrome，不依賴 `aspect-ratio`）**：
  ```css
  .square-slot {
    position: relative;
    width: 84%;
    height: 0;
    padding-bottom: 84%; /* 強制 1:1 正方形 */
    flex-shrink: 0;
  }
  .square-content {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
  }
  ```
- **防 `aspect-ratio` 跨方向衝突**：若支援直向與橫向兩種排版，兩邊的 `@media` 規則都必須明確成對指定 `aspect-ratio`，避免新版 Chrome 在直向時沿用橫向比例導致元件被壓扁。
- **圓形徽章防壓扁**：任何 flex 容器內的圓形頭像／印璽／Icon 必須加上 `flex-shrink: 0` 與 `min-width / min-height`。
- **立體層次與文字間距**：需要 2.5D 立體感時可用多層 `box-shadow` Y 軸偏移模擬厚度與投影；外框／內圈與中央文字應透過獨立圖層並保留足夠內距，避免互相重疊。

### 3.4 零閃爍渲染規範
1. **禁止對所有既有元件綁定進場動畫**：只對「剛新增／剛變動的那一個項目」加上一次性動畫 class（並記錄對應狀態序號），避免每次點擊或重繪都重播整畫面閃爍。
2. **心跳更新不觸發重繪**：若對手在線狀態未改變，收到 4 秒心跳時僅更新 `lastOpponentBeatMs`，**不要**呼叫 `render()`。
3. **局部更新取代整頁 `innerHTML`**：Toast 訊息、倒數秒數與開放房間清單一律原地更新對應 DOM 節點。
4. **快取主畫面尺寸**：僅在螢幕寬高、旋轉方向或全螢幕狀態改變時才重新量測尺寸，一般互動直接套用快取尺寸，避免 `0px` 重置造成跳動。
5. **彈窗事件冒泡禁忌**：使用容器事件委派（Event Delegation）時，**絕不要**在 `.modal-card` 上寫 `onclick="event.stopPropagation()"`，否則會吃掉彈窗內所有按鈕點擊；改在事件處理器中判斷 `if (backdrop && target !== actionEl) return;`。

### 3.5 Android App Icon 製作規範
- **絕不**用 SVG `<path>` 手刻中文字筆畫（極易破字）。
- 使用 Python Pillow 搭配系統正體字型（如 `Noto Serif CJK TC Black`）直接渲染高解析度 `1024×1024` 雙層圖層（`background` + `foreground`），再等比輸出 `mdpi`～`xxxhdpi` 的 Adaptive Icon 與傳統圓形／方形圖示。
