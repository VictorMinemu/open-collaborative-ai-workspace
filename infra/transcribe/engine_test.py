"""python3 -I infra/transcribe/engine_test.py: the engine's own logic with a stand-in worker (no model, no FFmpeg)."""

import hashlib
import http.client
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name: str):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


server, worker, fetch_model = load("server"), load("worker"), load("fetch_model")

# The stand-in reads the file from stdin like worker.py and does what the file says.
STAND_IN = """
import json, sys, time
data = sys.stdin.buffer.read()
if data.startswith(b"SLEEP"): time.sleep(30)
if data.startswith(b"CRASH"): sys.exit(9)
if data.startswith(b"NOISE"): print("not json"); sys.exit(0)
if data.startswith(b"ERROR"): print(json.dumps({"error": data[6:].decode()})); sys.exit(0)
print(json.dumps({"duration": 2.5, "language": None,
                  "segments": [{"start": 0.0, "end": 2.5, "text": f"{len(data)} bytes"}]}))
"""


class Engine(unittest.TestCase):
    def setUp(self) -> None:
        settings = server.Settings()
        settings.command = [sys.executable, "-I", "-c", STAND_IN]
        self.settings = settings
        self.http = server.serve(settings, "127.0.0.1", 0)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.http.shutdown()
        self.http.server_close()

    def open(self, data: bytes, kind: str = "multipart/form-data; boundary=XX", path: str = "/v1/audio/transcriptions"):
        body = (
            b'--XX\r\nContent-Disposition: form-data; name="model"\r\n\r\nm\r\n'
            b'--XX\r\nContent-Disposition: form-data; name="file"; filename="a.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n'
            + data
            + b"\r\n--XX--\r\n"
        )
        connection = http.client.HTTPConnection("127.0.0.1", self.http.server_address[1], timeout=20)
        connection.request("POST", path, body, {"content-type": kind})
        return connection

    def post(self, data: bytes, **more):
        answer = self.open(data, **more).getresponse()
        return answer.status, json.loads(answer.read())

    def test_answers_verbose_json_and_passes_the_file_whole(self) -> None:
        data = b"\r\n--X\r\n" + bytes(range(256)) * 4096
        status, body = self.post(data)
        self.assertEqual(status, 200)
        self.assertEqual(body["text"], f"{len(data)} bytes")
        self.assertEqual(body["duration"], 2.5)
        self.assertEqual((body["segments"][0]["start"], body["segments"][0]["end"]), (0.0, 2.5))

    def test_refusals_have_their_own_status(self) -> None:
        for data, status, code in [
            (b"ERROR too_long", 413, "too_long"),
            (b"ERROR unreadable", 422, "unreadable"),
            (b"CRASH", 500, "failed"),
            (b"NOISE", 500, "failed"),
        ]:
            got, body = self.post(data)
            self.assertEqual((got, body["error"]["code"]), (status, code))
        self.assertEqual(self.post(b"x", kind="text/plain")[0], 400)
        self.assertEqual(self.post(b"x", path="/elsewhere")[0], 404)

    def test_one_at_a_time_and_free_again_when_the_caller_leaves(self) -> None:
        first = self.open(b"SLEEP")
        time.sleep(0.5)
        self.assertEqual(self.post(b"x")[0], 503)
        first.close()
        until = time.monotonic() + 10
        while (status := self.post(b"x")[0]) == 503 and time.monotonic() < until:
            time.sleep(0.1)
        self.assertEqual(status, 200)

    def test_ends_a_recording_that_is_too_slow(self) -> None:
        self.settings.deadline = 0.5
        self.assertEqual(self.post(b"SLEEP")[0], 504)
        self.assertEqual(self.post(b"x")[0], 200)

    def test_health(self) -> None:
        connection = http.client.HTTPConnection("127.0.0.1", self.http.server_address[1], timeout=5)
        connection.request("GET", "/health")
        self.assertEqual(connection.getresponse().status, 200)


class Lines(unittest.TestCase):
    def test_breaks_after_a_sentence_at_a_pause_and_at_the_limit(self) -> None:
        words = [("Uno", 0, 1), ("dos.", 1, 13), ("Tres", 13.2, 14), ("cuatro", 17, 18)]
        self.assertEqual(
            [(line["start"], line["text"]) for line in worker.lines_of(words)],
            [(0, "Uno dos."), (13.2, "Tres"), (17, "cuatro")],
        )
        long = worker.lines_of([("a", i, i + 1) for i in range(100)])
        self.assertTrue(all(line["end"] - line["start"] <= worker.LINE_MAX_SECONDS for line in long))
        self.assertEqual(sum(len(line["text"].split()) for line in long), 100)

    def test_nothing_said(self) -> None:
        self.assertEqual(worker.lines_of([]), [])
        self.assertEqual(worker.lines_of([(" ", 0, 1)]), [])


class Weights(unittest.TestCase):
    def test_keeps_only_the_pinned_bytes(self) -> None:
        good = b"weights"
        digest = hashlib.sha256(good).hexdigest()
        asked = []

        def web(data: bytes):
            def open_url(url, timeout):
                asked.append(url)
                return io.BytesIO(data)

            return open_url

        with tempfile.TemporaryDirectory() as folder:
            for bad in (b"altered", b"weights and more"):
                with self.assertRaises(ValueError):
                    fetch_model.fetch(folder, web(bad), digest, len(good))
                self.assertEqual(os.listdir(folder), [])
            self.assertEqual(fetch_model.fetch(folder, web(good), digest, len(good)), "downloaded")
            count = len(asked)
            self.assertEqual(fetch_model.fetch(folder, web(b"never asked"), digest, len(good)), "cached")
            self.assertEqual(len(asked), count)
            self.assertIn(fetch_model.REVISION, asked[0])


if __name__ == "__main__":
    unittest.main()
