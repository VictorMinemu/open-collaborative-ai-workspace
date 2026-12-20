"""07.30. Capture a turn's pre-images from a read-only workspace into its private volume.

Only UUIDs and digests name things in the store. Even a workspace being changed by a running shell cannot redirect a
read: open every path component relative to a directory descriptor with O_NOFOLLOW and read regular files only.
"""
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import shutil
import stat
import sys
import tarfile
import time
import uuid

SKIP = {".git", "node_modules", ".venv", "__pycache__", "dist", "build", ".cache"}
LIMIT = 20_000
COPY_BYTES = 1024 * 1024
TURN_BYTES = 25 * COPY_BYTES
VOLUME_BYTES = 200 * COPY_BYTES
DIR = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class InvalidPath(Exception):
    pass


class Directory(InvalidPath):
    pass


class NoCopy(Exception):
    pass


class Expired(Exception):
    pass


def check(path):
    if (not path or len(path) > 1024 or "\\" in path or "\0" in path or
            any(part in ("", ".", "..") for part in path.split("/"))):
        raise InvalidPath
    try:
        if len(path.encode("utf-16-le")) > 2048:
            raise InvalidPath
    except UnicodeError as err:
        raise InvalidPath from err
    return path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular_entry(size, mtime, contents):
    row = {"size": size, "mtime": mtime}
    if contents is not None:
        row["sha"] = digest(contents)
    return row, contents


def changed(old, new):
    if old is None or new is None:
        return old != new
    if old.get("sha") and new.get("sha"):
        return old["sha"] != new["sha"]
    return old["mtime"] != new["mtime"] or old["size"] != new["size"]


