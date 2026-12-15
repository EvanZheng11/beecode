#!/usr/bin/env bash
# 在临时桌面跑真实 Helper 测试，避免访问日常窗口和剪贴板。
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
for tool in cargo Xvfb xvfb-run dbus-run-session xfwm4 zenity xdotool; do
  command -v "$tool" >/dev/null || { echo "缺少 $tool" >&2; exit 1; }
done
driver=${CODEG_TEST_DRIVER_DIR:-"$HOME/.local/share/app.codeg/acp-binaries/@cua-driver"}
test -d "$driver" || { echo '请先安装电脑操作驱动' >&2; exit 1; }
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir -p "$root/acp-binaries"
cp -R "$driver" "$root/acp-binaries/"
cargo build --locked -p codeg-computer-helper --bin codeg-computer-helper
helper=$(realpath "${CARGO_TARGET_DIR:-target}/debug/codeg-computer-helper")
test -x "$helper"
cargo test --locked --no-default-features --features server-bin --test computer_x11 --no-run --message-format=json > "$root/build.jsonl"
exe=$(node -e 'const parts = require("fs").readFileSync(0,"utf8").trim().split("\n").map(JSON.parse); console.log(parts.find(p=>p.target?.name==="computer_x11" && p.executable).executable)' < "$root/build.jsonl")
env -i HOME="$root" XDG_RUNTIME_DIR="$root" CODEG_HOME="$root" CODEG_COMPUTER_HELPER_BIN="$helper" \
  PATH=/usr/bin:/bin LANG=C.UTF-8 GDK_BACKEND=x11 XDG_SESSION_TYPE=x11 \
  timeout 180 xvfb-run -a dbus-run-session -- bash -euc '
    xfwm4 --compositor=off & wm=$!
    zenity --entry --title=BeeCodeTarget --text=Example --entry-text=initial & target=$!
    xdotool search --sync --onlyvisible --name "^BeeCodeTarget$" >/dev/null
    zenity --entry --title=BeeCodeForeground --text=Front & front=$!
    trap "kill $front $target $wm 2>/dev/null || true" EXIT
    id=$(xdotool search --sync --onlyvisible --name "^BeeCodeForeground$")
    xdotool windowactivate --sync "$id"
    BEECODE_TEST_TARGET_PID=$target BEECODE_TEST_FRONT_ID=$id "$1" --ignored --nocapture real_background_batch
  ' bash "$exe"
