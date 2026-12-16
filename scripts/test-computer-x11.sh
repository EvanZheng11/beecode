#!/usr/bin/env bash
# 在临时桌面跑真实 Helper 测试，避免访问日常窗口和剪贴板。
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
for tool in cargo node pgrep Xvfb xvfb-run dbus-daemon xfwm4 zenity xmessage xdotool python3; do
  command -v "$tool" >/dev/null || { echo "缺少 $tool" >&2; exit 1; }
done
driver=${CODEG_TEST_DRIVER_DIR:-"$HOME/.local/share/app.codeg/acp-binaries/@cua-driver"}
test -d "$driver" || { echo '请先安装电脑操作驱动' >&2; exit 1; }
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir -p "$root/acp-binaries"
cp -R "$driver" "$root/acp-binaries/"
# 桌面构建会在默认输出目录写入 sidecar 占位文件，测试单独构建真实 Helper。
helper_target="${CARGO_TARGET_DIR:-target}/computer-x11-helper"
cargo build --locked --target-dir "$helper_target" -p codeg-computer-helper --bin codeg-computer-helper
helper=$(realpath "$helper_target/debug/codeg-computer-helper")
test -s "$helper" && test -x "$helper" || { echo '测试 Helper 不可执行或为空' >&2; exit 1; }
cargo test --locked --no-default-features --features server-bin --test computer_x11 --no-run --message-format=json > "$root/build.jsonl"
exe=$(node -e 'const parts = require("fs").readFileSync(0,"utf8").trim().split("\n").map(JSON.parse); console.log(parts.find(p=>p.target?.name==="computer_x11" && p.executable).executable)' < "$root/build.jsonl")
env -i HOME="$root" XDG_RUNTIME_DIR="$root" CODEG_HOME="$root" CODEG_COMPUTER_HELPER_BIN="$helper" \
  PATH=/usr/bin:/bin LANG=C.UTF-8 GDK_BACKEND=x11 XDG_SESSION_TYPE=x11 GIO_USE_VFS=local \
  timeout 240 xvfb-run -a bash -euc '
    CODEG_VIRTUAL_XVFB_PID=$(pgrep -P "$PPID" -x Xvfb)
    export CODEG_VIRTUAL_XVFB_PID
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$(dirname "$XAUTHORITY")/bus"
    bus_pid=$(dbus-daemon --session --fork --address="$DBUS_SESSION_BUS_ADDRESS" --print-pid)
    trap "kill $bus_pid 2>/dev/null || true" EXIT
    xfwm4 --compositor=off & wm=$!
    zenity --entry --title=BeeCodeTarget --text=Example --entry-text=initial & target=$!
    xdotool search --sync --onlyvisible --name "^BeeCodeTarget$" >/dev/null
    zenity --entry --title=BeeCodeForeground --text=Front & front=$!
    trap "kill $front $target $wm $bus_pid 2>/dev/null || true" EXIT
    id=$(xdotool search --sync --onlyvisible --name "^BeeCodeForeground$")
    xdotool windowactivate --sync "$id"
    BEECODE_TEST_TARGET_PID=$target BEECODE_TEST_FRONT_ID=$id "$1" --ignored --nocapture real_background_batch
    xdotool windowmove --sync "$id" 60 70
    xmessage -title BeeCodePrivate -geometry 240x160+880+600 -buttons OK test & private=$!
    trap "kill $front $target $private $wm $bus_pid 2>/dev/null || true" EXIT
    private_id=$(xdotool search --sync --onlyvisible --name "^BeeCodePrivate$")
    xdotool windowactivate --sync "$private_id"
    BEECODE_TEST_FRONT_ID=$id BEECODE_TEST_PRIVATE_ID=$private_id "$1" --ignored --nocapture entire_screen_x11
    kill "$private"
    python3 -I ../scripts/computer-tray-fixture.py & tray=$!
    trap "kill $tray $front $target $wm $bus_pid 2>/dev/null || true" EXIT
    BEECODE_TEST_TRAY_PID=$tray "$1" --ignored --nocapture tray_window_is_restored_once
  ' bash "$exe"
