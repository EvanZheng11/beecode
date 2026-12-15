# 在 Linux 虚拟桌面使用 BeeCode

在 Linux 服务器包的解压目录运行 `beecode-virtual-desktop.sh`。脚本会启动 Xvfb、独立的 D-Bus 会话、窗口管理器和同包的 BeeCode 服务。BeeCode 和可选应用使用新的图形会话、临时 HOME 和数据目录，现有桌面的登录状态、窗口和共享授权均不会导入。

## 启动和授权

1. 安装 Xvfb、xauth、xprop、D-Bus、Openbox 或 Xfwm4，以及 Bash、curl、OpenSSL 和 util-linux 的 `setsid`。脚本还需要 `awk`、`readlink`、`grep`、`sed`，并能通过 `/proc` 查看子进程的监听套接字。在 Debian 或 Ubuntu 上可用以下命令准备依赖。示例里的 `xmessage` 来自 `x11-utils`。

   ```sh
   sudo apt install xvfb xauth x11-utils dbus openbox bash curl openssl util-linux
   ```

2. 以普通用户在解压目录启动会话。脚本默认使用端口 `34862`，也可以用 `--port` 指定空闲端口。`--` 后可选填一个前台运行的应用及其参数。省略应用时启动空桌面。

   ```sh
   ./beecode-virtual-desktop.sh -- xmessage -title 'BeeCode 测试' '这是虚拟桌面窗口'
   ```

3. 脚本确认本次服务已监听 `127.0.0.1` 的指定端口，并用不带令牌的请求检查服务是否要求认证。端口被占用时启动失败，请用 `--port` 换一个端口。启动成功后，在本机打开脚本打印的浏览器地址，从打印的令牌文件中读取内容并填入 BeeCode 登录页。令牌文件只有当前用户可读写，令牌在每次启动时重新生成。同一浏览器若记得上次的令牌，重新登录并填入新令牌。
4. 在 Web 界面的「设置 → 电脑操作」开启电脑操作。按界面提示准备 cua-driver，再从电脑操作面板打开「共享窗口…」，选择测试窗口和「控制」权限后确认。之后可在会话里请智能体读取窗口或操作。首次使用依赖应用的无障碍支持时，系统还需要 AT-SPI 会话组件。

## 停止会话

在启动终端按 Ctrl+C。收到 SIGTERM 或挂断信号、启动失败，或受管理的子进程退出时，脚本会结束会话、停止各进程组并删除临时目录。退出后，里面的 BeeCode 数据、令牌和应用配置一并清除。需要保留的文件请先另存到指定路径。

Xvfb 使用会话专属的认证文件，不监听 TCP。脚本仅向本次 `codeg-server` 传入 `CODEG_VIRTUAL_XVFB_PID`，供助手核验同一用户、同一父进程下的 Xvfb。虚拟桌面提供显示和输入隔离。应用仍以启动者的 Linux 用户身份运行，拥有该用户的文件与网络权限。仅启动受信任、保持前台运行的程序。主动脱离进程组的子进程需要由应用自行管理。

## 开发验收

在仓库根目录运行 `scripts/test-virtual-desktop.sh`。需要 Python 3 和 `xwininfo`，使用真实的 Xvfb、D-Bus、窗口管理器和测试窗口，HTTP 端点由测试替身提供。测试使用临时回环端口，检查 Xvfb 身份、认证和会话清理，并验证端口冲突时占用方收不到认证头。发布包还需用同包的真实服务验证浏览器登录、窗口授权及操作。
