#!/usr/bin/python3
"""仅在新建的 Xvfb 会话内验证 Linux Chrome，不启动微信。"""

import ctypes as c
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess as sp
import sys
import tempfile
import time


def local_only():
    # 禁止创建 IPv4/IPv6 套接字；子进程继承过滤器。
    sec = c.CDLL("libseccomp.so.2")
    sec.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(sec.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise SystemExit("无法初始化 seccomp")
    # Xvfb 不隔离内核输入设备，禁止 UI_DEV_CREATE（linux/uinput.h）。
    rules = [(b"socket", 0, socket.AF_INET), (b"socket", 0, socket.AF_INET6),
             (b"ioctl", 1, 0x5501)]
    for name, index, value in rules:
        # x86_64 的 scmp_arg_cmp：按低 32 位匹配（SCMP_CMP_MASKED_EQ）。
        cmp = (c.c_uint64 * 3)((7 << 32) | index, 0xFFFFFFFF, value)
        nr = sec.seccomp_syscall_resolve_name(name)
        if nr < 0 or sec.seccomp_rule_add_array(ctx, 0x50000 | errno.EPERM, nr, 1, cmp):
            raise SystemExit("无法限制网络或输入设备")
    if sec.seccomp_load(ctx):
        raise SystemExit("无法加载 seccomp")
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.socket(family).close()
        except PermissionError:
            continue
        raise SystemExit("网络限制未生效")
    with open(os.devnull, "rb") as null:
        try:
            fcntl.ioctl(null, 0x5501)
        except PermissionError:
            return
        raise SystemExit("输入设备限制未生效")


def main():
    driver = Path.home() / ".local/share/app.codeg/acp-binaries/@cua-driver/0.36.0/linux-x86_64/cua-driver"
    if os.uname().machine != "x86_64" or hashlib.sha256(driver.read_bytes()).hexdigest() != (
        "d09deb163d5c505493c865c0882ccf261d460c515afe9df1ad1e5d4173f2a4f9"
    ):
        raise SystemExit("需要 Helper 固定的 Linux x86_64 cua-driver 0.36.0")
    print("微信 SKIP：本脚本不提供微信单实例 IPC 隔离", flush=True)
    local_only()
    with tempfile.TemporaryDirectory(prefix="beecode-native-", dir="/tmp") as home:
        env = dict(PATH="/usr/bin:/bin", HOME=home, TMPDIR=home, LANG="C.UTF-8",
                   XDG_RUNTIME_DIR=home, XDG_SESSION_TYPE="x11", XDG_CURRENT_DESKTOP="XFCE",
                   DBUS_SYSTEM_BUS_ADDRESS="unix:path=/dev/null", CUA_DRIVER_EMBEDDED="1",
                   CUA_TELEMETRY_ENABLED="false", CUA_DRIVER_RS_TELEMETRY_ENABLED="false",
                   CUA_DRIVER_RS_UPDATE_CHECK="false", CUA_DRIVER_DISABLE_RUN_SCRIPT="1")
        cmd = ["xvfb-run", "-a", "sh", "-c", 'exec "$@" 2>/dev/null', "sh",
               "dbus-run-session", "--", "/usr/bin/python3", "-I", "-u", "-c",
               "import runpy, sys; sys.excepthook = lambda t, *_: print('冒烟异常:', t.__name__); "
               "runpy.run_path(sys.argv[1])['probe'](sys.argv[2])",
               Path(__file__).resolve(), driver]
        with sp.Popen(cmd, cwd=home, env=env, start_new_session=True,
                      stdin=sp.DEVNULL, stderr=sp.DEVNULL) as run:
            try:
                return run.wait(timeout=70)
            except sp.TimeoutExpired:
                print("冒烟超时，停止测试进程组")
                return 1
            finally:
                try:
                    os.killpg(run.pid, signal.SIGTERM)
                    time.sleep(0.3)
                    os.killpg(run.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


def xdo(*args):
    return sp.check_output(["xdotool", *args], text=True).strip()


def probe(driver):
    wm = sp.Popen(["xfwm4", "--compositor=off"], stdout=sp.DEVNULL)
    for _ in range(100):
        if b"window id" in sp.check_output(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"]):
            break
        time.sleep(0.05)
    else:
        print("xfwm4 启动失败")
        sys.exit(1)
    page = Path.cwd() / "probe.html"
    page.write_text('''<input id="field" aria-label="BeeNativeField">
        <script>
        let tick = 0;
        setInterval(() => {
          const v = document.getElementById('field').value;
          document.title = 'BeeNativeProbe-' + (v === '' ? 'initial' :
              v === 'BeeAfter' ? 'changed' : 'unexpected') + '-' + ++tick;
        }, 100);
        </script>''')
    browser = sp.Popen([
        "/usr/bin/google-chrome", f"--user-data-dir={Path.cwd()}/profile", "--no-first-run",
        "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
        "--disable-component-update", "--disable-gpu", "--disable-dev-shm-usage",
        "--ozone-platform=x11", "--password-store=basic", "--force-renderer-accessibility",
        page.as_uri()], stdout=sp.DEVNULL)
    mcp = sp.Popen([driver, "mcp", "--direct", "--no-overlay"], stdin=sp.PIPE,
                   stdout=sp.PIPE, text=True)
    seq = 0

    def rpc(method, params, notify=False):
        nonlocal seq
        seq += 1
        request = dict(jsonrpc="2.0", method=method, params=params)
        if not notify:
            request["id"] = seq
        print(json.dumps(request), file=mcp.stdin, flush=True)
        if not notify:
            for line in mcp.stdout:
                reply = json.loads(line)
                if reply.get("id") == seq:
                    return reply["result"]
            print("驱动中断")
            sys.exit(1)

    def call(name, **arguments):
        result = rpc("tools/call", dict(name=name, arguments=arguments))
        if result.get("isError"):
            error = result.get("structuredContent") or {}
            code = error.get("code")
            print(name, "错误码", code, "原因码", error.get("cause"), "效果", error.get("effect"))
            if name == "set_value" and code == "set_value_unavailable":
                return None
            if name == "type_text" and code in {"background_unavailable", "uinput_unavailable"}:
                return None
            sys.exit(1)
        return result["structuredContent"]

    rpc("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                           clientInfo=dict(name="native-smoke", version="1")))
    rpc("notifications/initialized", {}, True)
    for _ in range(50):
        windows = call("list_windows", pid=browser.pid, on_screen_only=False)["windows"]
        matches = [w for w in windows if w["pid"] == browser.pid and "BeeNativeProbe-initial" in w["title"]]
        if len(matches) == 1:
            break
        if browser.poll() is not None:
            print("Chrome 启动失败", browser.returncode)
            sys.exit(1)
        time.sleep(0.2)
    else:
        print("未识别唯一测试窗口")
        sys.exit(1)
    target = dict(pid=browser.pid, window_id=matches[0]["window_id"])
    print("Chrome 已识别")
    front = sp.Popen(["zenity", "--entry", "--title=BeeFront"], stdout=sp.PIPE, text=True)
    xid = xdo("search", "--sync", "--onlyvisible", "--name", "^BeeFront$")
    xdo("windowactivate", "--sync", xid)
    time.sleep(0.3)
    pointer = xdo("getmouselocation", "--shell")
    if xdo("getactivewindow") != xid:
        print("前台未就绪")
        sys.exit(1)
    watch = sp.Popen(["stdbuf", "-oL", "xev", "-id", xid, "-event", "focus"], stdout=sp.PIPE)
    typing = sp.Popen(["xdotool", "type", "--delay", "60", "a" * 1000])
    time.sleep(0.2)

    def snapshot():
        state = call("get_window_state", **target, include_screenshot=False,
                     include_accessibility_tree=True, timeout_ms=20000, full_output=True)
        elems = state.get("elements", [])
        fields = [e for e in elems if e.get("label") == "BeeNativeField"]
        print("快照元素", len(elems), "目标", len(fields), "角色", [e.get("role") for e in fields],
              "含新值", "BeeAfter" in state["tree_markdown"])
        if len(fields) != 1 or fields[0].get("role") != "entry":
            sys.exit(1)
        if xdo("getactivewindow") != xid:
            print("快照后失焦")
            sys.exit(1)
        return f"{state['snapshot_id']}:{fields[0]['element_index']}"

    def page_status():
        # 用标题中的递增序号区分页面仍为空与标题未更新。
        before = xdo("getwindowname", str(target["window_id"]))
        for _ in range(30):
            time.sleep(0.1)
            title = xdo("getwindowname", str(target["window_id"]))
            if title != before and title.startswith("BeeNativeProbe-"):
                return title.split("-")[1]
        print("测试页面未更新")
        sys.exit(1)

    answer = call("set_value", **target, delivery_mode="background", element_token=snapshot(),
                  value="BeeAfter")
    if answer is None:
        token = snapshot()
        if page_status() != "initial":
            print("拒绝后页面状态异常，停止")
            sys.exit(1)
        answer = call("type_text", **target, delivery_mode="background", element_token=token,
                      text="BeeAfter")
    snapshot()
    status = page_status()
    if typing.poll() is not None or watch.poll() is not None:
        print("持续输入或焦点监听提前结束")
        sys.exit(1)
    typing.terminate()
    typing.wait()
    watch.terminate()
    lost = watch.communicate()[0].count(b"FocusOut")
    stable = xdo("getactivewindow") == xid and xdo("getmouselocation", "--shell") == pointer
    print("页面读回", status, "失焦", lost, "前台与指针首尾一致", stable)
    if not stable or lost:
        sys.exit(1)
    xdo("key", "Return")
    text = front.communicate(timeout=3)[0].rstrip("\n")
    print("前台输入字符数", len(text), "仅测试字符", set(text) == {"a"})
    if set(text) != {"a"} or wm.poll() is not None:
        sys.exit(1)
    if answer is None and status == "initial":
        print("Chrome LIMITED：可读取，后台输入不可用")
        sys.exit(3)
    if answer is None or status != "changed":
        print("Chrome FAIL：输入响应与页面不符")
        sys.exit(1)
    print("Chrome PASS：页面读回目标值")


if __name__ == "__main__":
    sys.exit(main())
