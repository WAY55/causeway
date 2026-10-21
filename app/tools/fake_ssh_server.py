"""测试用的最小 SSH 服务器：密码/公钥认证、exec、shell、SFTP、direct-tcpip。

真实实现用于在没有外部 SSH 环境时端到端验证 SSHService。
"""

from __future__ import annotations

import errno
import os
import posixpath
import select
import socket
import threading
import time
from pathlib import Path

import paramiko


class _Handle(paramiko.SFTPHandle):
    def stat(self):
        try:
            return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def chattr(self, attr):
        return paramiko.SFTP_OP_UNSUPPORTED


class _SFTPServer(paramiko.SFTPServerInterface):
    def __init__(self, server, *largs, **kwargs):
        self.root = Path(kwargs.pop("root"))
        super().__init__(server, *largs, **kwargs)

    def _real(self, path: str) -> Path:
        clean = posixpath.normpath("/" + (path or "/")).lstrip("/")
        return self.root / clean

    def list_folder(self, path):
        real = self._real(path)
        try:
            entries = []
            for entry in sorted(real.iterdir()):
                attr = paramiko.SFTPAttributes.from_stat(entry.stat())
                attr.filename = entry.name
                entries.append(attr)
            return entries
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def stat(self, path):
        try:
            return paramiko.SFTPAttributes.from_stat(self._real(path).stat())
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def lstat(self, path):
        return self.stat(path)

    def open(self, path, flags, attr):
        real = self._real(path)
        try:
            if flags & os.O_WRONLY:
                mode = "wb" if (flags & os.O_TRUNC or not real.exists()) else "r+b"
            elif flags & os.O_RDWR:
                mode = "r+b"
            else:
                mode = "rb"
            if flags & os.O_APPEND:
                mode = "ab"
            if flags & os.O_CREAT and not real.exists():
                real.touch()
                mode = "ab" if flags & os.O_APPEND else "r+b"
            handle = _Handle(flags)
            handle.filename = str(real)
            handle.readfile = open(real, mode)
            handle.writefile = handle.readfile
            if attr is not None and attr.st_mode is not None:
                os.chmod(real, attr.st_mode & 0o777)
            return handle
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def remove(self, path):
        try:
            self._real(path).unlink()
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def rename(self, oldpath, newpath):
        try:
            os.replace(self._real(oldpath), self._real(newpath))
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def mkdir(self, path, attr):
        try:
            real = self._real(path)
            real.mkdir(parents=True)
            if attr is not None and attr.st_mode is not None:
                os.chmod(real, attr.st_mode & 0o777)
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def rmdir(self, path):
        try:
            self._real(path).rmdir()
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno or errno.EIO)

    def canonicalize(self, path):
        return posixpath.normpath(posixpath.join("/", path or "/"))


class _ServerInterface(paramiko.ServerInterface):
    def __init__(self, state: "FakeSSHServer"):
        self.state = state

    def check_auth_password(self, username, password):
        if username == self.state.username and password == self.state.password:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        if username == self.state.username:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password,publickey"

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        self.state.direct_targets[chanid] = destination
        return paramiko.OPEN_SUCCEEDED

    def check_channel_pty_request(
        self, channel, term, width, height, pixelwidth, pixelheight, modes
    ):
        self.state.shell_sizes.append((width, height))
        return True

    def check_channel_window_change_request(
        self, channel, width, height, pixelwidth, pixelheight
    ):
        self.state.shell_sizes.append((width, height))
        return True

    def check_channel_shell_request(self, channel):
        self.state.start_shell(channel)
        return True

    def check_channel_exec_request(self, channel, command):
        command_text = command.decode("utf-8", errors="replace")
        threading.Thread(
            target=self.state.run_exec, args=(channel, command_text), daemon=True
        ).start()
        return True

    def check_channel_subsystem_request(self, channel, name):
        if name != "sftp":
            return False
        handler = paramiko.SFTPServer(
            channel,
            name,
            self,
            sftp_si=_SFTPServer,
            root=str(self.state.root),
        )
        handler.start()
        return True


