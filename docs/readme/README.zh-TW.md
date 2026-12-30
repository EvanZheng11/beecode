# BeeCode

BeeCode 透過 Claude Code、Codex、Pi、OpenCode 和 ZCode 自己的程式執行它們，透過 [Agent Client Protocol](https://agentclientprotocol.com) 與其他智慧體溝通，所以每一個都能用上同一套結構化介面。內建二十一個，其中大部分 BeeCode 都能替你安裝、鎖定版本並更新.

也支援 [MiniMax Code](../agents/minimax-code.md)、[ZCode](../agents/zcode.md) 技能套件管理與技能批次匯入。

[下載 BeeCode](https://github.com/EvanZheng11/beecode/releases/latest) · [伺服器安裝腳本](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**上游 Codeg 行動用戶端** — 安裝 [iOS 應用](https://apps.apple.com/app/codeg-client/id6785199071) 或 [Android APK](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true)，再把它指向桌面應用的 **Web 服務**或你自己的 `codeg-server`：填位址、填權杖，完成。配對步驟見 [行動應用](https://docs.codeg.app/zh/getting-started/installation#mobile-apps)。

BeeCode 是多智慧體程式開發工作台，將 Claude Code、Codex CLI、OpenCode、Gemini CLI、Pi 等工具整合在同一個工作區。

你可以匯入並搜尋既有對話、繼續工作階段、查看工具呼叫與程式差異，也可以透過任務看板與獨立 Git worktree 安排協作。在工作區中可使用檔案編輯器、終端機、瀏覽器和畫布，並管理模型、MCP 服務與技能。

[個人助手](https://docs.codeg.app/guide/assistants)：有自己人設與記憶的助手。可單獨聊天，也能在任意對話裡 `@` 它；它會分派工作，一路跟到 PR。

[擴充](https://docs.codeg.app/guide/extensions)：為 BeeCode 新增面板、命令、主題和鉤子，或為智慧體提供新工具。可從擴充中心、npm 或 GitHub 安裝。

BeeCode 支援 macOS、Windows、Linux 桌面端，以及獨立伺服器和 Docker 部署。開啟專案後，設定智慧體及其帳號或 API 金鑰，即可開始對話。系統權限相關功能依執行平台而異。

感謝上游作者、貢獻者與開源依賴的維護者。

本專案改自：https://github.com/spacering-net/codeg
