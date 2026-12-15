#!/usr/bin/env bash
# 只在新建的虚拟桌面中运行。参数是从指定提交构建的 agent-desktop。
set -euo pipefail
unset LD_LIBRARY_PATH
cua="$HOME/.local/share/app.codeg/acp-binaries/@cua-driver/0.36.0/linux-x86_64/cua-driver"
agent=$(realpath "${1:?请给出 agent-desktop 可执行文件路径}")
printf '%s  %s\n' d09deb163d5c505493c865c0882ccf261d460c515afe9df1ad1e5d4173f2a4f9 "$cua" | sha256sum -c -
sha256sum "$agent"
work=$(mktemp -d /tmp/beecode-bench.XXXXXXXX)
# 会话总线关闭后，xfconfd 仍会短暂回写配置。
trap 'sleep 1; rm -rf -- "$work"' EXIT
cd "$work"
env -i PATH=/usr/bin:/bin LC_ALL=C.UTF-8 HOME="$work" TMPDIR="$work" \
  XDG_RUNTIME_DIR="$work" XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 GIO_USE_VFS=local \
  CUA_DRIVER_RS_TELEMETRY_ENABLED=false CUA_TELEMETRY_ENABLED=false \
  CUA_DRIVER_RS_UPDATE_CHECK=false CUA_DRIVER_EMBEDDED=1 CUA_DRIVER_DISABLE_RUN_SCRIPT=1 \
  xvfb-run -a dbus-run-session -- /usr/bin/python3 -u - "$cua" "$agent" <<'PY'
import json
import multiprocessing as mp
import os
import signal
import subprocess as sp
import sys
import time
from contextlib import ExitStack
from statistics import median
from tempfile import TemporaryDirectory

cua, agent = sys.argv[1:]


def editor(title, pipe):
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import GLib
    GLib.set_prgname(title)
    GLib.set_application_name(title)
    from gi.repository import Gtk
    win = Gtk.Window(title=title)
    field = Gtk.Entry()
    field.get_accessible().set_name(title)
    field.set_text('Initial' if title == 'BenchTarget' else '')
    losses = 0

    def lost(*_):
        nonlocal losses
        losses += 1

    def read(*_):
        pipe.recv()
        pipe.send((field.get_text(), field.has_focus(), losses))
        return True

    field.connect('focus-out-event', lost)
    GLib.io_add_watch(pipe.fileno(), GLib.IO_IN, read)
    win.add(field)
    win.show_all()
    field.grab_focus()
    pipe.send(win.get_window().get_xid())
    Gtk.main()


def receive(pipe):
    if not pipe.poll(10):
        raise TimeoutError('测试应用没有响应')
    return pipe.recv()


def spawn(title):
    pipe, child = mp.Pipe()
    proc = mp.get_context('fork').Process(target=editor, args=(title, child), daemon=True)
    proc.start()
    xid = receive(pipe)

    def state():
        pipe.send(None)
        return receive(pipe)

    return proc.pid, xid, state


def start(stack, *args, **options):
    proc = stack.enter_context(sp.Popen(args, **options))
    stack.callback(proc.kill)
    return proc


def xdo(*args):
    return sp.check_output(['xdotool', *args], timeout=5).strip()


def rpc(proc, i, method, params):
    req = dict(jsonrpc='2.0', method=method, params=params)
    if i:
        req['id'] = i
    proc.stdin.write(json.dumps(req).encode() + b'\n')
    proc.stdin.flush()
    if i:
        signal.alarm(25)
        try:
            line = proc.stdout.readline()
        finally:
            signal.alarm(0)
        reply = json.loads(line)
        if reply.get('id') != i or 'error' in reply or reply['result'].get('isError'):
            raise RuntimeError(f'MCP 请求 {i} 失败')
        return reply['result'], len(line)


def timed_out(*_):
    raise TimeoutError('驱动超时')


def cli(env, *args):
    p = sp.run([agent, *args], env=env, stdout=sp.PIPE, timeout=25)
    reply = json.loads(p.stdout)
    if p.returncode or not reply['ok']:
        raise RuntimeError(reply.get('error', {}).get('code', 'CLI 请求失败'))
    return reply['data'], len(p.stdout)


def connect(stack, env):
    proc = start(stack, cua, 'mcp', '--direct', '--no-overlay', env=env,
                 stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL)
    result, size = rpc(proc, 1, 'initialize', dict(protocolVersion='2025-06-18',
                          capabilities={}, clientInfo=dict(name='bench', version='1')))
    if result['serverInfo']['version'] != '0.36.0':
        raise RuntimeError('cua-driver 版本不符')
    rpc(proc, None, 'notifications/initialized', {})
    return proc, size


