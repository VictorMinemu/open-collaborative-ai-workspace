"""Fetch the transcription model once (ADR-0164; the `transcribe-model` one-shot service).

One file at one commit, checked against its sha256 before it gets its final name, so an interrupted or altered
download is never served. A later start finds the checked file and needs no network. Prints one line. Exit 0 = ready,
1 = the download or the checksum failed.
"""

import hashlib
import os
import sys
import urllib.request

REPO = "handy-computer/cohere-transcribe-2.0-nano-gguf"
REVISION = "e964315c3683c5c767418452ccce0819f455ac11"
NAME = "cohere-transcribe-2.0-nano-Q8_0.gguf"
SHA256 = "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89"
BYTES = 527_797_280
URL = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{NAME}"
BLOCK = 4 * 1024 * 1024


def sha256_of(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(BLOCK), b""):
            digest.update(block)
    return digest.hexdigest()


def fetch(folder: str, open_url=urllib.request.urlopen, sha256: str = SHA256, size: int = BYTES) -> str:
    path = os.path.join(folder, NAME)
    if os.path.isfile(path) and sha256_of(path) == sha256:
        return "cached"
    partial = path + ".partial"
    digest = hashlib.sha256()
    total = 0
    try:
        with open_url(URL, timeout=60) as answer, open(partial, "wb") as out:
            for block in iter(lambda: answer.read(BLOCK), b""):
                total += len(block)
                if total > size:
                    raise ValueError("larger than the pinned file")
                digest.update(block)
                out.write(block)
        if digest.hexdigest() != sha256:
            raise ValueError("checksum mismatch")
        os.replace(partial, path)
    finally:
        if os.path.exists(partial):
            os.remove(partial)
    return "downloaded"


def main() -> int:
    try:
        how = fetch(os.environ.get("OCW_TRANSCRIBE_MODELS", "/models"))
    except Exception as error:  # noqa: BLE001 - one line, no traceback
        reason = str(error) if isinstance(error, ValueError) else type(error).__name__
        print(f"failed {NAME}: {reason}", file=sys.stderr)
        return 1
    print(f"ready {NAME}@{REVISION[:12]} ({how}, verified)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
