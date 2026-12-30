# BeeCode

BeeCode runs Claude Code, Codex, Pi, OpenCode, and ZCode through their own programs and every other agent over the [Agent Client Protocol](https://agentclientprotocol.com), so each one gets the same structured interface. Twenty-one come built in, and BeeCode installs, pins, and updates most of them for you.

BeeCode 是一个多智能体编码工作台，把 Claude Code、Codex CLI、OpenCode、Gemini CLI、Pi 等工具放进同一个工作区。你可以在这里继续已有会话、查看代码改动，也可以把任务交给不同智能体协作完成。

## 能做什么

- 按项目管理会话，导入本地智能体历史，搜索消息并接着讨论。
- 在对话中查看思考过程、工具调用、文件差异和运行结果，处理权限请求与智能体提问。
- 通过任务看板安排工作，用独立 Git worktree 隔离改动，在完成后审查、提交或合并。
- 在同一工作区使用文件浏览器、编辑器、终端和浏览器，也可以在画布上并排摆放会话与文件。
- 管理智能体、模型、MCP 服务和技能，支持技能批量导入，以及 [ZCode](./docs/agents/zcode.md) 技能包的创建、编辑与安装。
- 接入 [MiniMax Code](./docs/agents/minimax-code.md) 等 ACP 智能体，按任务选择工具。
- GitHub Copilot 等内置智能体共二十一个，其余智能体可通过 ACP 接入。
- 连接远程工作区，通过 Web 服务从浏览器访问，或接入聊天渠道跟进任务。
- 导出会话、查看用量统计，备份与恢复工作台数据。
- [个人助手](https://docs.codeg.app/guide/assistants)：有自己人设与记忆的助手。可单独聊天，也能在任意会话里 `@` 它；它会分派工作，一路跟到 PR。
- [扩展](https://docs.codeg.app/guide/extensions)：为 BeeCode 添加面板、命令、主题和钩子，或给智能体提供新工具。可从扩展中心、npm 或 GitHub 安装。

## 使用方式

桌面安装包与服务器包见 [BeeCode Releases](https://github.com/EvanZheng11/beecode/releases/latest)。服务器安装脚本：[Linux / macOS](https://github.com/EvanZheng11/beecode/blob/main/install.sh)、[Windows](https://github.com/EvanZheng11/beecode/blob/main/install.ps1)。

**上游 Codeg 移动客户端**支持连接 BeeCode 桌面端的 Web 服务或自建 `codeg-server`。安装后，输入服务地址和访问令牌即可连接。[iOS 应用](https://apps.apple.com/app/codeg-client/id6785199071) · [Android APK](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true) · [配对说明](https://docs.codeg.app/zh/getting-started/installation#mobile-apps)

BeeCode 支持 macOS、Windows 和 Linux 桌面端，也支持独立服务器与 Docker 部署。桌面端适合本机开发；服务器模式可以让其他设备通过浏览器连接工作区。需要系统权限的桌面功能以实际运行平台为准。

打开项目目录后，选择并配置智能体，再创建会话或导入已有记录。智能体仍使用各自的运行时和登录配置；模型服务、账号与 API 密钥由你自行配置。涉及文件写入、命令执行或桌面操作时，可以在工作台查看请求并决定是否授权。

界面支持中文、英语、日语、韩语等十种语言，并提供主题、快捷键和通知设置。

## 致谢

感谢上游项目作者、贡献者，以及所使用的开源工具与依赖的维护者。

本项目改自：https://github.com/spacering-net/codeg
