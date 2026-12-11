#!/bin/sh
# Image unit tests of the bot sandbox `sbx` (phase 07.17.1.1.1, D-05, D-07; ADR-0043). Streams
# infra/sandbox/sbx/tools/tests into a container hardened exactly like a bot's shell (apps/sandboxd/src/spec.ts
# shellSpec: uid 10001, read-only root, cap-drop ALL, no-new-privileges, init, 256 pids, 1 GiB, 1 CPU, noexec /tmp) with
# no network at all, and runs them there with the stdlib `unittest`. A second, root, read-only, network-less throwaway
# run measures the root filesystem (10001 cannot read every directory); over the budget fails.
#
# Usage (repo root):  sh infra/sandbox/test/run-sbx-image-tests.sh <image>
#   e.g. sh infra/sandbox/test/run-sbx-image-tests.sh ocw-sandbox-sbx:ci
#
# POSIX sh on purpose: the Woodpecker `docker:29.8.2-cli` step has no bash. Needs only docker, tar and sh. The tests are
# streamed with tar (no bind mount: a dind daemon cannot see the step's workspace). It never builds, removes or retags
# the image it is given; every container it starts is `--rm`.
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: sh infra/sandbox/test/run-sbx-image-tests.sh <image>" >&2
  exit 2
fi
IMAGE=$1
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TOOLS="$ROOT/infra/sandbox/sbx/tools"
ROOTFS_MAX_MIB=1300
LABEL=ocw.test=sbx-image-tests

if [ ! -d "$TOOLS/tests" ]; then
  echo "FAIL: $TOOLS/tests not found" >&2
  exit 1
fi
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "FAIL: image $IMAGE not found (build it first)" >&2
  exit 1
fi

# The interpreter: the toolkit venv's once the image has it (07.17.1.1.1-03), else the system Python. -I either way:
# neither PYTHONPATH nor the working directory reaches the tests.
if docker run --rm --label "$LABEL" --network none "$IMAGE" test -x /opt/ocw-tools/venv/bin/python3; then
  PY=/opt/ocw-tools/venv/bin/python3
else
  PY=/usr/bin/python3
fi
echo "image tests: $IMAGE with $PY"

STATUS=0
# macOS bsdtar would add AppleDouble files and extended-attribute headers (COPYFILE_DISABLE, --no-xattrs); GNU and
# BusyBox tar (CI) need neither, and BusyBox has no --no-xattrs.
TAR_OPTS=
case "$(tar --version 2>/dev/null || true)" in
  bsdtar*) TAR_OPTS=--no-xattrs ;;
esac
# shellcheck disable=SC2086 # TAR_OPTS is empty or one word
if COPYFILE_DISABLE=1 tar $TAR_OPTS -C "$TOOLS" -cf - tests | docker run -i --rm --label "$LABEL" \
  --user 10001:10001 --read-only --cap-drop ALL --security-opt no-new-privileges:true --init \
  --pids-limit 256 --memory 1g --memory-swap 1g --cpus 1 --network none \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m \
  --tmpfs /workspace:rw,nosuid,nodev,size=512m,uid=10001,gid=10001 \
  "$IMAGE" sh -c 'mkdir -p /tmp/t && tar -x -C /tmp/t && exec "$0" -I -m unittest discover -s /tmp/t/tests -t /tmp/t/tests -v' "$PY"; then
  :
else
  STATUS=$?
  echo "FAIL: image unit tests exited $STATUS" >&2
fi

