"""07.30. Convert stdin once, in a private tmpfs with the image's macro and link lockdown."""
import os
import subprocess
import sys

from . import runner
from .office import soffice_argv

SOURCES = {"pdf": {"doc", "docx", "odt", "rtf"}, "xlsx": {"xls", "ods"}}
MAX_INPUT = 20 * 1024 * 1024
MAX_OUTPUT = 50 * 1024 * 1024


def run(args, work, source, destination):
    if len(args) != 2 or args[1] not in SOURCES.get(args[0], ()):
        return 64
    target, ext = args
    try:
        data = source.read(MAX_INPUT + 1)
        if len(data) > MAX_INPUT:
            return 65
        path = os.path.join(work, "in." + ext)
        with open(path, "xb") as out:
            out.write(data)
        with runner.lo_profile() as profile:
            result = subprocess.run(
                soffice_argv(profile, target, work, path),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                cwd=work, env=runner.child_env(work), timeout=56, check=False,
            )
        if result.returncode:
            return 70
        with open(os.path.join(work, "in." + target), "rb") as out:
            if os.fstat(out.fileno()).st_size > MAX_OUTPUT:
                return 65
            rendered = out.read(MAX_OUTPUT + 1)
        if len(rendered) > MAX_OUTPUT:
            return 65
        if not rendered.startswith(b"%PDF-" if target == "pdf" else b"PK"):
            return 70
        destination.write(rendered)
        return 0
    except subprocess.TimeoutExpired:
        return 124
    except OSError:
        return 70


def main():
    return run(sys.argv[1:], "/work", sys.stdin.buffer, sys.stdout.buffer)
