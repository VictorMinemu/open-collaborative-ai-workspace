"""Recordings to text on the CPU (ADR-0164): the engine of the `transcribe` compose profile.

  GET  /health                     200 once the server listens
  POST /v1/audio/transcriptions    OpenAI's multipart request (`file`; the other fields are accepted and ignored),
                                   answered in the `verbose_json` shape with timed segments

One recording at a time: another request meanwhile is 503 at once and the caller waits. Every recording runs in its own
process (worker.py) with a deadline, ended early when the caller goes away. Audio and text stay in memory and are never
logged: a log line has the status, the size and the seconds only. Refusals: 400 malformed, 413 too large or too long,
422 no readable audio, 500 failed, 503 busy, 504 too slow. Standard library only.
"""

import json
import os
import select
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_FILE = "cohere-transcribe-2.0-nano-Q8_0.gguf"
MAX_BODY = 210 * 1024 * 1024
BLOCK = 256 * 1024
STATUS_OF = {"too_long": 413, "unreadable": 422}


def whole(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    value = int(raw) if raw else default
    if not low <= value <= high:
        raise SystemExit(f"{name} must be between {low} and {high}")
    return value


class Settings:
    def __init__(self) -> None:
        self.max_seconds = whole("OCW_TRANSCRIBE_MAX_MINUTES", 60, 1, 240) * 60
        self.threads = whole("OCW_TRANSCRIBE_THREADS", 2, 1, 64)
        # A machine that cannot keep up with the recording itself is too slow for this.
        self.deadline = self.max_seconds + 120
        model = os.path.join(os.environ.get("OCW_TRANSCRIBE_MODELS", "/models"), MODEL_FILE)
        self.command = [
            sys.executable,
            "-I",
            os.path.join(HERE, "worker.py"),
            model,
            str(self.max_seconds),
            str(self.threads),
        ]


def file_part(body: bytearray, content_type: str) -> memoryview | None:
    """The `file` part of a multipart body, without copying it."""
    boundary = None
    for piece in content_type.split(";")[1:]:
        key, _, value = piece.strip().partition("=")
        if key.lower() == "boundary":
            boundary = value.strip('"')
    if not content_type.lower().startswith("multipart/form-data") or not boundary:
        return None
    mark = b"--" + boundary.encode("latin-1")
    at = body.find(mark)
    while at >= 0:
        head_start = at + len(mark) + 2
        head_end = body.find(b"\r\n\r\n", head_start)
        if head_end < 0:
            return None
        end = body.find(b"\r\n" + mark, head_end + 2)
        if end < 0:
            return None
        if b'name="file"' in body[head_start:head_end]:
            return memoryview(body)[head_end + 4 : end]
        at = end + 2
    return None


class Failed(Exception):
    def __init__(self, status: int, code: str, why: str = "") -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.why = why


class Gone(Exception):
    """The caller closed its connection."""


def closed(connection: socket.socket) -> bool:
    try:
        ready, _, _ = select.select([connection], [], [], 0)
        return bool(ready) and connection.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


def run(settings: Settings, audio: memoryview, connection: socket.socket) -> dict:
    child = subprocess.Popen(
        settings.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    out: list = []

    def feed() -> None:
        try:
            with child.stdin as pipe:
                pipe.write(audio)
        except OSError:
            pass  # the child ended first; its exit decides

    threads = [
        threading.Thread(target=feed, daemon=True),
        threading.Thread(target=lambda: out.append(child.stdout.read()), daemon=True),
    ]
    for thread in threads:
        thread.start()
    until = time.monotonic() + settings.deadline
    try:
        while child.poll() is None:
            if closed(connection):
                raise Gone()
            if time.monotonic() > until:
                raise Failed(504, "too_slow")
            time.sleep(0.2)
    finally:
        if child.poll() is None:
            child.kill()
        child.wait()
        for thread in threads:
            thread.join()
        child.stdout.close()
    try:
        ended = {"error": "failed", "why": f"exit {child.returncode}"}
        answer = json.loads(out[0]) if child.returncode == 0 else ended
    except ValueError:
        answer = {"error": "failed"}
    if "error" in answer:
        raise Failed(STATUS_OF.get(answer["error"], 500), answer["error"], str(answer.get("why", "")))
    return answer


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    settings: Settings
    slot: threading.Lock

    def log_message(self, *_args) -> None:
        pass

    def answer(self, status: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(data)))
        self.send_header("connection", "close")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def refuse(self, status: int, code: str) -> None:
        self.answer(status, {"error": {"message": code, "type": code, "param": None, "code": code}})

    def do_GET(self) -> None:
        if self.path == "/health":
            self.answer(200, {"status": "ok"})
        else:
            self.refuse(404, "not_found")

    def do_POST(self) -> None:
        if self.path != "/v1/audio/transcriptions":
            return self.refuse(404, "not_found")
        try:
            length = int(self.headers.get("content-length", ""))
        except ValueError:
            return self.refuse(411, "length_required")
        if length < 0 or length > MAX_BODY:
            return self.refuse(413, "too_large")
        if not self.slot.acquire(blocking=False):
            try:
                self.read(length, keep=False)  # so the caller can read the answer
            except (Gone, OSError):
                self.close_connection = True
                return None
            return self.refuse(503, "busy")
        started = time.monotonic()
        status, seconds, why = 200, 0.0, ""
        try:
            body = self.read(length, keep=True)
            audio = file_part(body, self.headers.get("content-type", ""))
            if not audio:
                raise Failed(400, "bad_request")
            result = run(self.settings, audio, self.connection)
            seconds = result["duration"]
            self.answer(
                200,
                {
                    "task": "transcribe",
                    "text": " ".join(s["text"] for s in result["segments"]),
                    "language": result["language"],
                    "duration": seconds,
                    "segments": [segment(i, s) for i, s in enumerate(result["segments"])],
                },
            )
        except Failed as failed:
            status, why = failed.status, f" {failed.code} {failed.why}".rstrip()
            self.refuse(status, failed.code)
        except (Gone, OSError):
            status = 499
            self.close_connection = True
        finally:
            self.slot.release()
            took = time.monotonic() - started
            print(f"transcription {status}{why} bytes={length} audio={seconds:.0f}s took={took:.1f}s", flush=True)

    def read(self, length: int, keep: bool) -> bytearray:
        body = bytearray()
        left = length
        while left > 0:
            block = self.rfile.read(min(BLOCK, left))
            if not block:
                raise Gone()
            left -= len(block)
            if keep:
                body += block
        return body


def segment(index: int, line: dict) -> dict:
    """OpenAI's segment shape; the decoder's own numbers do not exist here."""
    return {
        "id": index,
        "seek": 0,
        "start": line["start"],
        "end": line["end"],
        "text": line["text"],
        "tokens": [],
        "temperature": 0,
        "avg_logprob": 0,
        "compression_ratio": 0,
        "no_speech_prob": 0,
    }


def serve(settings: Settings, host: str = "0.0.0.0", port: int = 8000) -> ThreadingHTTPServer:
    # A connection that sends nothing is dropped after a minute.
    handler = type("Bound", (Handler,), {"settings": settings, "slot": threading.Lock(), "timeout": 60})
    server = ThreadingHTTPServer((host, port), handler)
    server.daemon_threads = True
    return server


if __name__ == "__main__":
    serve(Settings()).serve_forever()