class Store:
    def __init__(self, workspace, store):
        self.workspace = pathlib.Path(workspace)
        self.root = pathlib.Path(store)
        self.root.mkdir(exist_ok=True)

    def _dir(self, turn):
        if str(uuid.UUID(turn)) != turn:
            raise InvalidPath
        return self.root / turn

    def _load(self, turn, create=False):
        folder = self._dir(turn)
        try:
            return json.loads((folder / "index").read_bytes())
        except FileNotFoundError as err:
            if not create:
                raise Expired from err
            folder.mkdir(exist_ok=True)
            return {"created": time.time(), "before": {}, "bytes": 0, "moves": {}, "manifest": False}

    def _save(self, turn, data):
        folder = self._dir(turn)
        pending = folder / "next"
        pending.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        pending.replace(folder / "index")

    def _current(self, path, want=True):
        parts = check(path).split("/")
        parent = os.open(self.workspace, DIR)
        try:
            for part in parts[:-1]:
                child = os.open(part, DIR, dir_fd=parent)
                os.close(parent)
                parent = child
            fd = os.open(parts[-1], READ, dir_fd=parent)
            try:
                info = os.fstat(fd)
                if stat.S_ISDIR(info.st_mode):
                    raise Directory
                if not stat.S_ISREG(info.st_mode):
                    raise InvalidPath
                contents = None
                if want and info.st_size <= COPY_BYTES:
                    with os.fdopen(fd, "rb", closefd=False) as source:
                        contents = source.read(COPY_BYTES + 1)
                    if len(contents) != info.st_size:
                        contents = None
                return regular_entry(info.st_size, info.st_mtime_ns, contents)
            finally:
                os.close(fd)
        except FileNotFoundError:
            return None, None
        except OSError as err:
            raise InvalidPath from err
        finally:
            os.close(parent)

    def _walk(self):
        # Bound directories too. A tree with millions of empty folders cannot grow the traversal unboundedly.
        count = 0
        for base, dirs, files, _fd in os.fwalk(self.workspace, follow_symlinks=False):
            dirs[:] = [name for name in dirs if name not in SKIP][:LIMIT - count]
            count += len(dirs)
            for name in files:
                if count >= LIMIT:
                    return
                count += 1
                path = (pathlib.Path(base) / name).relative_to(self.workspace).as_posix()
                try:
                    check(path)
                except InvalidPath:
                    continue
                yield path

    def _remember(self, data, turn, path, entry, content, direct=False):
        if path in data["before"] or len(data["before"]) >= LIMIT:
            return
        data["before"][path] = entry
        if entry is None or content is None or data["bytes"] + len(content) > TURN_BYTES:
            return
        if not direct:
            try:
                content.decode("utf-8")
            except UnicodeError:
                return
            if b"\0" in content:
                return
        entry["copy"] = digest(path.encode("utf-8"))
        (self._dir(turn) / entry["copy"]).write_bytes(content)
        data["bytes"] += len(content)

    def keep(self, turn, paths, moved=False):
        data = self._load(turn, True)
        if moved:
            if len(paths) != 2:
                raise InvalidPath
            data["moves"][check(paths[0])] = check(paths[1])
        def remember(path):
            check(path)
            if path in data["before"]:
                return
            # A new file after a command manifest was absent at the start. Skipped directories were never scanned.
            missing = data["manifest"] and not SKIP.intersection(path.split("/")[:-1])
            entry, contents = self._current(path, want=not missing)
            self._remember(data, turn, path, None if missing else entry, contents, direct=True)

        for path in paths:
            try:
                remember(path)
            except Directory:
                # Recursive deletes and folder moves keep only regular descendants. Never walk a caller-selected
                # absolute root. _walk starts at the workspace and each subsequent read reopens parents no-follow.
                for child in self._walk():
                    if not child.startswith(path + "/"):
                        continue
                    try:
                        remember(child)
                    except InvalidPath:
                        continue
                    if moved and path == paths[0]:
                        target = check(paths[1] + child[len(path):])
                        data["moves"][child] = target
                        remember(target)
        data.pop("changes", None)
        self._save(turn, data)
        self.trim()

    def manifest(self, turn, archive=None):
        data = self._load(turn, True)
        if data["manifest"]:
            return
        if archive is None:
            for path in self._walk():
                if path in data["before"]:
                    continue
                try:
                    entry, contents = self._current(path, data["bytes"] < TURN_BYTES)
                except InvalidPath:
                    continue
                if entry is not None:
                    self._remember(data, turn, path, entry, contents)
        else:
            # On runtimes with non-coherent mounts the broker supplies a plain tar stream. Never extract it.
            with tarfile.open(mode="r|", fileobj=archive) as tar:
                for index, member in enumerate(tar):
                    if index >= LIMIT:
                        break
                    if not member.isfile() or member.size < 0 or member.size > VOLUME_BYTES:
                        continue
                    path = check(member.name.removeprefix("./"))
                    if SKIP.intersection(path.split("/")[:-1]):
                        continue
                    contents = None
                    if member.size <= COPY_BYTES and data["bytes"] < TURN_BYTES:
                        source = tar.extractfile(member)
                        if source is not None:
                            contents = source.read(COPY_BYTES + 1)
                    entry, contents = regular_entry(member.size, int(member.mtime * 1e9), contents)
                    self._remember(data, turn, path, entry, contents)
        data["manifest"] = True
        data.pop("changes", None)
        self._save(turn, data)
        self.trim()

    def diff(self, turn):
        data = self._load(turn)
        if "changes" in data:
            return data["changes"]
        before = data["before"]
        paths = dict.fromkeys(before)
        if data["manifest"]:
            for path in self._walk():
                if len(paths) >= LIMIT:
                    break
                paths[path] = None
        changes = {}
        hashed = 0
        for path in paths:
            old = before.get(path)
            try:
                new, content = self._current(path, bool(old and old.get("copy")) or hashed < TURN_BYTES)
            except InvalidPath:
                continue
            if content:
                hashed += len(content)
            if not changed(old, new):
                continue
            kind = "added" if not old else "deleted" if not new else "modified"
            row = {"kind": kind, "path": path, "hasCopy": bool(old and old.get("copy")),
                   "sha256": new.get("sha") if new else None}
            if old:
                row["before"] = old["size"]
            if new:
                row["after"] = new["size"]
            changes[path] = row
        for old, new in data["moves"].items():
            if changes.get(old, {}).get("kind") == "deleted" and changes.get(new, {}).get("kind") == "added":
                previous = changes.pop(old)
                changes[new].update(kind="renamed", oldPath=old, before=previous["before"],
                                    hasCopy=previous["hasCopy"])
        data["changes"] = list(changes.values())
        self._save(turn, data)
        return data["changes"]

    def read(self, turn, path):
        data = self._load(turn)
        check(path)
        source = next((row.get("oldPath", path) for row in self.diff(turn) if row["path"] == path), None)
        entry = data["before"].get(source)
        if not entry or "copy" not in entry:
            raise NoCopy
        content = (self._dir(turn) / entry["copy"]).read_bytes()
        if len(content) > COPY_BYTES or digest(content) != entry["sha"]:
            raise NoCopy
        return content

    def _all(self):
        turns = []
        for item in self.root.iterdir():
            if item.is_dir():
                try:
                    meta = self._load(item.name)
                    turns.append((meta["created"], item.name, meta["bytes"] + (item / "index").stat().st_size))
                except (Expired, ValueError, InvalidPath):
                    continue
        return sorted(turns, reverse=True)

    def trim(self, turns=30, days=7, size=VOLUME_BYTES):
        total = 0
        cutoff = time.time() - days * 86400
        for index, (created, turn, used) in enumerate(self._all()):
            total += used
            if index >= turns or created < cutoff or total > size:
                shutil.rmtree(self._dir(turn))

    def turns(self, path=None):
        if path is not None:
            check(path)
        self.trim()
        result = []
        for created, turn, _ in self._all():
            rows = self.diff(turn)
            if not rows or (path and not any(path in [row["path"], row.get("oldPath")] for row in rows)):
                continue
            when = datetime.datetime.fromtimestamp(created, datetime.timezone.utc).isoformat()
            item = {"eventId": turn, "createdAt": when.replace("+00:00", "Z"), "count": len(rows)}
            if path:
                item["change"] = next(r for r in rows if path in (r["path"], r.get("oldPath")))
            result.append(item)
        return result


def main():
    args = sys.argv[1:]
    try:
        store = Store("/workspace", "/snap")
        with open(store.root / "lock", "a", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            command, *params = args
            if command in ("keep", "move"):
                store.keep(params[0], params[1:], moved=command == "move")
            elif command in ("manifest", "tar-pipe"):
                store.manifest(params[0], sys.stdin.buffer if command == "tar-pipe" else None)
            elif command == "diff":
                print(json.dumps({"changes": store.diff(params[0]), "expired": False}, ensure_ascii=False))
            elif command == "read":
                body = store.read(*params[:2])
                offset, count = (int(x) for x in params[2:]) if len(params) > 2 else (0, COPY_BYTES)
                sys.stdout.buffer.write(body[offset:offset + count])
            elif command == "turns":
                print(json.dumps({"turns": store.turns(*params)}))
            elif command == "trim":
                store.trim(*map(int, params))
            else:
                return 2
        return 0
    except InvalidPath:
        return 3
    except Expired:
        return 4
    except NoCopy:
        return 5
    except (OSError, ValueError, IndexError, tarfile.TarError):
        return 70
