"""Fetch the self-hosted dictation model once (07.13.1.1.5 D-01, D-08; the `whisper-model` one-shot service).

Reads OCW_WHISPER_MODEL, refuses English-only models (an id ending in `.en`, or naming distil or Parakeet: the same
rule as `isMultilingualWhisperModel` in @ocw/contracts), then makes sure the files speaches loads are in the shared
Hugging Face cache: from the cache when they are already there (no network), else from Hugging Face. Prints one line,
never a token. Exit 0 = the model is ready; 2 = refused; 1 = the download failed.
"""

import os
import sys

DEFAULT_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"
# The files faster-whisper loads, plus the model card speaches reads to list a cached model.
ALLOW_PATTERNS = [
    "config.json",
    "preprocessor_config.json",
    "model.bin",
    "tokenizer.json",
    "vocabulary.*",
    "README.md",
]
REQUIRED_FILES = ["config.json", "preprocessor_config.json", "model.bin", "tokenizer.json", "README.md"]


def is_multilingual(model: str) -> bool:
    lowered = model.lower()
    return not (lowered.endswith(".en") or "distil" in lowered or "parakeet" in lowered)


def main() -> int:
    model = (os.environ.get("OCW_WHISPER_MODEL") or "").strip() or DEFAULT_MODEL
    if not is_multilingual(model):
        print(f"refused {model}: dictation needs a multilingual Whisper model", file=sys.stderr)
        return 2

    # Imported only after the check: the refusal works without the image's Python packages.
    from huggingface_hub import snapshot_download

    try:
        folder = snapshot_download(model, allow_patterns=ALLOW_PATTERNS, local_files_only=True)
        # An interrupted earlier download leaves the snapshot folder without every file: fetch again then.
        if all(os.path.isfile(os.path.join(folder, name)) for name in REQUIRED_FILES):
            print(f"cached {model}")
            return 0
    except Exception:  # noqa: BLE001 - not cached yet: download below
        pass
    try:
        snapshot_download(model, allow_patterns=ALLOW_PATTERNS)
    except Exception as error:  # noqa: BLE001 - one line, no traceback
        print(f"failed {model}: {type(error).__name__}", file=sys.stderr)
        return 1
    print(f"downloaded {model}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
