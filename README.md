# 台灣暗棋 Dark Chess (Android)

Android 版台灣暗棋（Banqi / Chinese Dark Chess），直接採用開源 MIT 規則引擎 [`banqi`](https://www.npmjs.com/package/banqi)（WASM，遵循台灣／TCGA 官方標準暗棋規則，不自訂規則），支援**單機遊玩（人機 AI／同機雙人）**與**公開免費 MQTT 連網對戰**。

## 功能特色

- **台灣／TCGA 標準暗棋規則**：4×8 棋盤、首翻定色、帥>仕>相>俥>傌>炮>兵、兵吃帥、帥不吃兵、炮隔一子跳吃不鄰格吃、60 步無吃子和局。
- **單機對戰（完全離線）**：
  - 單人對戰電腦 AI（初級／中級／困難，由 `banqi` Minimax + Alpha-Beta 於 Web Worker 非同步搜尋，支援悔棋與 AI 著法提示）。
  - 本機雙人同機輪流對弈。
- **公開免費 MQTT 連網對戰（WSS）**：
  - 預設連線 `wss://broker.emqx.io:8084/mqtt`，自動備援 `wss://test.mosquitto.org:8081/mqtt` 與 `wss://broker.hivemq.com:8884/mqtt`。
  - 6 碼房間代號、原生分享與 `darkchess://join?room=XXXXXX&broker=emqx` Deep Link 快速入房。
  - **Commit-Reveal 聯合種子**公平發牌、LWT 斷線偵測、每步 `stateHash` 校驗與斷線重連補步。
- **Android 原生體驗**：
  - `LocalWebAssetHandler` 以虛擬 HTTPS 來源載入內嵌 `banqi_bg.wasm` 與前端資源（免開外部伺服器）。
  - 支援直向（4×8）與橫向（8×4）無縫旋轉不斷線、系統返回手勢攔截與 Web Audio 合成木棋音效。

## 專案結構

```text
darkchess/
├── app/
│   └── src/main/
│       ├── AndroidManifest.xml
│       ├── assets/web/                  # 已建置之 Web/WASM 資源（可直接編譯 APK）
│       ├── java/com/andy/darkchess/
│       │   ├── LocalWebAssetHandler.kt  # 虛擬 HTTPS + WASM MIME 載入器
│       │   └── MainActivity.kt          # WebView 容器、原生分享/剪貼簿與 Deep Link
│       └── res/                         # 主題與向量象棋圖示
├── web/                                 # TypeScript + Vite + banqi WASM + MQTT 原始碼與單元測試
└── sync-web.sh                          # 重新編譯 web/ 並同步至 app/src/main/assets/web/
```

## 建置方式

### 直接編譯 Android Debug APK

已內附建置好的 `app/src/main/assets/web/`，clone 後可直接用 Android Studio 或指令編譯：

```bash
./gradlew assembleDebug
```

產出 APK 位於 `app/build/outputs/apk/debug/app-debug.apk`。

### 修改 `web/` 遊戲邏輯或 UI 後同步

```bash
cd web && npm install && npm test
cd .. && ./sync-web.sh
./gradlew assembleDebug
```

## 開發與設計參考文件

- [連線對戰實作與棋牌類 GUI 設計參考指南](docs/MULTIPLAYER_AND_GUI_GUIDE.md)（可直接套用至其他回合制對戰 App）
