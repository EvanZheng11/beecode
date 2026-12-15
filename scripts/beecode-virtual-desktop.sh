#!/usr/bin/env bash
set +x
set -euo pipefail
set +m
umask 077

usage() {
  cat <<'USAGE'
用法：./beecode-virtual-desktop.sh [--port 端口] [-- 应用 [参数...]]
在独立 X11 桌面启动同包 BeeCode。默认端口为 34862，仅监听 127.0.0.1。
可选应用须在前台运行。按 Ctrl+C 停止会话并清除临时数据。
USAGE
}

die() {
  printf 'BeeCode 虚拟桌面：%s\n' "$*" >&2
  exit 1
}

port=34862
while (( $# )); do
  case $1 in
    --help|-h) usage; exit 0 ;;
    --port)
      (( $# >= 2 )) || die '--port 需要端口号'
      port=$2
      shift 2
      ;;
    --) shift; break ;;
    *) die "未知参数 $1，请查看 --help" ;;
  esac
done
[[ $(uname -s) == Linux ]] || die '仅支持 Linux'
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) ||
  die '端口须为 1 到 65535 的整数'
for dep in Xvfb xauth xprop dbus-daemon dbus-send setsid openssl curl sed awk readlink grep; do
  command -v "$dep" >/dev/null || die "缺少依赖 $dep"
done

if command -v openbox >/dev/null; then
  wm=(openbox)
elif command -v xfwm4 >/dev/null; then
  wm=(xfwm4 --compositor=off)
else
  die '请安装 Openbox 或 Xfwm4'
