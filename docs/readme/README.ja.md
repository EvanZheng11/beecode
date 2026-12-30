# BeeCode

BeeCode は Claude Code・Codex・Pi・OpenCode・ZCode をそれぞれのプログラムで直接動かし、その他のエージェントとは [Agent Client Protocol](https://agentclientprotocol.com) で通信するため、どのエージェントにも同じ構造化されたインターフェースが用意されます。21 種を内蔵し、その多くは BeeCode がインストール・バージョン固定・更新まで面倒を見ます.

[MiniMax Code](../agents/minimax-code.md)、[ZCode](../agents/zcode.md) のスキルパッケージ管理、スキルの一括インポートにも対応しています。

[BeeCode をダウンロード](https://github.com/EvanZheng11/beecode/releases/latest) · [サーバーのインストール](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**Codeg のモバイルクライアント** — [iOS アプリ](https://apps.apple.com/app/codeg-client/id6785199071) または [Android APK](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true) をインストールし、デスクトップアプリの **Webサービス**か自分の `codeg-server` を指定するだけ：アドレスとトークンを入れれば完了です。接続手順は [モバイルアプリ](https://docs.codeg.app/getting-started/installation#mobile-apps)。

BeeCode は、Claude Code、Codex CLI、OpenCode、Gemini CLI、Pi などを一つのワークスペースで使える、複数エージェント対応の開発ツールです。

既存の会話を取り込んで検索し、作業を再開できます。ツール呼び出しやコードの差分を確認し、タスクボードと独立した Git worktree で作業を分担できます。エディター、ターミナル、ブラウザー、キャンバスを備え、モデル、MCP サービス、スキルも管理できます。

[パーソナルアシスタント](https://docs.codeg.app/guide/assistants): 独自のペルソナと記憶を持つアシスタント。専用ページで話したり、どの会話でも `@` で呼べます。仕事を割り振り、PR まで見届けます。

[拡張機能](https://docs.codeg.app/guide/extensions): BeeCode にパネル、コマンド、テーマ、フックを追加し、エージェントに新しいツールを提供。拡張センター、npm、GitHub からインストールできます。

macOS、Windows、Linux のデスクトップアプリに加え、独立サーバーと Docker での運用に対応しています。プロジェクトを開き、エージェントのアカウントや API キーを設定して会話を始めます。システム権限が必要な機能は実行環境によって異なります。

元プロジェクトの作者、貢献者、利用しているオープンソースの保守担当者に感謝します。

このプロジェクトの派生元：https://github.com/spacering-net/codeg
