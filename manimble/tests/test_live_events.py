"""The editor's change stream: authorized, pushes a real edit, and closes."""

import importlib.util
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib import error, request


PLUGIN = Path(__file__).resolve().parents[1]


def load_live():
    spec = importlib.util.spec_from_file_location("manimble_live", PLUGIN / "live.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class LiveStream(unittest.TestCase):
    def setUp(self):
        self.live_module = load_live()
        deck = Path(tempfile.mkdtemp())
        (deck / "slides.py").write_text("class Intro:\n    pass\n")
        self.live = self.live_module.Live(deck)
        self.live.start()
        self.deck = deck
        self.addCleanup(self.live.close)

    def url(self):
        return f"http://127.0.0.1:{self.live.port()}/events"

    def test_requires_the_instance_token(self):
        with self.assertRaises(error.HTTPError) as caught:
            request.urlopen(self.url(), timeout=5)
        self.assertEqual(caught.exception.code, 404)

    def test_pushes_a_source_change(self):
        token = self.live.token
        events = []
        ready = threading.Event()

        def listen():
            call = request.Request(self.url(), headers={"authorization": f"Bearer {token}"})
            with request.urlopen(call, timeout=10) as response:
                ready.set()
                for line in response:
                    line = line.decode().rstrip("\n")
                    if line.startswith("data: "):
                        events.append(json.loads(line[6:]))
                        return

        threading.Thread(target=listen, daemon=True).start()
        self.assertTrue(ready.wait(5))
        # The watcher polls, so leave it a few beats to notice the write.
        (self.deck / "slides.py").write_text("class Intro:\n    pass\n\nclass Next:\n    pass\n")
        deadline = time.monotonic() + 5
        while not events and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(events, [{"type": "source"}])

    def test_a_fifth_view_is_refused(self):
        streams = [self.live.subscribe() for _ in range(self.live_module.MAX_CLIENTS)]
        self.assertTrue(all(streams))
        self.assertIsNone(self.live.subscribe())
        for stream in streams:
            self.live.unsubscribe(stream)
        self.assertIsNotNone(self.live.subscribe())


if __name__ == "__main__":
    unittest.main()
