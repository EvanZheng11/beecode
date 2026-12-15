#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
exec python3 - <<'PY'
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request

server = r"""#!/usr/bin/env python3
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import sys

assert os.environ['CODEG_HOST'] == '127.0.0.1'
assert os.environ['CODEG_COMPUTER_USE'] == '1'
assert os.environ['CODEG_BRIDGE_PORTS'] == 'off'
assert 'WAYLAND_DISPLAY' not in os.environ
assert 'AT_SPI_BUS_ADDRESS' not in os.environ
assert 'XDG_CONFIG_HOME' not in os.environ
assert os.environ['CODEG_HOME'] == os.environ['CODEG_DATA_DIR']
session = Path(os.environ['HOME']).parent
assert session == Path(os.environ['CODEG_DATA_DIR']).parent
assert Path(os.environ['CODEG_STATIC_DIR'], 'index.html').is_file()
assert os.environ['DBUS_SESSION_BUS_ADDRESS'] == f'unix:path={session}/bus'
assert (session / 'bus').is_socket()
xvfb = Path('/proc') / str(int(os.environ['CODEG_VIRTUAL_XVFB_PID']))
assert xvfb.stat().st_uid == os.getuid()
assert f'PPid:\t{os.getppid()}' in (xvfb / 'status').read_text().splitlines()
assert (xvfb / 'exe').resolve().name == 'Xvfb'
args = (xvfb / 'cmdline').read_text().split('\0')
assert args[args.index('-auth') + 1] == os.environ['XAUTHORITY']
assert args[args.index('-nolisten') + 1] == 'tcp'
token = os.environ['CODEG_TOKEN']
print('[SERVER] Token:', token, file=sys.stderr)

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if 'Authorization' in self.headers:
            (session / 'received-auth').touch()
        valid = self.headers.get('Authorization') == 'Bearer ' + token
        self.send_response(200 if valid else 401)
        self.end_headers()

    def log_message(self, *args):
        pass

HTTPServer(('127.0.0.1', int(os.environ['CODEG_PORT'])), Handler).serve_forever()
"""

fixture_env = dict(os.environ, DISPLAY=":65534", WAYLAND_DISPLAY="fixture",
                   DBUS_SESSION_BUS_ADDRESS="unix:path=/unused-fixture",
                   AT_SPI_BUS_ADDRESS="unix:path=/unused-fixture",
                   XDG_CONFIG_HOME="/unused-fixture", CODEG_HOST="0.0.0.0", CODEG_VIRTUAL_XVFB_PID="0",
                   CODEG_TOKEN="unused-fixture", CODEG_DATA_DIR="/unused-fixture")
app = ["bash", "-c", '[[ ! -v CODEG_VIRTUAL_XVFB_PID ]] && exec "$@"', "bash",
       "xmessage", "-title", "BeeCode isolated test", "BeeCode isolated test"]
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    port = str(sock.getsockname()[1])
url = f"http://127.0.0.1:{port}/api/health"
opener = build_opener(ProxyHandler({}))


def health(token=None):
    headers = {} if token is None else {"Authorization": "Bearer " + token}
    try:
        with opener.open(Request(url, method="POST", headers=headers), timeout=2) as response:
            return response.status
    except HTTPError as error:
        return error.code


with tempfile.TemporaryDirectory(prefix="beecode-desktop-test.") as tmp:
    package = Path(tmp)
    (package / "web").mkdir()
    (package / "web/index.html").touch()
    launcher = package / "beecode-virtual-desktop.sh"
    shutil.copy2("beecode-virtual-desktop.sh", launcher)
    (package / "codeg-server").write_text(server)
    (package / "codeg-server").chmod(0o700)
    (package / "codeg-computer-helper").symlink_to("/usr/bin/true")
    log_path = package / "log"
    with log_path.open("w") as log:
        start = time.monotonic()
        process = subprocess.Popen([launcher, "--port", port, "--", *app], env=fixture_env,
                                   stdout=log, stderr=log)
        try:
            while time.monotonic() - start < 40:
                output = log_path.read_text()
                match = re.search(r"令牌文件 (.+)", output)
                if match:
                    break
                assert process.poll() is None, output
                time.sleep(0.05)
            else:
                raise AssertionError(log_path.read_text())
            token_path = Path(match.group(1))
            session = token_path.parent
            assert token_path.stat().st_mode & 0o777 == 0o600
            token = token_path.read_text().strip()
            assert len(token) == 64 and token != fixture_env["CODEG_TOKEN"]
            received_auth = session / 'received-auth'
            assert not received_auth.exists(), "就绪探测不应发送认证头"
            assert health() == 401 and health(token) == 200
            received_auth.unlink()
            display = ":" + (session / "display").read_text().strip()
            xenv = dict(os.environ, DISPLAY=display, XAUTHORITY=str(session / "Xauthority"))
            for _ in range(40):
                tree = subprocess.check_output(["xwininfo", "-root", "-tree"], env=xenv, text=True)
                if "BeeCode isolated test" in tree:
                    break
                time.sleep(0.05)
            else:
                raise AssertionError(tree)

            denied = subprocess.run(["xwininfo", "-root"], capture_output=True,
                                    env=dict(xenv, XAUTHORITY=str(package / "absent")))
            assert denied.returncode != 0, "X11 接受了未持有 cookie 的客户端"
            print(f"Xvfb 身份、独立 D-Bus、真实窗口和 HTTP 认证检查通过，耗时 {time.monotonic() - start:.2f} 秒")

            def child_pids():
                children = Path(f"/proc/{process.pid}/task/{process.pid}/children").read_text()
                return [int(pid) for pid in children.split()]

            pids = child_pids()
            assert len(pids) >= 5, pids

            collision = subprocess.run([launcher, "--port", port], env=fixture_env, text=True,
                                       capture_output=True, timeout=40)
            assert not received_auth.exists(), "占用端口的进程收到了另一个会话的认证头"
            assert collision.returncode != 0, collision.stdout
            assert "虚拟桌面已启动" not in collision.stdout, collision.stdout
            assert "端口" in collision.stderr, collision.stderr
            assert health(token) == 200
        finally:
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                process.wait(timeout=10)
    assert process.returncode == 143
    assert not session.exists(), session
    assert not Path("/tmp/.X11-unix", "X" + display[1:]).exists()
    assert not any(Path(f"/proc/{pid}").exists() for pid in pids), pids
    assert token not in log_path.read_text()
    print("端口冲突未发送认证头，令牌过滤、SIGTERM 及会话资源回收检查通过")
PY
