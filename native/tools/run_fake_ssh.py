"""启动一个监听 127.0.0.1 的测试 SSH 服务器，打印端口后持续运行。

用途：在没有外部 SSH 环境的机器上做端到端验证（密码 tester/secret）。
依赖：paramiko（可用项目根目录的 .venv）。
用法：python native/tools/run_fake_ssh.py [端口文件路径]
环境变量：FAKE_SSH_PORT 指定监听端口（默认随机），FAKE_SSH_DEBUG_LOG 记录客户端发送的原始字节
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fake_ssh_server import FakeSSHServer


def main() -> int:
    root = Path(__file__).resolve().parents[2] / ".artifacts" / "fake-ssh-root"
    root.mkdir(parents=True, exist_ok=True)
    port = int(os.environ.get("FAKE_SSH_PORT", "0") or "0")
    server = FakeSSHServer(root=root, port=port).start()
    if len(sys.argv) > 1:
        Path(sys.argv[1]).write_text(str(server.port), encoding="ascii")
    print(server.port, flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        server.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