# The `ocw-files` helper (07.25-04, D-09, D-27, D-38): `sha`, the conditional `write … overwrite-if <sha>` and the
# no-clobber `mv`, run as 10001 against the tmpfs /workspace in a container hardened like the run above. Each case
# prints `ok <name>` or `FAIL <name>`; the script exits non-zero on any FAIL or when no case ran.
FILES_TESTS=$(
  cat <<'EOF'
set -u
cd /workspace || exit 1
F=/usr/local/bin/ocw-files
OKS=0
FAILS=0
ok() { echo "ok $1"; OKS=$((OKS + 1)); }
bad() { echo "FAIL $1"; FAILS=$((FAILS + 1)); }
check() { n="$1"; shift; if "$@"; then ok "$n"; else bad "$n"; fi; }
# rc <argv…>: the exit code of a helper call with no stdin and no output.
rc() { "$@" </dev/null >/dev/null 2>&1; echo "$?"; }
fresh() { find /workspace -mindepth 1 -delete; }
hex() { sha256sum | cut -c1-64; }
nowrite() { [ -z "$(find /workspace -name '.ocw-write-*' -print -quit)" ]; }

t_sha() {
  fresh; printf 'hello' >a.txt
  want=$(printf 'hello' | hex); got=$($F sha a.txt) || return 1
  [ "$got" = "$want" ] && [ "${#got}" -eq 64 ]
}
check "sha prints the sha256 of the bytes" t_sha
t_sha_kinds() { fresh; mkdir d; [ "$(rc $F sha d)" = 6 ] && [ "$(rc $F sha nope)" = 4 ] && [ "$(rc $F sha)" = 2 ]; }
check "sha of a folder exits 6, of a missing name 4" t_sha_kinds

t_if_fresh() {
  fresh; printf 'old' >a.txt; s=$(hex <a.txt)
  out=$(printf 'new!' | $F write a.txt overwrite-if "$s") || return 1
  [ "$out" = 4 ] && [ "$(cat a.txt)" = 'new!' ] && nowrite
}
check "overwrite-if with the current sha replaces the file and prints the size" t_if_fresh
t_if_stale() {
  fresh; printf 'old' >a.txt; stale=$(printf 'other' | hex)
  printf 'new' | $F write a.txt overwrite-if "$stale" >/dev/null 2>&1
  code=$?
  [ "$code" = 9 ] && [ "$(cat a.txt)" = old ] && nowrite
}
check "overwrite-if with a stale sha exits 9 and leaves the file" t_if_stale
t_if_missing() { fresh; s=$(printf 'x' | hex); [ "$(rc $F write nope.txt overwrite-if "$s")" = 4 ] && [ ! -e nope.txt ] && nowrite; }
check "overwrite-if on a missing file exits 4" t_if_missing
t_if_kind() { fresh; mkdir d; s=$(printf 'x' | hex); [ "$(rc $F write d overwrite-if "$s")" = 6 ] && [ -d d ]; }
check "overwrite-if on a folder exits 6" t_if_kind
t_if_malformed() {
  fresh; printf 'old' >a.txt; s=$(hex <a.txt)
  up=$(printf '%s' "$s" | tr 'a-f' 'A-F'); short=$(printf '%s' "$s" | cut -c1-63)
  [ "$(rc $F write a.txt overwrite-if "$up")" = 2 ] && [ "$(rc $F write a.txt overwrite-if "$short")" = 2 ] &&
    [ "$(rc $F write a.txt overwrite-if "${s}0")" = 2 ] && [ "$(rc $F write a.txt overwrite-if '')" = 2 ] &&
    [ "$(rc $F write a.txt overwrite "$s")" = 2 ] && [ "$(cat a.txt)" = old ]
}
check "overwrite-if with a malformed sha (not 64 lowercase hex) exits 2" t_if_malformed

t_mv_rename() {
  fresh; printf 'a' >a.txt; mkdir -p d/sub; printf 'b' >d/sub/b.txt
  out=$($F mv a.txt b.txt) || return 1
  [ "$out" = b.txt ] && [ ! -e a.txt ] && [ "$(cat b.txt)" = a ] || return 1
  out=$($F mv d e) || return 1
  [ "$out" = e ] && [ ! -e d ] && [ "$(cat e/sub/b.txt)" = b ]
}
check "mv renames a file and a folder (with its content)" t_mv_rename
t_mv_into() {
  fresh; printf 'a' >a.txt; mkdir f
  out=$($F mv a.txt f/a.txt) || return 1
  [ "$out" = f/a.txt ] && [ ! -e a.txt ] && [ "$(cat f/a.txt)" = a ]
}
check "mv into an existing folder path moves the file there" t_mv_into
t_mv_exists() {
  fresh; printf 's' >s.txt; printf 't' >t.txt; mkdir empty; ln -s t.txt link; ln -s nowhere dangling
  [ "$(rc $F mv s.txt t.txt)" = 5 ] && [ "$(cat t.txt)" = t ] &&
    [ "$(rc $F mv s.txt empty)" = 5 ] && [ -d empty ] && [ -z "$(find empty -mindepth 1 -print -quit)" ] &&
    [ "$(rc $F mv s.txt link)" = 5 ] && [ -L link ] && [ "$(readlink link)" = t.txt ] &&
    [ "$(rc $F mv s.txt dangling)" = 5 ] && [ -L dangling ] && [ "$(readlink dangling)" = nowhere ] &&
    [ "$(cat s.txt)" = s ]
}
check "mv onto an existing name exits 5" t_mv_exists
t_mv_outside() {
  fresh; printf 'a' >a.txt; ln -s /tmp link
  [ "$(rc $F mv a.txt ../x)" = 3 ] && [ "$(rc $F mv a.txt link/x)" = 3 ] &&
    [ "$(rc $F mv ../etc/passwd x)" = 3 ] && [ "$(rc $F mv .. x)" = 3 ] &&
    [ "$(cat a.txt)" = a ] && [ ! -e /tmp/x ] && [ ! -e /x ] && [ ! -e x ]
}
check "mv out of the workspace refused" t_mv_outside
t_mv_absolute() { fresh; printf 'a' >a.txt; [ "$(rc $F mv a.txt /tmp/x)" = 4 ] && [ ! -e /tmp/x ] && [ "$(cat a.txt)" = a ]; }
check "mv with an absolute-looking name stays in the workspace" t_mv_absolute
t_mv_root() { fresh; [ "$(rc $F mv . x)" = 6 ] && [ "$(rc $F mv '' x)" = 6 ] && [ ! -e x ]; }
check "mv refuses the workspace root as the source" t_mv_root
t_mv_subtree() {
  fresh; mkdir -p d/sub; ln -s d back
  [ "$(rc $F mv d d/x)" = 3 ] && [ "$(rc $F mv d d/sub/x)" = 3 ] && [ "$(rc $F mv d back/x)" = 3 ] &&
    [ -d d/sub ] && [ ! -e d/x ]
}
check "mv a folder into its own subtree exits 3" t_mv_subtree
t_mv_link() {
  fresh; printf 't' >t.txt; ln -s t.txt l; ln -s /etc/passwd ext
  out=$($F mv l m) || return 1
  [ "$out" = m ] && [ -L m ] && [ "$(readlink m)" = t.txt ] && [ ! -e l ] && [ ! -L l ] && [ "$(cat t.txt)" = t ] || return 1
  out=$($F mv ext ext2) || return 1
  [ "$out" = ext2 ] && [ -L ext2 ] && [ "$(readlink ext2)" = /etc/passwd ]
}
check "mv moves a symlink itself, never its target" t_mv_link
t_usage() { [ "$(rc $F frobnicate)" = 2 ] && [ "$(rc $F mv a.txt)" = 2 ] && [ "$(rc $F mv a b c)" = 2 ]; }
check "an unknown command still exits 2" t_usage

echo "ocw-files: $OKS ok, $FAILS failed"
[ "$FAILS" -eq 0 ] && [ "$OKS" -gt 0 ]
EOF
)
if printf '%s\n' "$FILES_TESTS" | docker run -i --rm --label "$LABEL" \
  --user 10001:10001 --read-only --cap-drop ALL --security-opt no-new-privileges:true --init \
  --pids-limit 256 --memory 1g --memory-swap 1g --cpus 1 --network none \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m \
  --tmpfs /workspace:rw,nosuid,nodev,size=512m,uid=10001,gid=10001 \
  "$IMAGE" sh -s; then
  :
else
  STATUS=$?
  echo "FAIL: ocw-files tests exited $STATUS" >&2
fi

# The size gate (PD-16): `du -sxm /` as root on a read-only root and no network; the compressed size is not gated.
ROOTFS=$(docker run --rm --label "$LABEL" --user 0:0 --read-only --network none "$IMAGE" du -sxm / | cut -f1)
echo "rootfs ${ROOTFS} MiB (budget ${ROOTFS_MAX_MIB})"
case "$ROOTFS" in
  '' | *[!0-9]*)
    echo "FAIL: could not measure the root filesystem" >&2
    STATUS=1
    ;;
  *)
    if [ "$ROOTFS" -gt "$ROOTFS_MAX_MIB" ]; then
      echo "FAIL: rootfs ${ROOTFS} MiB is over ${ROOTFS_MAX_MIB} MiB" >&2
      STATUS=1
    fi
    ;;
esac

if [ "$STATUS" -ne 0 ]; then
  echo "image tests: FAILED" >&2
  exit "$STATUS"
fi
echo "image tests: all passed"
