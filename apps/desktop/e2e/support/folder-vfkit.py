"""Serial-only launcher for the disposable macOS arm64 folder test guest.

Copy this file as folder-linux.py beside the run's generated environment and
put the reviewed read-only inputs in the private folder-guest directory there.
Never accepts a guest path, host mount, port, account or command argument.
"""

from pathlib import Path
import os
import pty
import re
import select
import stat
import subprocess
import time
import tty


def require_private(path: Path, directory=False) -> Path:
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (
        not kind(info.st_mode)
        or path.resolve() != path
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
        or (not directory and info.st_nlink != 1)
    ):
        raise RuntimeError("Unsafe Linux fixture input")
    return path


KERNEL_CANDIDATES = (
    Path("/opt/homebrew/share/vfkit/linuxkit-arm64-kernel"),
    Path("/Applications/Docker.app/Contents/Resources/linuxkit/kernel"),
)


def resolve_kernel() -> Path:
    for candidate in KERNEL_CANDIDATES:
        try:
            info = candidate.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and candidate.resolve() == candidate:
            return candidate
    raise RuntimeError("No supported Linux arm64 kernel found for vfkit")


def main() -> bool:
    os.umask(0o077)
    here = require_private(Path(__file__).resolve().parent, directory=True)
    base = require_private(here / "folder-guest", directory=True)
    template, data, modules, ramdisk = (
        require_private(base / name)
        for name in ("base.ext2", "suite.ext2", "dependencies.ext2", "empty.cpio")
    )
    kernel = resolve_kernel()
    # APFS cloning keeps the template pristine across process failures.
    disk = base / (os.urandom(12).hex() + ".root.ext2")
    subprocess.run(["/bin/cp", "-c", template, disk], check=True)
    require_private(disk)
    args = [
        "/opt/homebrew/opt/podman/libexec/podman/vfkit",
        # The recovering daemon and its bounded archive child share this guest.
        "-m", "768", "-c", "1",
        "--device", "virtio-serial,stdio",
        "--device", "virtio-rng",
        "-k", str(kernel),
        "-i", str(ramdisk),
        "-C", "console=hvc0 root=/dev/vda rootfstype=ext2 rw init=/init panic=-1 quiet",
    ]
    for volume in (disk, data, modules):
        args.extend(["--device", "virtio-blk,path=" + str(volume)])
    master, slave = pty.openpty()
    tty.setraw(slave)
    machine = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
    os.close(slave)
    qualified = False
    ready = False
    pending = b""
    deadline = time.monotonic() + 360
    try:
        while time.monotonic() < deadline:
            readable = select.select([master, 0], [], [], 0.5)[0]
            if not readable and machine.poll() is not None:
                break
            if 0 in readable:
                block = os.read(0, 8192)
                if not block:
                    break
                if ready:
                    while block:
                        block = block[os.write(master, block):]
            if master not in readable:
                continue
            try:
                raw = os.read(master, 16384)
            except OSError:
                break
            if not raw:
                break
            pending += raw
            if len(pending) > 262144:
                break
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                line = line.rstrip(b"\r")
                if b"OCW-FIXTURE-END" in line or b"Kernel panic" in line:
                    return False
                if not ready:
                    if re.fullmatch(b'#\\{"bundle":"[a-f0-9]{64}","helper":"[a-f0-9]{64}"\\}', line):
                        qualified = True
                    elif qualified and line.startswith(b'#{"ready":true,'):
                        ready = True
                    else:
                        continue
                if line.startswith(b"#"):
                    os.write(1, line + b"\n")
                if line == b'#{"done":true}':
                    return ready
    finally:
        if machine.poll() is None:
            machine.terminate()
        machine.wait(timeout=15)
        os.close(master)
    return False


if __name__ == "__main__":
    raise SystemExit(0 if main() else 1)
