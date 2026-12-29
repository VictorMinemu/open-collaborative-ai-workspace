"""One recording to text, then exit (ADR-0164). server.py starts one process per request.

The file arrives on stdin and stays in memory; the answer is one JSON object on stdout: `{duration, language,
segments: [{start, end, text}]}` or `{error}` (`too_long`, `unreadable`). A process of its own means a file that crashes
or exhausts FFmpeg or the model ends this process only, and its memory is free again afterwards.

FFmpeg gets one audio stream of a plain container. Playlist formats are off the list and every protocol is refused, so
a file cannot make it open another file or address.
"""

import ctypes
import io
import json
import sys

RATE = 16_000
SAMPLE_BYTES = 4
FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mp3,aac,wav,w64,flac,aiff,caf,amr,asf,avi,mpeg,mpegts,flv,au"
# A line of the transcript: ends with a sentence once it is this long, at a pause, or at the hard limit.
LINE_SECONDS = 12.0
PAUSE_SECONDS = 2.0
LINE_MAX_SECONDS = 40.0


class Refused(Exception):
    pass


def pcm_of(data: bytes, max_seconds: int) -> bytearray:
    """The first audio stream as 16 kHz mono float32; stops as soon as the recording passes the limit."""
    import av

    limit = max_seconds * RATE * SAMPLE_BYTES
    pcm = bytearray()
    try:
        with av.open(
            io.BytesIO(data),
            mode="r",
            container_options={"format_whitelist": FORMATS, "protocol_whitelist": "none"},
        ) as container:
            if not container.streams.audio:
                raise Refused("unreadable")
            if container.duration and container.duration / av.time_base > max_seconds:
                raise Refused("too_long")
            stream = container.streams.audio[0]
            resampler, shape = None, None

            def add(frame) -> None:
                """`None` ends a run of frames. A file joined from several parts can change its format on the way, and
                a resampler takes only one."""
                nonlocal resampler, shape
                now = frame and (frame.format.name, frame.layout.name, frame.sample_rate)
                if resampler and now != shape:
                    keep(resampler.resample(None))
                    resampler = None
                if frame:
                    resampler = resampler or av.AudioResampler(format="flt", layout="mono", rate=RATE)
                    shape = now
                    keep(resampler.resample(frame))

            def keep(frames) -> None:
                for out in frames:
                    pcm.extend(memoryview(out.planes[0])[: out.samples * SAMPLE_BYTES])
                if len(pcm) > limit:
                    raise Refused("too_long")

            for packet in container.demux(stream):
                try:
                    frames = packet.decode()
                except av.error.InvalidDataError:
                    continue  # one damaged packet does not lose the rest
                for frame in frames:
                    frame.pts = None
                    add(frame)
            add(None)
    except av.error.FFmpegError as error:
        if not pcm:
            raise Refused("unreadable") from error
    if not pcm:
        raise Refused("unreadable")
    return pcm


def lines_of(words) -> list:
    """Words `(text, start, end)` in seconds, grouped into readable lines."""
    lines = []
    held = []

    def flush() -> None:
        if held:
            text = " ".join(w[0] for w in held)
            lines.append({"start": round(held[0][1], 2), "end": round(held[-1][2], 2), "text": text})
            held.clear()

    for text, start, end in words:
        text = text.strip()
        if not text:
            continue
        if held and (start - held[-1][2] >= PAUSE_SECONDS or end - held[0][1] > LINE_MAX_SECONDS):
            flush()
        held.append((text, start, end))
        if text[-1] in ".?!…。？！" and end - held[0][1] >= LINE_SECONDS:
            flush()
    flush()
    return lines


def transcribe(pcm: bytearray, model_path: str, threads: int) -> dict:
    import transcribe_cpp as engine

    samples = len(pcm) // SAMPLE_BYTES
    audio = (ctypes.c_float * samples).from_buffer(pcm)
    cpu = next(d for d in engine.backends() if d.device_type == "cpu")
    session = engine.Model(model_path, device=cpu).session(n_threads=threads)
    try:
        result = session.run(audio, timestamps="word")
    except engine.OutputTruncated as error:
        # One passage where the model repeated itself: what it did write is kept.
        result = getattr(error, "partial_result", None)
        if result is None:
            raise
    spans = result.words or result.segments
    return {
        "duration": round(samples / RATE, 2),
        "language": result.language or None,
        "segments": lines_of([(w.text, w.t0_ms / 1000, w.t1_ms / 1000) for w in spans]),
    }


def main(argv: list) -> int:
    model_path, max_seconds, threads = argv[0], int(argv[1]), int(argv[2])
    try:
        # The container's memory limit ends this process first, never the server.
        with open("/proc/self/oom_score_adj", "w", encoding="ascii") as handle:
            handle.write("1000")
    except OSError:
        pass
    try:
        pcm = pcm_of(sys.stdin.buffer.read(), max_seconds)
        answer = transcribe(pcm, model_path, threads)
    except Refused as refused:
        answer = {"error": str(refused)}
    except Exception as error:  # noqa: BLE001 - the kind of failure only: a message can quote the file
        answer = {"error": "failed", "why": type(error).__name__}
    json.dump(answer, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