class FakeSSHServer:
    """监听 127.0.0.1 的临时 SSH 服务器。"""

    def __init__(
        self,
        root: Path,
        username: str = "tester",
        password: str = "secret",
        port: int = 0,
    ):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.username = username
        self.password = password
        self.requested_port = port
        key_path = self.root / "host_key"
        if key_path.exists():
            self.host_key = paramiko.RSAKey(filename=str(key_path))
        else:
            self.host_key = paramiko.RSAKey.generate(2048)
            self.host_key.write_private_key_file(str(key_path))
        self.direct_targets: dict[int, tuple[str, int]] = {}
        self.host = "127.0.0.1"
        self.port = 0
        self.transport: paramiko.Transport | None = None
        self._sock: socket.socket | None = None
        self._stop = threading.Event()
        self._listener: threading.Thread | None = None
        self._clients: list[paramiko.Transport] = []
        self.shell_sizes: list[tuple[int, int]] = []

    # ------------------------------------------------------------ 生命周期
    def start(self) -> "FakeSSHServer":
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((self.host, self.requested_port))
        listener.listen(8)
        listener.settimeout(0.2)
        self._sock = listener
        self.port = listener.getsockname()[1]
        self._listener = threading.Thread(target=self._accept_loop, daemon=True)
        self._listener.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._listener is not None:
            self._listener.join(timeout=2)
        for transport in list(self._clients):
            try:
                transport.close()
            except Exception:
                pass
        if self._sock is not None:
            self._sock.close()

    # ------------------------------------------------------------ 连接处理
    def _accept_loop(self) -> None:
        assert self._sock is not None
        while not self._stop.is_set():
            try:
                client, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._serve_client, args=(client,), daemon=True).start()

    def _serve_client(self, client: socket.socket) -> None:
        transport = paramiko.Transport(client)
        transport.add_server_key(self.host_key)
        interface = _ServerInterface(self)
        try:
            transport.start_server(server=interface)
        except Exception:
            transport.close()
            return
        self._clients.append(transport)
        self.transport = transport
        while not self._stop.is_set() and transport.is_active():
            channel = transport.accept(0.2)
            if channel is None:
                continue
            target = self.direct_targets.pop(channel.get_id(), None)
            if target:
                threading.Thread(
                    target=self._forward, args=(channel, target), daemon=True
                ).start()

    def _forward(self, channel, target: tuple[str, int]) -> None:
        try:
            upstream = socket.create_connection(target, timeout=5)
        except OSError:
            channel.close()
            return
        try:
            while True:
                readable, _, _ = select.select([channel, upstream], [], [], 1.0)
                if channel in readable:
                    data = channel.recv(65536)
                    if not data:
                        break
                    upstream.sendall(data)
                if upstream in readable:
                    data = upstream.recv(65536)
                    if not data:
                        break
                    channel.sendall(data)
        except Exception:
            pass
        finally:
            try:
                upstream.close()
            except OSError:
                pass
            channel.close()

    # ------------------------------------------------------------ 命令与 shell
    def run_exec(self, channel, command: str) -> None:
        try:
            self._run_exec(channel, command)
        except Exception:
            try:
                channel.close()
            except Exception:
                pass

    def _run_exec(self, channel, command: str) -> None:
        # 等客户端的 exec 请求确认包回来，避免过早关闭通道
        time.sleep(0.05)
        parts = command.split()
        if not parts:
            channel.send_exit_status(0)
            channel.close()
            return
        name, args = parts[0], parts[1:]
        if name == "echo":
            channel.sendall((" ".join(args) + "\n").encode("utf-8"))
            channel.send_exit_status(0)
        elif name == "pwd":
            channel.sendall(b"/\n")
            channel.send_exit_status(0)
        elif name == "whoami":
            channel.sendall((self.username + "\n").encode("utf-8"))
            channel.send_exit_status(0)
        elif name == "exit":
            channel.send_exit_status(int(args[0]) if args else 0)
        elif name == "fail":
            channel.sendall_stderr(b"boom\n")
            channel.send_exit_status(1)
        elif name == "big":
            channel.sendall(b"a" * 2_400_000)
            channel.send_exit_status(0)
        else:
            channel.sendall_stderr(f"{name}: command not found\n".encode("utf-8"))
            channel.send_exit_status(127)
        time.sleep(0.02)
        channel.close()

    def start_shell(self, channel) -> None:
        threading.Thread(target=self._shell_loop, args=(channel,), daemon=True).start()

    def _shell_loop(self, channel) -> None:
        channel.sendall(
            b"\r\nfake-ssh ready\r\n"
            b"wide: \xe4\xb8\xad\xe6\x96\x87\xe5\xae\xbd\xe5\xad\x97\xe7\xac\xa6\xe6\xb5\x8b\xe8\xaf\x95 OK\r\n"
            b"mixed: abc\xe4\xb8\xad\xe6\x96\x87def | end\r\n"
            b"$ "
        )
        try:
            while True:
                data = channel.recv(1024)
                if not data:
                    break
                debug = os.environ.get("FAKE_SSH_DEBUG_LOG")
                if debug:
                    with open(debug, "a", encoding="utf-8") as handle:
                        handle.write(data.hex() + "\n")
                text = data.decode("utf-8", errors="replace")
                if "\x03" in text:
                    channel.sendall(b"^C\r\n$ ")
                    continue
                channel.sendall(data)
                if "\r" in text or "\n" in text:
                    channel.sendall(b"\r\n$ ")
        except Exception:
            pass
        finally:
            try:
                channel.close()
            except Exception:
                pass


def free_port() -> int:
    """获取一个当前空闲的本地端口。"""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    time.sleep(0.01)
    return port
