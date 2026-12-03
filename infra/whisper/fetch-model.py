"""Fetch the self-hosted dictation model once (07.13.1.1.5 D-01, D-08; the `whisper-model` one-shot service).

Reads OCW_WHISPER_MODEL and OCW_WHISPER_MODEL_REVISION, refuses English-only models (the same rule as
`isMultilingualWhisperModel` in @ocw/contracts), then makes sure the files speaches loads are in the shared Hugging Face
cache at that exact commit: from the cache when they are already there (no network), else from Hugging Face.

Review WR-06: the weights are pinned, never the repository's mutable `main`. The default model is pinned to the commit
verified on 2026-12-03 and every file it loads is checked against its sha256 (MANIFEST) before the engine may start.
Another model needs OCW_WHISPER_MODEL_REVISION, a full 40-character commit sha. The cache's `refs/main` is pointed at
that commit, so the offline engine loads exactly it.

Prints one line, never a token. Exit 0 = the model is ready; 2 = refused; 1 = the download or a checksum failed.
`--verify <folder>` checks a folder against the default model's MANIFEST only.
"""

import hashlib
import os
import re
import sys

DEFAULT_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"
DEFAULT_REVISION = "4df90f75321148c3a29a9e2351b7ddf8f5b115a8"
# sha256 of every file the default model loads at DEFAULT_REVISION (model.bin: its LFS oid; the rest hashed from the
# files at that commit, their git blob ids matching the repository tree).
MANIFEST = {
    "README.md": "0b54ba6aa7769ae8d03964d51c3b045d313a92741e248d03c2c258146745249c",
    "config.json": "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e",
    "model.bin": "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da",
    "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
    "tokenizer.json": "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd",
    "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
}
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
COMMIT = re.compile(r"^[0-9a-f]{40}$")


def is_multilingual(model: str) -> bool:
    """`isMultilingualWhisperModel` in @ocw/contracts, rule for rule (both tested on model-language-cases.json)."""
    lowered = model.strip().lower()
    if lowered.endswith((".en", "-en", "_en")):
        return False
    return not any(family in lowered for family in ("distil", "parakeet", "moonshine"))


def sha256_of(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def manifest_problem(folder: str, manifest: dict) -> str | None:
    """The first file that is missing or differs from its sha256, else None."""
    for name, expected in sorted(manifest.items()):
        path = os.path.join(folder, name)
        if not os.path.isfile(path):
            return f"missing {name}"
        if sha256_of(path) != expected:
            return f"checksum mismatch {name}"
    return None


def pin_main(model: str, revision: str) -> None:
    """Points the cache's refs/main at the pinned commit, so the offline engine (which asks for main) loads it."""
    from huggingface_hub import constants
    from huggingface_hub.file_download import repo_folder_name

    refs = os.path.join(constants.HF_HUB_CACHE, repo_folder_name(repo_id=model, repo_type="model"), "refs")
    os.makedirs(refs, exist_ok=True)
    with open(os.path.join(refs, "main"), "w", encoding="ascii") as handle:
        handle.write(revision)


def fetch(model: str, revision: str) -> str:
    """The snapshot folder of `model` at `revision`: from the cache when complete, else downloaded."""
    from huggingface_hub import snapshot_download

    try:
        folder = snapshot_download(model, revision=revision, allow_patterns=ALLOW_PATTERNS, local_files_only=True)
        # An interrupted earlier download leaves the snapshot folder without every file: fetch again then.
        if all(os.path.isfile(os.path.join(folder, name)) for name in REQUIRED_FILES):
            return folder
    except Exception:  # noqa: BLE001 - not cached yet: download below
        pass
    return snapshot_download(model, revision=revision, allow_patterns=ALLOW_PATTERNS)


def main(argv: list) -> int:
    if len(argv) == 2 and argv[0] == "--is-multilingual":
        return 0 if is_multilingual(argv[1]) else 2
    if len(argv) == 2 and argv[0] == "--verify":
        problem = manifest_problem(argv[1], MANIFEST)
        print(f"failed {DEFAULT_MODEL}: {problem}" if problem else f"verified {DEFAULT_MODEL}", file=sys.stderr)
        return 1 if problem else 0

    model = (os.environ.get("OCW_WHISPER_MODEL") or "").strip() or DEFAULT_MODEL
    if not is_multilingual(model):
        print(f"refused {model}: dictation needs a multilingual Whisper model", file=sys.stderr)
        return 2
    revision = (os.environ.get("OCW_WHISPER_MODEL_REVISION") or "").strip().lower()
    if not revision and model == DEFAULT_MODEL:
        revision = DEFAULT_REVISION
    if not COMMIT.match(revision):
        print(f"refused {model}: set OCW_WHISPER_MODEL_REVISION to its full 40-character commit sha", file=sys.stderr)
        return 2
    manifest = MANIFEST if model == DEFAULT_MODEL and revision == DEFAULT_REVISION else None

    try:
        folder = fetch(model, revision)
    except Exception as error:  # noqa: BLE001 - one line, no traceback
        print(f"failed {model}: {type(error).__name__}", file=sys.stderr)
        return 1
    problem = manifest_problem(folder, manifest) if manifest else None
    if problem:
        print(f"failed {model}: {problem}", file=sys.stderr)
        return 1
    pin_main(model, revision)
    checked = "verified" if manifest else "pinned, no checksum list for this model"
    print(f"ready {model}@{revision[:12]} ({checked})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
