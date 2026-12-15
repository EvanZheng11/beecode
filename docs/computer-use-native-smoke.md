# Linux X11 原生应用冒烟

2026-12-16，BeeCode 基线 `5e29c69d2`。对应[电脑操作设计第 5 节](design/computer-use-2026-12-15.md#5-验收与回退)的前后台测试。直接调用 `cua-driver 0.36.0 mcp --direct --no-overlay`，不经过 BeeCode 设置、授权、Helper 或模型，不能据此认定发布包端到端通过。

## 复现 Chrome

在 Linux x86_64 上以普通用户从仓库根执行：

```sh
env -u LD_LIBRARY_PATH /usr/bin/python3 -I scripts/computer-use-native-smoke.py
```

需要系统 Python 3、libseccomp.so.2、xvfb-run、Xvfb、xauth、dbus-run-session、AT-SPI、xfwm4、xprop、xev、stdbuf、xdotool、zenity、`/usr/bin/google-chrome`，以及 Helper 固定的 `~/.local/share/app.codeg/acp-binaries/@cua-driver/0.36.0/linux-x86_64/cua-driver`。脚本先核对驱动 SHA-256，禁止创建 IPv4/IPv6 套接字和通过 `UI_DEV_CREATE` 创建系统级虚拟输入设备，限制验证失败则停止。不要为通过测试而移除限制。

脚本在新 Xvfb、会话总线和 xfwm4 下使用临时 HOME、独立 Chrome profile 和本地静态页。启用 `--force-renderer-accessibility`，用进程号和测试标题定位窗口。前台 Zenity 持续接收模拟按键，Chrome 留在后台。无图快照定位输入框；仅在 `set_value_unavailable` 且新快照和页面仍符合预期时，才用新引用尝试 `type_text`。不切换到前台重试。页面按输入值更新标题中的状态和序号，仅输出结果摘要，不记录原始快照。

退出码 `0` 表示 Chrome 读回目标值且前台检查通过；`3` 表示识别、读取和前台检查通过，但两种后台输入均被拒且页面仍为空；其他非零结果按异常或验证不通过处理。微信一律标记 `SKIP`，不计入 Chrome 退出码。

## 实测结果

| 项目 | 结果 |
| --- | --- |
| Google Chrome 145.0.7632.159-1 | 识别 1 个目标窗口，3 次后台无图快照各返回 39 个元素，均找到 1 个指定 `entry`。识别输入框不代表能读取其值；另一次预填文本探测中元素没有 `value` 字段。 |
| 后台输入 | `set_value` 返回 `set_value_unavailable`（`effect=none`），`type_text` 返回 `background_unavailable`，未给出 `cause`。页面序号更新后状态仍为 `initial`，两次输入均未生效，脚本退出 `3`。无法断定拒绝原因是应用、驱动还是输入隔离。 |
| 前台干扰 | 最终一次前台仅收到 185 个测试字符，`xev` 记录 0 次 `FocusOut`，活动窗口和鼠标位置首尾一致。未验证每个按键都送达或鼠标全程静止；不代表成功后台输入时也无干扰。 |
| 微信 4.1.1.4 | 主机测试跳过已有实例；在另一个无网络、无账号、独立进程及 IPC 的本地容器中，识别 1 个未登录窗口。前台为独立 Zenity 输入框时，后台无图快照返回 6 个元素，读取前后焦点一致。未操作登录、收发消息或保存二维码。 |

微信复测使用本机 Ubuntu 22.04 容器、非特权用户、只读系统库与程序、独立临时 HOME、`--network none`、Xvfb 和会话 D-Bus。按微信进程 PID 调用 `list_windows` 和 `get_window_state`，禁用截图，核对前台窗口 ID。独立 HOME 和显示器本身无法隔离在用实例的 IPC，不能在已登录的生产会话上直接重做。未测试 Wayland、Windows、macOS、常规登录桌面、未强制开启辅助功能的 Chrome 或性能目标。
