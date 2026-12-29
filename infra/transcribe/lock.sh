#!/bin/sh
# Regenerates requirements.lock (ADR-0164): sha256 hashes of every wheel of each pinned version, wheels only, resolved
# in the engine's own base image. Run by a person from the repository root, never by CI:
#   sh infra/transcribe/lock.sh
# Then review licenses.json against the versions and run `pnpm guard --only licenses`. No locked package is installed.
set -eu
DIR="infra/transcribe"
BASE="$(sed -n 's/^FROM \(python:[^ ]*\).*/\1/p' "$DIR/Dockerfile" | head -n 1)"
[ -n "$BASE" ] || { echo "run from the repository root" >&2; exit 2; }
exec docker run --rm -e HOST="$(id -u):$(id -g)" -v "$PWD/$DIR:/work" -w /work "$BASE" sh -c '
  set -eu
  export PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore
  pip install -q pip-tools==7.6.2
  pip-compile -q --generate-hashes --allow-unsafe --strip-extras --no-emit-index-url \
    --pip-args "--only-binary :all:" --output-file requirements.lock requirements.in
  chown "$HOST" requirements.lock'
