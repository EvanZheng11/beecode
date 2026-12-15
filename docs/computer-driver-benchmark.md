# Linux 后台文本操作：双驱动对照

**建议 0.54.3 保留 `cua-driver`。** 两者均通过 20/20，未检测到前台失焦。`agent-desktop` 热整轮中位数低 45.3%，主要省在两次快照；但其热赋值中位数为现有路径的 12.7 倍，热整轮 P95 高 10.3%。只有一个 GTK 场景，不足以证明其他应用或平台上的收益。按[驱动准入条件](design/computer-use-2026-12-15.md)，签名与跨平台打包也未验证，不能据此切换。

## 实测结果

2026-12-16 01:43:53 至 01:44:34（UTC+8）。16 个逻辑 CPU，采样起止 1 分钟负载为 28.67 和 26.79，存在并行任务争用；不要把本轮绝对耗时与其他环境的空闲数据直接比较。以下均为**中位数 / P95**，耗时单位 ms。整轮按每次实测计算，不是分项统计值相加。

| 驱动 | 阶段 | 初始化 | 后台快照 | 直接赋值 | 快照读回 | 整轮 | 整轮响应 B | 成功且保焦点 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cua-driver | 冷 | 404.64 / 580.28 | 527.69 / 594.85 | 19.82 / 27.30 | 524.45 / 554.41 | 1480.12 / 1713.40 | 5723 / 5723 | 10/10 |
| cua-driver | 热 | 复用 | 512.77 / 583.08 | 14.73 / 20.95 | 506.84 / 546.81 | 1034.01 / 1134.83 | 4007 / 4008 | 10/10 |
| agent-desktop | 冷 | 随命令 | 171.82 / 350.56 | 176.25 / 321.36 | 185.31 / 342.23 | 526.39 / 1014.15 | 1480 / 1482 | 10/10 |
| agent-desktop | 热 | 随命令 | 187.70 / 579.14 | 186.51 / 412.75 | 194.56 / 380.56 | 565.20 / 1251.84 | 1480 / 1482 | 10/10 |

各组整轮耗时（ms，按组号 1 至 10，保留三位小数；上表从未舍入值计算）：

```text
cua   冷 1431.713 1671.764 1713.402 1482.301 1477.936 1398.709 1576.835 1548.122 1475.465 1438.058
cua   热 1028.783 1126.516 1022.870 1031.300 1036.729 1017.127 1047.676 1022.089 1039.871 1134.835
agent 冷  577.950 1014.146  518.916  533.862  435.617  397.098  595.920  515.109  449.680  556.476
agent 热  818.841 1251.843  513.983  600.236  516.943  397.600  597.533  580.265  477.459  550.140
```

仅覆盖 Linux X11 虚拟桌面。未测 Wayland、Windows、macOS、微信、Chromium、真实桌面、最小化窗口、BeeCode 设置授权或模型任务。建议低负载下扩大样本，另测候选 FFI 的连续赋值，再评估跨平台签名与打包。

## 测量方法

