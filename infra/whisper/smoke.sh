#!/usr/bin/env bash
# Live smoke of the optional `whisper` profile (07.13.1.1.5 D-01, D-08). Opt-in, never run by `pnpm verify`:
#   bash infra/whisper/smoke.sh
# Starts infra/whisper/compose.yaml under its own project ocw-whisper-smoke-<pid> with the real hardening: the one-shot
# `whisper-model` downloads the model (about 1.6 GB, once per run: the project's volume is removed at the end), then
# `whisper` must become healthy offline. Through the engine's own Python (the image has no curl): a generated
# one-second 16 kHz tone is transcribed in Spanish as verbose_json (HTTP 200 and a numeric duration), the root
# filesystem must be read-only and Hugging Face unreachable (no egress). Prints the image size, the model cache size,
# the timings and the memory for docs/INSTALL.md; never a transcript. On exit it removes its own project and volume.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="ocw-whisper-smoke-$$"
ENV_FILE="$(mktemp -t ocw-whisper-smoke.XXXXXX)"
MODEL="${OCW_WHISPER_MODEL:-deepdml/faster-whisper-large-v3-turbo-ct2}"
printf 'COMPOSE_PROFILES=whisper\nOCW_WHISPER_MODEL=%s\nOCW_WHISPER_MODEL_REVISION=%s\n' "$MODEL" "${OCW_WHISPER_MODEL_REVISION:-}" >"$ENV_FILE"

compose() {
  docker compose -p "$PROJECT" --project-directory "$HERE" --env-file "$ENV_FILE" -f "$HERE/compose.yaml" "$@"
}

# shellcheck disable=SC2329 # invoked by the trap below
cleanup() {
  local rc=$?
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$ENV_FILE"
  exit "$rc"
}
trap cleanup EXIT INT TERM

now() { node -e 'console.log(Date.now())'; }
engine() { compose exec -T whisper python -c "$1"; }

image=$(compose config --images | head -n 1)
docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
size=$(docker image inspect -f '{{.Size}}' "$image")
echo "smoke: image $image ($((size / 1024 / 1024)) MiB)"

echo "smoke: starting project $PROJECT (model $MODEL)"
started=$(now)
compose up -d --wait --wait-timeout 1800 whisper >/dev/null
ready=$(now)
echo "smoke: model fetched and engine healthy in $(((ready - started) / 1000)) s"
echo "smoke: fetch said: $(compose logs --no-log-prefix whisper-model | tail -n 1)"

cid=$(compose ps -q whisper)
echo "smoke: read-only root: $(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$cid"), cap_drop: $(docker inspect -f '{{.HostConfig.CapDrop}}' "$cid"), ports: $(docker port "$cid" | wc -l | tr -d ' ')"
if docker exec "$cid" sh -c 'touch /home/ubuntu/speaches/ocw-smoke-write' 2>/dev/null; then
  echo "smoke: FAIL the root filesystem is writable" >&2
  exit 1
fi
if engine "import urllib.request; urllib.request.urlopen('https://huggingface.co', timeout=5)" 2>/dev/null; then
  echo "smoke: FAIL the engine has egress" >&2
  exit 1
fi
echo "smoke: no write to the root filesystem, no egress"
echo "smoke: model cache $(docker exec "$cid" du -sh /home/ubuntu/.cache/huggingface | cut -f1)"
echo "smoke: idle memory $(docker stats --no-stream --format '{{.MemUsage}}' "$cid")"

# One second of a 440 Hz tone at 16 kHz, posted as multipart; prints status, duration and the text's length only.
TRANSCRIBE=$(
  cat <<PY
import io, json, math, struct, uuid, wave, urllib.request
buf = io.BytesIO()
w = wave.open(buf, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
w.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 16000))) for i in range(16000)))
w.close()
b = uuid.uuid4().hex
parts = [
    f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    for k, v in [("model", "$MODEL"), ("language", "es"), ("temperature", "0"), ("response_format", "verbose_json")]
]
parts.append(
    f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="tone.wav"\r\nContent-Type: audio/wav\r\n\r\n'.encode()
    + buf.getvalue() + f"\r\n--{b}--\r\n".encode()
)
req = urllib.request.Request(
    "http://127.0.0.1:8000/v1/audio/transcriptions",
    data=b"".join(parts),
    headers={"Content-Type": f"multipart/form-data; boundary={b}"},
)
res = urllib.request.urlopen(req, timeout=300)
body = json.loads(res.read())
assert isinstance(body.get("duration"), (int, float)), "no numeric duration"
print(f"status={res.status} duration={body['duration']} text_chars={len(body.get('text', ''))}")
PY
)

t0=$(now)
first=$(engine "$TRANSCRIBE")
t1=$(now)
echo "smoke: first transcription (loads the model) $first in $((t1 - t0)) ms"
second=$(engine "$TRANSCRIBE")
t2=$(now)
echo "smoke: warm transcription $second in $((t2 - t1)) ms"
echo "smoke: memory after transcribing $(docker stats --no-stream --format '{{.MemUsage}}' "$cid")"

case "$first$second" in
  *status=200*status=200*) echo "smoke: OK" ;;
  *) echo "smoke: FAIL transcription did not answer 200" >&2; exit 1 ;;
esac