fi
if (( $# )); then
  # 先在调用者目录解析相对路径，再切到临时 HOME。
  app=$(type -P -- "$1") || die "找不到可执行应用 $1"
  [[ -f $app && -x $app ]] || die "找不到可执行应用 $1"
  [[ $app == /* ]] || app=$PWD/$app
  shift
  app_command=("$app" "$@")
fi

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ -x $package_dir/codeg-server && -x $package_dir/codeg-computer-helper ]] ||
  die '请将脚本与 Linux 服务器包的 codeg-server 和 codeg-computer-helper 放在同一目录'
[[ -f $package_dir/web/index.html ]] || die '服务器包缺少 web/index.html'

session_dir=$(mktemp -d /tmp/beecode-desktop.XXXXXXXX)
pids=()
cleanup() {
  trap '' INT TERM HUP
  local pid
  for pid in "${pids[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || :
  done
  if (( ${#pids[@]} )); then
    sleep 0.5
    for pid in "${pids[@]}"; do
      kill -KILL -- "-$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    done
  fi
  rm -rf -- "$session_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

mkdir -- "$session_dir"/{home,data,runtime,tmp}
cd -- "$session_dir/home"
base_env=(PATH="$PATH" LANG="${LANG:-C.UTF-8}" HOME="$PWD"
  XDG_RUNTIME_DIR="$session_dir/runtime" TMPDIR="$session_dir/tmp")
xauthority=$session_dir/Xauthority
cookie=$(openssl rand -hex 16)
touch -- "$xauthority"
# Xvfb 从文件加载 cookie。获得显示号后，再写入客户端查找用的记录。
printf 'add :0 MIT-MAGIC-COOKIE-1 %s\n' "$cookie" | xauth -q -f "$xauthority"

start() {
  # 每个服务有独立进程组，退出时一并回收组内子进程。
  setsid env -i "$@" </dev/null &
  pids+=("$!")
}

wait_until() {
  local description=$1 deadline=$((SECONDS + 30)) pid
  shift
  until "$@"; do
    for pid in "${pids[@]}"; do
      kill -0 "$pid" 2>/dev/null || die "等待${description}时子进程退出"
    done
    (( SECONDS < deadline )) || die "等待${description}超时"
    sleep 0.1
  done
}

start "${base_env[@]}" Xvfb -displayfd 3 -screen 0 1280x800x24 -nolisten tcp \
  -auth "$xauthority" 3>"$session_dir/display"
xvfb_pid=${pids[-1]}
wait_until 'Xvfb 分配显示号' test -s "$session_dir/display"
read -r display_number < "$session_dir/display"
[[ $display_number =~ ^[0-9]+$ ]] || die 'Xvfb 返回的显示号无效'
display=:$display_number
printf 'add %s MIT-MAGIC-COOKIE-1 %s\n' "$display" "$cookie" | xauth -q -f "$xauthority"
unset cookie

bus=unix:path=$session_dir/bus
desktop_env=("${base_env[@]}" DISPLAY="$display" XAUTHORITY="$xauthority"
  DBUS_SESSION_BUS_ADDRESS="$bus" XDG_SESSION_TYPE=x11)
start "${desktop_env[@]}" dbus-daemon --session --nofork --address="$bus"
dbus_ready() {
  env -i "${desktop_env[@]}" dbus-send --session --print-reply --reply-timeout=300 \
    --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.ListNames \
    >/dev/null 2>&1
}
wait_until 'D-Bus 启动' dbus_ready
start "${desktop_env[@]}" "${wm[@]}"
wm_ready() {
  env -i "${desktop_env[@]}" xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null |
    sed -n '/window id # 0x[1-9a-f]/p' | {
      read -r line && [[ -n $line ]]
    }
}
wait_until '窗口管理器启动' wm_ready

token_file=$session_dir/token
openssl rand -hex 32 > "$token_file"
url=http://127.0.0.1:$port
# codeg-server 会在 stderr 输出启动令牌。滤掉该行并保留其他诊断。
start "${desktop_env[@]}" CODEG_HOST=127.0.0.1 CODEG_PORT="$port" CODEG_BRIDGE_PORTS=off \
  CODEG_VIRTUAL_XVFB_PID="$xvfb_pid" \
  CODEG_COMPUTER_USE=1 CODEG_HOME="$session_dir/data" CODEG_DATA_DIR="$session_dir/data" \
  CODEG_STATIC_DIR="$package_dir/web" bash -c '
    IFS= read -r CODEG_TOKEN < "$1" || exit 1
    export CODEG_TOKEN
    exec "$2"
  ' bash "$token_file" "$package_dir/codeg-server" 2> >(sed -u '/^\[SERVER\] Token: /d' >&2)
server_pid=${pids[-1]}
printf -v listen_addr '0100007F:%04X' "$port"
server_ready() {
  # net/tcp 列出整个网络命名空间的监听端口，还要确认套接字属于本次服务。
  local inode status
  inode=$(awk -v addr="$listen_addr" '$2 == addr && $4 == "0A" {print $10; exit}' \
    "/proc/$server_pid/net/tcp" 2>/dev/null) || return 1
  [[ -n $inode ]] || return 1
  readlink /proc/"$server_pid"/fd/* 2>/dev/null | grep -Fx "socket:[$inode]" >/dev/null || return 1
  # 即使检查后端口易主，探测也不带令牌。
  status=$(curl -q --noproxy '*' --max-time 1 -s -o /dev/null -w '%{http_code}' \
    -X POST "$url/api/health") || return 1
  [[ $status == 401 ]]
}
wait_until 'BeeCode 服务就绪（请检查端口是否已被占用）' server_ready

if [[ -v app_command[0] ]]; then
  start "${desktop_env[@]}" "${app_command[@]}"
fi
printf 'BeeCode 虚拟桌面已启动（%s）\n浏览器地址 %s\n令牌文件 %s\n' \
  "$display" "$url" "$token_file"

exit_status=0
wait -n "${pids[@]}" || exit_status=$?
printf 'BeeCode 虚拟桌面的子进程已退出（状态 %d），正在关闭会话。\n' "$exit_status" >&2
exit "$exit_status"