1. [脚本](../scripts/computer-driver-benchmark.sh) 清空继承环境，创建临时 HOME 和运行目录，使用 `xvfb-run -a dbus-run-session`、xfwm4 和两个独立的 GTK 3 进程。只在准备时激活前台编辑器，`xdotool` 持续向焦点窗口输入 `a`。后台为单个可编辑文本框。先按 PID 和标题定位候选窗口；应用启动、列窗和前台准备不计时。
2. 每个样本以最新的无图快照读取旧值和引用，直接赋不同的等长中文混合文本，再以第二次快照读回。`cua-driver` 走 Helper 同款 `mcp --direct --no-overlay`，调用 `get_window_state`、`set_value`（`background`，要求 `confirmed`）、`get_window_state`；`agent-desktop` 走 `snapshot`、`set-value`、`snapshot`，默认 headless，不允许 `--headed` 回退。
3. 成功需两次读值分别与 GTK 控件实际值一致，赋值结果等于预期；前台 GTK 输入框未收到失焦事件且文本继续增长、只含 `a`，X11 键盘焦点及鼠标位置前后相同。鼠标只比较端点，不能排除瞬间移动又返回。协议异常、焦点丢失或超时即停止，不重放赋值；校验失败以非零状态退出。
4. 两驱动交替先后，共 10 组，每组各测一冷一热。冷指新 HOME 下的首次任务；热指紧接着复用该 HOME 的第二次任务。MCP 冷测从创建进程起算，含初始化握手，热测复用进程；Linux CLI 两轮均每条命令新建进程，启动成本计入相应操作。应用、系统页缓存和 AT-SPI 服务不重置。这是两种调用方式的对比，不是同进程 FFI 或冷开机测试。
5. 用单调钟统计各调用及整轮耗时，含解析，不含 GTK 和 X11 旁路验收。字节数为驱动标准输出的原始响应（含换行，MCP 冷测总量含初始化）。脚本输出各样本与中位数、最近秩 P95；每组 10 次时 P95 即最大值。两边均直接调用驱动，授权等待和模型轮次不适用，不能据此判断模型往返减少 50% 或端到端减少 40% 的目标。

## 复现

基线 BeeCode `5e29c69d2`。本机为 Linux 6.17 x86_64、Ryzen 7 5800H、Python 3.12.3、GTK 3.24.41、AT-SPI 2.52.0、Xvfb 21.1.12、xfwm4 4.18.0。需要 `xauth`、`xdotool`、`xprop`、`dbus-run-session`、系统 Python 的 PyGObject 和 GTK 3 绑定。只运行可信的本地二进制。

- `cua-driver` 0.36.0：使用本机 BeeCode 已安装的 Linux x86_64 文件，脚本按 [Helper 固定值](../src-tauri/apps/codeg-computer-helper/src/driver.rs) 检查 SHA-256 `d09deb163d5c505493c865c0882ccf261d460c515afe9df1ad1e5d4173f2a4f9`，并核对 MCP 版本。
- `agent-desktop` 1.0.2（Apache-2.0）：[指定源码](https://github.com/vercel-labs/agent-desktop/commit/9eb9b296192fcb70bda25e918cd6dd66abfa3d0d) 与 [v1.0.2 标签](https://github.com/vercel-labs/agent-desktop/compare/v1.0.2...9eb9b296192fcb70bda25e918cd6dd66abfa3d0d) 的 `a47ed664` 不同。使用前者构建，未使用标签下的预编译包。本次 Cargo 1.100.1 按锁文件校验 160 个 crates.io 包（其中 43 个补至临时目录），用临时 vendor 源离线构建。

本次 `agent-desktop` 可执行文件 SHA-256 为 `fc62c22a41b956b0b88912bc5d495fcbee976b79b6e566bc21a663f14334678f`，仅用于辨识本次样本，不是官方签名。仓库根目录执行下列命令，假定本地已有对应 Cargo 依赖缓存，缺包时先在隔离的构建环境准备 `Cargo.lock` 指定的依赖。测试期间不要并行使用其他 `agent-desktop` 实例，其 Linux 交互锁位于 `/tmp/agent-desktop-<uid>/interaction.lock`，与 HOME 无关。

```bash
(
  set -eu
  unset LD_LIBRARY_PATH
  export PATH="$HOME/.cargo/bin:$PATH"
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  rev=9eb9b296192fcb70bda25e918cd6dd66abfa3d0d
  curl -fsSL "https://codeload.github.com/vercel-labs/agent-desktop/tar.gz/$rev" -o "$tmp/src.tar.gz"
  printf '%s  %s\n' 69dc3fc9c7aecfa41b74a61e670489d00020964c381df58d7599a5820417286c "$tmp/src.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/src.tar.gz" -C "$tmp" --strip-components=1
  CARGO_TARGET_DIR="$tmp/target" cargo build --manifest-path "$tmp/Cargo.toml" \
    --locked --offline -j2 --release -p agent-desktop
  bash scripts/computer-driver-benchmark.sh "$tmp/target/release/agent-desktop"
)
```