def snapshot(proc, i, env):
    if proc:
        args = dict(pid=pid, window_id=xid, include_screenshot=False,
                    include_accessibility_tree=True, timeout_ms=20000, full_output=True)
        result, size = rpc(proc, i, 'tools/call', dict(name='get_window_state', arguments=args))
        data = result['structuredContent']
        if (data['pid'], data['window_id']) != (pid, xid) or data['truncated']:
            raise RuntimeError('目标窗口不符或快照不完整')
        field, = data['elements']
        return field['element_token'], field['value'], size
    data, size = cli(env, 'snapshot', '--window-id', window, '--timeout-ms', '20000')
    if data['window']['title'] != 'BenchTarget' or not data['complete']:
        raise RuntimeError('目标窗口不符或快照不完整')
    field, = data['tree']['children']
    return field['ref_id'], field['value'], size


def assign(proc, i, env, ref, text):
    if proc:
        args = dict(pid=pid, window_id=xid, delivery_mode='background', element_token=ref, value=text)
        result, size = rpc(proc, i, 'tools/call', dict(name='set_value', arguments=args))
        data = result['structuredContent']
        if data['effect'] != 'confirmed' or data['delivery']['mode'] != 'background':
            raise RuntimeError('后台赋值未确认')
    else:
        _, size = cli(env, 'set-value', ref, text)
    return size


def pair(driver, n):
    with TemporaryDirectory() as home, ExitStack() as children:
        env = dict(os.environ, HOME=home, TMPDIR=home)
        proc = None
        for phase, i in [('冷', 2), ('热', 5)]:
            text = f'样本{n:02}{phase}{driver[0]}'
            before = target()[0]
            typed, focused, losses = front()
            pointer = xdo('getmouselocation')
            if not focused or int(xdo('getwindowfocus')) != front_id or before == text:
                raise RuntimeError('初始焦点或文本不符合条件')
            size = 0
            t0 = time.perf_counter()
            if driver == 'cua' and phase == '冷':
                proc, size = connect(children, env)
            t1 = time.perf_counter()
            ref, seen, first = snapshot(proc, i, env)
            t2 = time.perf_counter()
            if not ref or seen != before:
                raise RuntimeError('快照与控件不符，停止赋值')
            write = assign(proc, i + 1, env, ref, text)
            t3 = time.perf_counter()
            _, actual, last = snapshot(proc, i + 2, env)
            t4 = time.perf_counter()
            after, focused, current = front()
            ok = (actual == target()[0] == text and focused and current == losses
                  and int(xdo('getwindowfocus')) == front_id and pointer == xdo('getmouselocation')
                  and after == 'a' * len(after) and len(after) > len(typed))
            row = [v * 1000 for v in (t1-t0, t2-t1, t3-t2, t4-t3, t4-t0)]
            row += [first, write, last, size + first + write + last]
            print(driver, phase, n, '通过' if ok else '失败', *(round(v, 3) for v in row))
            samples[driver, phase].append((ok, row))
            if not focused or current != losses:
                raise RuntimeError('测试应用丢失焦点，停止输入')


signal.signal(signal.SIGALRM, timed_out)
samples = {(d, p): [] for d in ('cua', 'agent') for p in ('冷', '热')}
with ExitStack() as stack:
    start(stack, 'xfwm4', '--compositor=off')
    for _ in range(200):
        if b'window id #' in sp.check_output(['xprop', '-root', '_NET_SUPPORTING_WM_CHECK']):
            break
        time.sleep(.05)
    else:
        raise RuntimeError('xfwm4 未就绪')
    pid, xid, target = spawn('BenchTarget')
    _, front_id, front = spawn('BenchFront')
    xdo('windowactivate', '--sync', str(front_id))
    version = sp.check_output([agent, '--version'], timeout=10).decode().strip()
    if '1.0.2' not in version.split():
        raise RuntimeError(f'agent-desktop 版本不符：{version}')
    windows, _ = cli(os.environ, 'list-windows')
    window, = (w['id'] for w in windows if w['title'] == 'BenchTarget' and w['pid'] == pid)
    start(stack, 'xdotool', 'type', '--delay', '20', 'a' * 30000)
    print('驱动 阶段 序号 结果 初始化ms 首读ms 赋值ms 读回ms 总ms 首读B 赋值B 读回B 总B')
    print('起始负载', os.getloadavg())
    for n in range(1, 11):
        for driver in (('cua', 'agent') if n % 2 else ('agent', 'cua')):
            pair(driver, n)
    print('结束负载', os.getloadavg())

print('同列顺序：中位数/P95（每组 10 次，最近秩 P95 即最大值）')
for (driver, phase), entries in samples.items():
    passed = sum(ok for ok, _ in entries)
    cols = zip(*(row for _, row in entries))
    print(driver, phase, f'{passed}/10', *(f'{median(c):.2f}/{max(c):.2f}' for c in cols))
if not all(ok for entries in samples.values() for ok, _ in entries):
    sys.exit('有样本未通过')
PY
