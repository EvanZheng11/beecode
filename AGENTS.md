# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## 合并上游时必须保留 BeeCode 配置与品牌

合并 [spacering-net/codeg](https://github.com/spacering-net/codeg) 前，以共同祖先为基准核对两边的改动。保留 BeeCode 新增或修改的配置，包括产品名、应用标识、打包、发布、更新源和签名配置。即使 Git 没有报冲突，也要检查合并结果是否覆盖了这些设置。

**任何冲突都必须由用户确认。** 列出冲突文件、双方差异和可选处理方式，等用户选择后再继续。BeeCode 配置即将被覆盖或替换时也按冲突处理，禁止自动选边或批量使用 `ours` / `theirs`。

提交前逐项核对 BeeCode 的桌面应用图标（包括 Dock 和启动器）、系统托盘与 macOS 菜单栏图标、网页图标及其生成和加载路径。托盘和菜单栏始终使用 BeeCode 蜜蜂图标，助手状态通过未读数和菜单项显示。运行 `python3 scripts/check-brand-icons.py` 校验图标资产。

### BeeCode 自有功能合并门禁

用户提出的 BeeCode 自有功能首次交付时，在下表登记功能入口、预期行为和对应的回归测试或手动验收步骤。改名或迁移时更新这一行。已交付但尚未登记的功能仍须核查。

1. 合并前固定 BeeCode HEAD、上游目标和共同祖先。阅读 `git log <上游目标>..<BeeCode HEAD>` 和 `git diff <共同祖先> <BeeCode HEAD>`，列出本次需要保留的自有功能、原始提交和调用入口。用双方相对共同祖先的差异找出触及同一文件或调用链的改动。
2. 在独立 worktree 合并。提交前分别与合并前的 BeeCode 和上游版本对照。未提交的合并结果用 `git diff --cached <合并前提交>` 核查，已提交的结果用 `git diff <合并前提交> <合并结果>` 核查。即使 Git 自动合并成功，也要检查入口、事件绑定、配置和测试是否随上游版本被覆盖。发现行为丢失或改变时，按本节上方的冲突规则处理。
3. 在最终合并结果上运行下表的检查和本次受影响功能的定向回归测试，在合并或发布记录中逐项写明功能、基线、命令或操作和结果。测试应从用户入口触发行为。组件文件、接口或历史提交仍在，不能作为功能通过的证据。任何一项未核查、验收失败或冲突未裁决，均阻断合入目标分支和打发布标签。

| 功能入口 | 必须保留的行为 | 定向测试 |
| --- | --- | --- |
| 会话 → 查看委派子任务 | 左侧边缘可拖宽，重新打开或切换子会话后回到默认宽度 | `src/components/message/sub-agent-session-dialog.test.tsx` |
| 委派子任务 → 标题栏 | 显示本次运行的实际模型和推理强度 | `src/components/message/sub-agent-session-dialog.test.tsx` |
| 委派子任务 → 通知主智能体 | 按当前子任务 ID 请求通知并显示结果 | `src/components/message/sub-agent-session-dialog.test.tsx` |
| 会话 → 智能体自带子智能体卡片 → 查看 | 没有独立子会话时（Claude Code、OpenCode、Pi 等）打开抽屉，按发起调用 ID 跟随父会话实时流更新；有子会话时打开子会话 | `src/components/message/activity/rows/agent-row.test.tsx`、`src/components/message/session-viewer-host.test.tsx`、`src/components/message/agent-call-session-dialog.test.tsx` |
| 会话 → 子会话抽屉（Codex、Antigravity、Grok） | 抽屉打开期间跟随刷新，发起调用已结束时只要转录仍在变化就继续重读，约 30 秒无变化才停止 | `src/components/message/subagent-session-dialog.test.tsx` |
| 会话 → 浮动“子智能体”列表 | 同时列出 BeeCode 委派和智能体自带子智能体，点击打开对应查看抽屉 | `src/components/chat/sub-agent-overlay.test.tsx`、`src/lib/live-runs.test.ts` |
| 输入框 → 运行中 → 子智能体 | 运行中的 Claude Code 等自带子智能体可点击；没有独立子会话时打开按发起调用 ID 实时更新的查看抽屉，有子会话时打开子会话 | `src/components/message/live-runs-chip.test.tsx` |
| 输入框 → 运行中 → Claude Code 后台子智能体 / Workflow；会话 → Workflow 卡片 → 查看详情 | 有子会话时仍打开子会话；能拿到 agentId 的 Claude Code 后台子智能体打开后台查看器，按 agentId 读取子智能体转录，分过程和结果显示；Workflow 打开 Workflow 查看器，列出阶段和各 agent，点选后查看该 agent 的过程；拿不到 agentId 时回退到按发起调用 ID 实时更新的查看抽屉 | `src/components/message/live-runs-chip.test.tsx`、`src/components/message/claude-background-viewer.test.tsx`、`src/components/message/activity/rows/workflow-details-button.test.tsx`、`src-tauri/src/commands/claude_background_tests.rs` |
| 本地桌面输入框 → `@` → 远程 | 从连接逐层进入项目、资源类型和资源，并插入所选引用 | `src/components/chat/composer/suggestion/suggestion-popup.test.tsx` |
| Cockpit Tools 切换 Antigravity 账号 → BeeCode 的 Antigravity 聊天 | 仅通过当前 CLI 档案的本地登录文件检测账号变化。能确认切号时，等回合和后台工作结束后按原会话 ID 恢复，再发送待发消息，失败可重试。仅存于钥匙串时跳过自动检测 | `cargo test -p codeg-acp --features test-utils --lib dialect::antigravity::account`、`src/contexts/acp-connections-context.test.tsx`。用两个文件登录账号切换，核对原聊天使用新账号且保留上下文 |
| Gemini / Antigravity → 额度面板 | 只用上游 `usage_limits` 查询额度。禁止恢复 BeeCode 自有账号详情、刷新额度接口及设置页轮询；后台切号检测不得读取系统钥匙串中的 `gemini` 凭据 | `src/components/usage-limits/usage-limits-panel.test.tsx`、`src/components/settings/agents/page/agent-settings-page.test.tsx`。macOS 保持 Antigravity 会话连接并打开默认设置至少 30 秒，确认不反复请求钥匙串授权，再从额度面板手动刷新 |
| 本机设置 → 电脑操作 → 自动共享所有可用窗口 | 确认后新窗口自动可操作，排除名单仍生效；停止后重新列窗不恢复，明确恢复后才继续 | `src/components/settings/computer-settings.test.tsx`、`src-tauri/crates/codeg-protocol/src/computer/targets.rs`；按 `docs/design/computer-use-2026-12-15.md` 第 5 节验证重启和后台焦点 |
| 电脑操作 → `computer_batch`、`computer_snapshot` | 同一窗口连续执行，部分成功、未确认或撤权即停；文字快照不附图，坐标仍取自截图 | `src-tauri/apps/codeg-mcp/src/companion.rs`、`src-tauri/src/commands/computer/batch.rs`、`src-tauri/apps/codeg-computer-helper/src/helper/ops.rs` |
| 电脑操作 → 按应用长期共享 | 只在本机确认，重启后按应用身份匹配，排除名单和暂停优先，可在设置撤销 | `src/components/settings/computer-settings.test.tsx`、`src/components/computer/computer-window-picker.test.tsx`，重启应用后验证新窗口和撤权 |
| 电脑操作 → 增量快照、局部截图、会话协调 | 无有效基准时提供完整状态，局部图坐标仍可定位，竞争会话不能交错输入 | `cargo test -p codeg-mcp -p codeg-acp --lib computer`、`bash scripts/test-computer-x11.sh` |
| Linux 服务器包 → `beecode-virtual-desktop.sh` | 使用独立显示器和数据目录，退出后释放该会话资源 | `bash scripts/test-virtual-desktop.sh`，按 `docs/virtual-desktop.md` 验收真实服务 |
| 电脑操作 → Linux 托盘应用、微信小程序 | 只剩托盘时按真实进程唤回，已有可见窗口时不切换；小程序单独识别，继承微信排除名单 | `bash scripts/test-computer-x11.sh`、`codeg-computer-helper` 中的 `wechat_tray_matches_running_process` 和 `running_wechat_mini_program_is_identified_on_local_x11` |
| 电脑操作 → 共享屏幕或窗口 → 整个屏幕 | 本机 X11 可直接共享整屏，整屏只读优先于自动控制，排除区域遮盖且不可点击，停止后自动共享保持暂停 | `src/components/computer/computer-window-picker.test.tsx`、`bash scripts/test-computer-x11.sh`，按 `docs/design/computer-use-2026-12-15.md` 第 9 节验收 |

## 项目概述

Codeg（Code Generation）是一个多智能体编码工作台，它将多个智能体（Claude Code、Codex CLI、OpenCode、Gemini CLI、OpenClaw、Cline 等）统一到一个工作区中，支持会话聚合和多智能体协作，支持桌面安装，服务器/Docker 部署。

## 技术栈

- **桌面运行时**: Tauri 2（Rust 后端 + webview 前端）
- **服务器运行时**: 独立 Rust 二进制（Axum HTTP + WebSocket）
- **前端**: Next.js 16（静态导出模式）+ React 19 + TypeScript（strict）
- **样式**: Tailwind CSS v4 + shadcn/ui（radix-maia 风格）
- **国际化**: next-intl
- **数据库**: SeaORM + SQLite
- **包管理器**: pnpm

## 代码检查与测试（任务完成后进行必要的检查）

### 前端

```bash
pnpm lint .                    # lint
pnpm test                      # vitest 全跑（CI 用同一条命令）
pnpm test:watch                # 开发时增量重跑
pnpm test:coverage             # 覆盖率报告（输出到 coverage/index.html）
pnpm build                     # 静态导出构建
```

### 后端 Rust（在 `src-tauri/` 目录下执行）

`src-tauri/` 是 Cargo workspace，`default-members = ["."]`：不带 `-p`/`--workspace` 的命令只作用于根包 `codeg`。根包与中间层五个包（`codeg-core`、`codeg-acp`、`codeg-work`、`codeg-harness`、`codeg-personal-agent`）在 CI 里一起测，下面用 `$APP` 代表这组 `-p`：

```bash
APP="-p codeg -p codeg-core -p codeg-acp -p codeg-work -p codeg-harness -p codeg-personal-agent"

# 桌面模式（默认 feature）
cargo check
cargo test $APP --features codeg/test-utils
cargo clippy $APP --all-targets --features codeg/test-utils -- -D warnings

# 服务器模式
cargo check --no-default-features --features server-bin --bin codeg-server
cargo test $APP --no-default-features --features codeg/server-bin --lib --bins
cargo clippy $APP --no-default-features --features codeg/server-bin --lib --bins -- -D warnings

# 单个中间层包（改了哪个包就只测它和它上面的包，下面的包不重编）
cargo test -p codeg-acp --features codeg-acp/test-utils

# 其余拆出的库与程序包（crates/codeg-{base,protocol,db-schema,history,macros,extension}、apps/*，CI 的 crates 格）
cargo test --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --features codeg-history/test-utils,codeg-extension/test-utils
cargo clippy --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --all-targets --features codeg-history/test-utils,codeg-extension/test-utils -- -D warnings
cargo check -p codeg-mcp                       # 单个包：codeg-mcp / codeg-cli / codeg-computer-helper / codeg-history / codeg-extension …
cargo clippy -p codeg-mcp --all-targets -- -D warnings
bash scripts/check-crate-boundaries.sh         # 依赖方向（见下文）与服务器构建不含 tauri
python3 scripts/check_tracing_targets.py       # crates/、apps/ 里的 tracing 宏必须写明原 target（codeg_lib::…）

# 解析器快照评审（输出变化时）
cargo insta review
INSTA_UPDATE=auto cargo test -p codeg-history --features test-utils    # 解析器快照（crates/codeg-history/tests）
INSTA_UPDATE=auto cargo test --features test-utils                     # 根包里的快照
```

## 架构

### 双模式运行与 workspace

`src-tauri/` 是 Cargo workspace，依赖自下而上：

- **底层库**（`crates/`）：`codeg-base`（paths、process、logging）、`codeg-protocol`（跨进程消息类型）、`codeg-db-schema`（entities、migration）、`codeg-history`（parsers、消息与会话模型）、`codeg-macros`、`codeg-extension`（扩展的契约：清单与校验、宿主 API 方法表、进程协议、钩子与运行时的 trait、撤销闸门；`test-utils` 下的替身 `codeg_extension::testing`）。不依赖其它层和 tauri/wry/axum；sea-orm 仅限 `codeg-db-schema`、`codeg-history`。
- **中间层**（`crates/`）：`codeg-core` → `codeg-acp` → `codeg-work` / `codeg-harness`（互不依赖）→ `codeg-personal-agent`。
- **根包 `codeg`**（lib 名 `codeg_lib`）：桌面二进制 `codeg`（默认 feature）；服务器二进制 `codeg-server`（`--no-default-features --features server-bin`，不含 tauri）。
- **`apps/`**：`codeg-mcp`（注入 agent 的 MCP 服务，提供子智能体委托）、`codeg-cli`、`codeg-computer-helper`。不依赖根包，由 `pnpm tauri:prepare-sidecars` 构建为 sidecar。`codeg-speech`（本机语音识别引擎，只依赖 `codeg-protocol`）默认构建是测试用的假引擎；真引擎用 `pnpm tauri:prepare-sidecars --speech` 编译（需要 cmake），发布由 `.github/workflows/speech.yml` 产出。
- **移动端 App**：`apps/codeg-mobile`（Tauri 2，iOS / Android，单独版本号）只是一层壳，界面是各台电脑自己的 `/mobile` 页，经本机回环代理打开；代理、电脑列表、直连与中继配对在 `crates/codeg-mobile-core`，中继协议的设备端（隧道）在 `crates/codeg-relay-client`（都不依赖 tauri，进 CI 的 crates 格）。启动器页从 `relay-shell/src/native/` 构建到 `apps/codeg-mobile/launcher/`（入库，`pnpm relay:shell` 生成）。在 iOS / Android 上跑：`pnpm mobile:ios:dev`、`pnpm mobile:android:dev`。

约定：

- 模块路径与所在包无关：`crates/codeg-acp/src/acp/manager.rs` 是 `crate::acp::manager`，根包以 `codeg_lib::acp::manager` 重导出。同一模块跨多个包时，上层同名模块重导出下层部分。
- 下层用到上层功能时走钩子：下层定义，上层启动时注入（`acp::pa_bridge`、`work_task::pa_hooks`、`db::init_database_with`），未注入即视为没有上层。
- 中间层包的 feature 为 `tauri-runtime`、`test-utils`，由根包转发；跨包共用的测试辅助放在 `#[cfg(any(test, feature = "test-utils"))]` 下。
- `crates/`、`apps/` 中的 tracing 宏和 `#[instrument]` 必须写 `target: "codeg_lib::<模块路径>"`。
- 被根包直接 await 的中间层 async 函数加 `#[codeg_macros::boxed_async]`（紧贴 `fn`，泛型函数不适用）。
- 版本号在 `src-tauri/Cargo.toml` 的 `[workspace.package].version`、`tauri.conf.json`、`package.json` 三处保持一致；改后在 `src-tauri/` 下跑 `cargo update --workspace --offline` 同步 `Cargo.lock`。

### 共享核心

- **`app_state.rs`** — `AppState` 共享状态结构，两种模式通过 `EventEmitter` 枚举区分事件发射方式
- **`web/event_bridge.rs`** — `EventEmitter::Tauri(AppHandle)` 或 `EventEmitter::WebOnly(Arc<WebEventBroadcaster>)`
- **`web/router.rs`** — Axum 路由，接受 `Arc<AppState>`
- **`web/handlers/`** — HTTP API 端点，全部使用 `Extension<Arc<AppState>>`

### Rust 后端（`src-tauri/src/`，以及 `crates/`、`apps/`；下面按模块路径列，实际文件可能在中间层某个包里）

后端负责读取和解析本地文件系统上的代理会话文件：

- **`app_state.rs`** — 共享状态（db、连接管理器、终端管理器、事件广播器）
- **`models/`** — 共享数据结构（消息与会话模型在 `crates/codeg-history`）
- **`parsers/`** — 每个智能体一个解析器（在 `crates/codeg-history/src/parsers/`，根包重导出）
- **`commands/`** — 业务逻辑，`_core` 函数供两种模式共用，`#[tauri::command]` 函数仅桌面模式
- **`web/`** — Axum HTTP API + WebSocket + 静态文件服务 + 认证中间件
- **`driver/`、`drivers/`** — 智能体连接的公共运行时，以及 Claude Code、Codex、Pi、OpenCode、ZCode 的原生驱动（见下文「智能体连接」）
- **`acp/`** — 走 Agent Client Protocol 的其他智能体（含自定义智能体），以及所有智能体共用的连接管理（`acp/manager.rs`）、委派、会话状态
- **`db/`** — SeaORM + SQLite（entities 与 migration 在 `crates/codeg-db-schema`）
- **会话搜索**（⌘K、⌘F、手机搜索页、助手的历史搜索）— 正文存在 `conversation_search_doc`，所有写入只在 `codeg-core` 的 `conversation_search_service.rs`；读会话和定位在 `codeg-acp/src/conversation_search/`。CLI 会清理自己的会话文件，**这份正文可能是唯一副本**：不能先清空再重建，拿不准就留着。取正文的规则变了就升 `READER_VERSION`；把底层会话交给另一行会话时要调 `move_text`；取法与界面折叠后看得见的一致，两边共用 `codeg-protocol/tests/fixtures/conversation-search` 的样例

### 智能体连接（`crates/codeg-acp/src/`）

**两条路，一种结果。** Claude Code、Codex、Pi、OpenCode、ZCode 由 `drivers/{claude,codex,pi,opencode,zcode}` 直接驱动各自的程序；其余智能体走 `acp/connection`，各自的怪癖写在 `acp/dialect/<智能体>.rs`，公共代码里不按 `AgentType` 分支。两条路都产出 `codeg-protocol` 的 `agent/` 契约（事件、条目、请求、选项、失败）：

- **对话只有一种形状：条目**（`codeg_protocol::agent::Item`）。原生驱动直接发条目，ACP 帧经 `acp/items` 转成条目，历史由 `codeg-history` 的 `history_events` 转成 id 相同的条目。实时与历史必须一致：改一边就要改另一边，id 规则在 `codeg-history/src/item_ids/`。
- **契约的 TypeScript 镜像**在 `src/lib/agent-contract/`，两边改动要同步（`codeg-protocol/tests/fixtures` 供两边测试共用）。
- **`driver/` 的分工**：`shell`（一个连接的生命周期、命令队列、发布事件流、信任卡片）、`turn`（唯一决定并发布回合起止的地方）、`broker`（唯一持有未回答请求的地方，先答者生效）、`registry`（哪些智能体由原生驱动承载）。驱动只报告协议事实，不自己判定回合结束，也不留存请求。每次调用和事件都带连接代次 `Fence`，过期的丢弃。
- **CLI 协议里没有的斜杠命令由驱动应答**（`drivers/{codex,pi,opencode}/commands.rs`，Claude Code 的 `drivers/claude/{mcp,plugin,status}_command.rs`）：回复是本回合的一条消息，派发结果为 `Handled`；其余 `/词` 原样交给 CLI。
- **消息送没送到有记录**：客户端发出的每条消息和引导都带自己的 id，都经 `acp/send_requests.rs`；交给智能体之前先在 `sent_prompt` 记一行，回执和回合的结果来确认它，或在确实没送到时撤掉。同一个 id 再问，得到的是它的下落，不会再发一次。
- **测试进程不注册原生驱动**：默认全部走 ACP 路径，要测驱动时显式传入（`driver::fake`，录制的协议帧在 `codeg-acp/tests/recordings`）。

**智能体的固定资料**（协议、最低与推荐版本、主目录变量、账号方式、登录方式、能力、设置分区）在 `codeg-core/src/agents/catalog/data/*.json`，读这里，不要新写按 `AgentType` 的 `match`。

**接入方式（代码里叫 source）。** 一个智能体用谁的额度运行，是它有序列表里的一项，即 `agent_instance` 的一行：id 为 `<kind>`（`own`：它在终端里自己的设置）或 `<kind>@<slug>`（`login` 登录或厂商密钥、`provider` 模型供应商、`built_in` CLI 自带的服务）；`account_mode` 决定会话存在哪个文件夹。移除只写 `removed_at`，旧会话还要认得它。会话的 `agent_instance` 为空表示按规则选。凡是要知道「用哪个登录、哪个主目录」的地方都传 `AgentInstanceId`，不要只传 `AgentType`；启动、登录、额度、设置页都经 `codeg-core/src/agents/resolver.rs` 解析成 `ResolvedLaunch`，不要自己拼环境变量。地址和密钥只在接入方式或模型供应商上，不写进 `agent_setting`。共享历史由 `history_group.rs`、`shadow_home.rs` 处理；v0.60.0 及以前的设置由 `source_conversion.rs` 一次性转换。

围绕它们的模块：

- **`runtime_store/`** — 查找、安装、升级、回滚 Claude Code、Codex、Pi、OpenCode 的 CLI（ZCode 用的是用户自己装的应用）；**`readiness/`** — 每个接入方式能否启动、差哪一步，前端只读它的快照；它还定时升级 Codeg 自己安装的副本（`spawn_upgrade_loop`，只升级正在使用的，运行中的会话保持原版本）
- **`agent_auth/`** — 应用内登录；**`trust/`** — 工作区信任，只读写智能体自己的文件，Codeg 不另存名单
- **`sources/`** — 接入方式：选用（`picker.rs`，唯一一处）、换（`switch.rs`，唯一一处；会话怎么接着进行由 **`moves/`** 定，见下）、用不了时怎么办（`stops/`：每个停下的会话是 `conversation_stop` 的一行，重启后还在；同一个逻辑回合里换另一个、等恢复、或者问人）。会话的 `instance_pinned`（「留在此接入方式」）只挡自动切换
- **`moves/`** — 换过去后会话怎么接着进行，所有智能体、账号、平台同一条规则（`plan.rs`）：现在的会话在那边确定能接就接；否则回到离开过的、确定能接的那个会话，补上之后发生的；否则开新会话，带最多 2 万 token 的文字。不搬会话文件，也不试着打开没把握的会话
- **会话换智能体** — 选了只是记下（`conversation_source` 的 `next_*`），用户的下一条消息才把会话带过去（`sources/another_agent.rs` → `sources/switch.rs` → `moves/`）；从不自动换智能体。换过的会话是一串分段（`codeg-history/src/segments.rs`），每段由一个智能体写；`conversation.agent_type` 只是现在这一个，读历史按分段来
- **`native_cutover.rs`** — 适配器时代保存的程序路径与选项的一次性转换；再改选项 id 时要考虑它、旧备份和配置同步的导入

上游协议变化由 `scripts/agent-schema-diff/`（CI 定时）比对，说明见其中的 README。真 CLI 的端到端检查在 `scripts/agent-e2e/`（改动驱动时在 CI 跑，每天再用最新版 CLI 跑一次）；改了驱动、换接入方式或安装，就在那里补对应场景。

### 前端（`src/`）

#### 核心库（`lib/`）

- **`transport/`** — Transport 抽象层（自动检测 Tauri/Web 环境切换 `invoke()`/`fetch()`）
- **`adapters/`** — AI 响应到组件渲染的适配器
- **`agent-contract/`** — 智能体契约（`codeg_protocol::agent`）的 TypeScript 镜像
- **`types.ts`** — Rust 模型的 TypeScript 镜像
- **`api.ts`** — 主 API 客户端
- **`tauri.ts`** — Tauri API 封装

#### 国际化（`i18n/`）

- 支持 10 种语言：英语、简体中文、繁体中文、日语、韩语、西班牙语、德语、法语、葡萄牙语、阿拉伯语
- 使用 next-intl 框架，消息文件存放在 `i18n/messages/`

#### 设置页的两套 UI（桌面 `/settings` 窗口与手机 `/mobile` 的「设置」tab）

- **唯一清单**：设置分区只在 `components/settings/settings-catalog.ts` 列一次，桌面导航、手机分组、`?s=` 合法值、`openSettingsWindow` 改道都由它派生，不另写清单。
- **同一组件，不分叉**：手机上的分区就是桌面那个组件（`components/mobile/settings/mobile-settings-sections.tsx` 按分区挂上），不另写 `Mobile*Settings` 版本。
- **布局差异放共用件或适配层**：「上下排」「铺满」之类放进 `SettingRow`、`SettingsSection` 等共用组件，或 `components/mobile/settings/` 的适配层；分区组件内部不写。
- **分区里的 `useMobileUi()` 只做两件事**：隐藏只对桌面窗口有意义的项，选用适配层给的布局件；不堆手机专用 JSX。
- **列表 + 详情类分区走同一接缝**：一个状态持有者加可替换的 `renderLayout(parts)`，手机的列表、详情、编辑顺序都在适配层实现，大组件里没有手机分支；逐层点进用地址里的 `sub`，同一个页面实例不重挂。
- **新增分区**：在目录里加一项并写明 `phone`（分组和组内顺序，或 `false`），类型检查和 `settings-catalog.test.ts` 会挡住漏项。
- **测试**：每个分区至少一条在 `MobileUiProvider` 下能渲染、隐藏项确实不在的冒烟测试，与桌面默认渲染测试并存。

### 数据流

桌面模式：前端 `invoke()` → Tauri 命令 → 业务逻辑 → 返回数据
服务器模式：前端 `fetch()` → Axum HTTP API → 同一业务逻辑 → 返回 JSON
实时通信：后端事件 → EventEmitter（Tauri 事件 / WebSocket 广播）→ 前端

### 条件编译约定

- `#[cfg(feature = "tauri-runtime")]` — 仅桌面模式编译（Tauri 窗口、通知、`tauri::State` 参数等）
- `#[cfg_attr(feature = "tauri-runtime", tauri::command)]` — 函数始终可用，仅在桌面模式标记为 Tauri 命令；新命令注册到 `src-tauri/src/invoke_handler.rs` 里列着同模块其它命令的那一组（每组一个 `generate_handler!`，按命令名分派；拆组是为了 release 构建不必优化一个几百个分支的大函数）
- `_core` 后缀函数 — 接受普通引用参数（`&AppDatabase`、`&EventEmitter`），供 Web handlers 和 Tauri 命令共用

## 关键约束

- **仅支持静态导出**：`next.config.ts` 设置 `output: "export"`，不支持动态路由（`[param]`），必须使用查询参数替代
- **路径别名**：`@/*` 映射到 `./src/*`，导入写法为 `@/lib/utils`、`@/components/ui/button`
- **服务器部署**：通过环境变量配置（`CODEG_PORT`、`CODEG_HOST`、`CODEG_TOKEN`、`CODEG_DATA_DIR`、`CODEG_STATIC_DIR`）
- **Docker 支持**：多阶段构建（Node.js + Rust），支持 `docker-compose` 一键部署

## 代码风格

- Prettier：无分号、尾逗号（es5）、2 空格缩进、80 字符宽度
- ESLint：next/core-web-vitals + typescript + prettier
- TypeScript：strict 模式，启用 `noUnusedLocals` 和 `noUnusedParameters`
- Rust：2021 edition，使用 `thiserror` 定义错误类型

## UI 样式规范

- 前端界面（`src/` 下的组件、页面、`globals.css`、主题预设）的新增或修改必须遵循 [`docs/design/ui-style-guide.md`](docs/design/ui-style-guide.md)：Apple 风格的颜色令牌、圆角、字号、密度（页面级舒适 / 工作区紧凑）、玻璃层、动效、组件规范和交互习惯。
- 全量 UI 改造按 [`docs/superpowers/plans/2026-11-05-apple-ui-refresh.md`](docs/superpowers/plans/2026-11-05-apple-ui-refresh.md) 分阶段执行，完成一个阶段就更新该文件的执行记录。
- 样式改动不得改变组件行为、props、i18n 键名或 `data-*` / `aria-*` 测试锚点；组件中不写死颜色值和像素字号。

## 多平台发布与打包经验

发布新版本时，必须把 Linux、Windows、macOS 的桌面包、服务器包、Docker、updater manifest 和最终 Release 当成一个整体验证。只看到某几个矩阵 job 成功，不能视为发布完成。

### 发布前固定检查

- 先对照原版仓库的 `release.yml`，确认本仓库的构建矩阵、依赖版本和发布门禁没有被旧配置覆盖。
- `build-tauri` 矩阵必须包含 6 个目标：
  - `x86_64-unknown-linux-gnu`
  - `aarch64-unknown-linux-gnu`
  - `x86_64-pc-windows-msvc`
  - `aarch64-pc-windows-msvc`
  - `x86_64-apple-darwin`
  - `aarch64-apple-darwin`
- 矩阵必须设置 `fail-fast: false`，避免一个平台失败时取消其它平台，方便区分代码问题和 runner 问题。
- Windows arm64 不能遗漏；updater manifest 要求 `codeg_<版本>_arm64-setup.exe`。
- 发布同一版本的修复时，确认远程 `v<版本>` 标签指向最终提交，再触发对应 workflow，避免 workflow 使用旧提交。

### 依赖版本必须保持同一主线

- `src-tauri/Cargo.toml` 中 `tauri-plugin-opener` 使用 `2`，不要固定到与 npm 插件不一致的旧 Rust 版本。
- `package.json` 中 `@tauri-apps/plugin-opener` 使用 `^2.7.2`，并让 `pnpm-lock.yaml` 与它一致。
- Windows 依赖使用 `webview2-com 0.39` 和 `windows 0.62`，避免 `windows-core 0.61` 与 `0.62` 同时进入同一编译路径，产生 `ICoreWebView2Environment` 类型不匹配。
- 修改版本后必须同时更新 `src-tauri/Cargo.lock` 和 `pnpm-lock.yaml`，不能只改 manifest 文件。

### updater manifest 门禁

- 以 `scripts/generate-updater-manifest.mjs` 的 `expectedAssets()` 为唯一资产命名依据，不要凭经验手写名称。
- 当前必须存在这些桌面 updater 资产及同名 `.sig`：macOS x64、macOS arm64、Linux x64（AppImage / deb / rpm 三种安装包各一份签名）、Windows x64、Windows arm64；manifest 稳定版建立 12 个平台键，预发布 11 个（不含 `linux-x86_64-rpm`）。
- 每个服务器 `.tar.gz` 或 `.zip` 包也必须有同名 `.sig`。
- 6 个桌面矩阵全部成功并上传资产后，才运行 `Generate updater manifest`；manifest 成功后才允许 `publish-release`。
- manifest job 失败时，优先检查缺失的资产名或签名名，再修改代码。不要用手工补文件绕过门禁。

### 本地验证门禁

在推送发布标签前，至少执行：

```bash
cargo metadata --manifest-path src-tauri/Cargo.toml --locked --no-deps --format-version 1
cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc -e normal -i webview2-com@0.39.1
cargo check --manifest-path src-tauri/Cargo.toml --locked -p codeg -p codeg-mcp -p codeg-computer-helper -p codeg-cli
git diff --check
```

同时解析 `.github/workflows/release.yml`，断言 6 个 Tauri target、`fail-fast: false` 和 Windows arm64 资产均存在。发布配置变更后，必须保留用户已有的 `tsconfig.json`、`.codegraph/` 等工作树变更。

### CI 结果判读

- GitHub macOS runner 可能因容量不足排队较久；页面显示 queued 或 capacity constraints 且没有失败日志时，应继续等待，不要立即改代码。
- `System.IO.IOException: A device which does not exist was specified` 这类 runner 文件系统错误属于基础设施瞬时故障；先重跑失败 job，只有重跑仍出现相同代码错误时才修改配置。
- GitHub Actions 的 Node.js 20 deprecation annotation 是警告，不是构建失败原因。
- 最终完成条件是 Run 显示 `Success`，`build-server` 为 5/5，`build-tauri` 为 6/6，Docker、updater manifest、`publish-release` 均成功，并在 GitHub Release 页面核对资产数量和 Windows arm64 资产存在。
<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
