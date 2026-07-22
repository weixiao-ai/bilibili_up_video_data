"""Temporary localhost TCP forward used by remote-only browser smoke tests."""

import os
import select
import socketserver
import threading

import paramiko


SSH_HOST = os.environ["SSH_FORWARD_HOST"]
SSH_USER = os.environ.get("SSH_FORWARD_USER", "root")
SSH_PASSWORD = os.environ["SSH_FORWARD_PASSWORD"]
LOCAL_PORT = int(os.environ.get("SSH_FORWARD_LOCAL_PORT", "3105"))
REMOTE_PORT = int(os.environ.get("SSH_FORWARD_REMOTE_PORT", "3104"))
MAX_RUNTIME_SECONDS = int(os.environ.get("SSH_FORWARD_TIMEOUT_SECONDS", "300"))


class ForwardHandler(socketserver.BaseRequestHandler):
    def handle(self):
        channel = self.server.transport.open_channel(
            "direct-tcpip",
            ("127.0.0.1", REMOTE_PORT),
            self.request.getpeername(),
        )
        if channel is None:
            return
        self.request.settimeout(1)
        try:
            while not self.server.stop_event.is_set():
                readable, _, _ = select.select([self.request, channel], [], [], 1)
                if self.request in readable:
                    data = self.request.recv(65_536)
                    if not data:
                        break
                    channel.sendall(data)
                if channel in readable:
                    data = channel.recv(65_536)
                    if not data:
                        break
                    self.request.sendall(data)
        finally:
            channel.close()


class ForwardServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = False
    block_on_close = True


def main():
    if MAX_RUNTIME_SECONDS < 1:
        raise ValueError("SSH_FORWARD_TIMEOUT_SECONDS must be positive")
    client = paramiko.SSHClient()
    client.load_system_host_keys()
    known_hosts = os.environ.get("SSH_FORWARD_KNOWN_HOSTS")
    if known_hosts:
        client.load_host_keys(os.path.expanduser(known_hosts))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    transport = None
    server = None
    timer = None
    try:
        client.connect(SSH_HOST, username=SSH_USER, password=SSH_PASSWORD, timeout=15)
        transport = client.get_transport()
        if transport is None or not transport.is_active():
            raise RuntimeError("SSH transport is not active")
        server = ForwardServer(("127.0.0.1", LOCAL_PORT), ForwardHandler)
        server.transport = client.get_transport()
        server.stop_event = threading.Event()
        timer = threading.Timer(MAX_RUNTIME_SECONDS, lambda: (server.stop_event.set(), server.shutdown()))
        timer.daemon = True
        timer.start()
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if server is not None:
            server.stop_event.set()
        if timer is not None:
            timer.cancel()
            timer.join(timeout=2)
        if server is not None:
            server.server_close()
        if transport is not None:
            transport.close()
        client.close()


if __name__ == "__main__":
    main()
