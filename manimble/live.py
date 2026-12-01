"""Read-only event stream for the editor.

A slide an agent changed has to reach the open view without a reload, and the
view cannot poll for it: every poll would be a real plugin call, which the host
records. So the deck's own files are watched here and the change is pushed over
one long-lived SSE response, fetched through the same /plugin-data capability as
the images. Nothing here mutates the deck.
"""

import json
import queue
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_CLIENTS = 4
BACKLOG = 64
HEARTBEAT = 15.0
POLL = 0.3


class Live:
    def __init__(self, deck):
        self.deck = Path(deck)
        self.token = secrets.token_hex(16)
        self.lock = threading.Lock()
        self.clients = set()
        self.closed = threading.Event()
        self.server = None
        self.seen = None

    # -- transport ---------------------------------------------------------
    def start(self):
        live = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path != "/events" or self.headers.get("authorization") != f"Bearer {live.token}":
                    self.send_response(404)
                    self.send_header("content-length", "0")
                    self.end_headers()
                    return
                stream = live.subscribe()
                if stream is None:
                    self.send_response(429)
                    self.send_header("content-length", "0")
                    self.end_headers()
                    return
                self.close_connection = True
                try:
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.send_header("cache-control", "no-store")
                    self.send_header("connection", "close")
                    self.end_headers()
                    self.wfile.write(b": ready\n\n")
                    self.wfile.flush()
                    while not live.closed.is_set():
                        try:
                            payload = stream.get(timeout=HEARTBEAT)
                        except queue.Empty:
                            payload = ": keepalive\n\n"
                        self.wfile.write(payload.encode() + b"\n")
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    live.unsubscribe(stream)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.seen = self.fingerprint()
        threading.Thread(target=self.watch, daemon=True).start()
        return self.port()

    def port(self):
        return self.server.server_address[1]

    def endpoint(self):
        return {
            "id": "live",
            "baseUrl": f"http://127.0.0.1:{self.port()}",
            "protocol": "http",
            "headers": {"authorization": f"Bearer {self.token}"},
            "routes": [{"pathPrefix": "/events", "methods": ["GET"]}],
        }

    def close(self):
        self.closed.set()
        with self.lock:
            clients, self.clients = list(self.clients), set()
        for stream in clients:
            stream.put_nowait(": closed\n\n")
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.server = None

    # -- subscribers -------------------------------------------------------
    def subscribe(self):
        with self.lock:
            if len(self.clients) >= MAX_CLIENTS:
                return None
            stream = queue.Queue(maxsize=BACKLOG)
            self.clients.add(stream)
            return stream

    def unsubscribe(self, stream):
        with self.lock:
            self.clients.discard(stream)

    def publish(self, event):
        payload = "data: " + json.dumps(event) + "\n\n"
        with self.lock:
            clients = list(self.clients)
        for stream in clients:
            try:
                stream.put_nowait(payload)
            except queue.Full:
                # A view that fell behind is told to re-read the deck rather
                # than shown a partial history.
                while not stream.empty():
                    stream.get_nowait()
                stream.put_nowait('data: {"type":"resync"}\n\n')

    # -- watching ----------------------------------------------------------
    def fingerprint(self):
        parts = []
        try:
            for path in sorted(self.deck.glob("*.py")):
                stat = path.stat()
                parts.append((path.name, stat.st_mtime_ns, stat.st_size))
            order = self.deck / "order.txt"
            if order.is_file():
                stat = order.stat()
                parts.append(("order.txt", stat.st_mtime_ns, stat.st_size))
        except OSError:
            return None
        return tuple(parts)

    def watch(self):
        while not self.closed.is_set():
            time.sleep(POLL)
            now = self.fingerprint()
            if now is None or now == self.seen:
                continue
            self.seen = now
            self.publish({"type": "source"})
