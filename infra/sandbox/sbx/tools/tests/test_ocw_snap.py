"""A second container's read-only workspace and private copy store, including the tar-pipe fallback."""
import io
import os
import pathlib
import sys
import tarfile
import tempfile
import unittest
import uuid

sys.path.insert(0, "/opt/ocw-tools/lib")
from ocw_extract.snap import Store, InvalidPath, NoCopy, Expired


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        root = pathlib.Path(fixture.name)
        self.workspace = root / "workspace"
        self.workspace.mkdir()
        self.store = Store(self.workspace, root / "snap")
        self.turn = str(uuid.uuid4())

    def test_keep_once_read_and_seal(self):
        path = self.workspace / "r.md"
        path.write_text("first")
        self.store.keep(self.turn, ["r.md", "new.md"])
        path.write_text("second")
        self.store.keep(self.turn, ["r.md"])
        path.write_text("third")
        (self.workspace / "new.md").write_text("new")
        changes = self.store.diff(self.turn)
        self.assertEqual({c["path"]: c["kind"] for c in changes}, {"r.md": "modified", "new.md": "added"})
        self.assertEqual(self.store.read(self.turn, "r.md"), b"first")
        self.assertTrue(next(c for c in changes if c["path"] == "r.md")["hasCopy"])
        path.write_text("another turn")
        self.assertEqual(changes, self.store.diff(self.turn))
        self.assertEqual(self.store.turns("r.md")[0]["count"], 2)
        self.assertEqual(self.store.turns("r.md")[0]["change"]["path"], "r.md")
        self.assertNotIn("change", self.store.turns()[0])
        self.assertFalse(self.store.turns("unrelated"))

    def test_manifest_bounds_and_symlinks(self):
        root = self.workspace
        (root / "bin").write_bytes(b"\xff\x00")
        (root / "huge.txt").write_bytes(b"x" * (1024 * 1024 + 1))
        (root / ".git").mkdir()
        (root / ".git/config").write_text("skipped")
        (root / "link").symlink_to("/etc")
        for path in ["../secret", "/etc/passwd", "link/passwd", "path/../../file", "x\\bad", "link"]:
            with self.assertRaises(InvalidPath):
                self.store.keep(self.turn, [path])
        self.store.manifest(self.turn)
        (root / "bin").write_text("changed")
        (root / "huge.txt").unlink()
        (root / ".git/config").write_text("new")
        self.store.manifest(self.turn)
        changes = self.store.diff(self.turn)
        self.assertEqual(len(changes), 2)
        self.assertFalse(any(c["hasCopy"] for c in changes))
        with self.assertRaises(NoCopy):
            self.store.read(self.turn, "bin")

    def test_direct_folder_move_and_recursive_delete_mirror_only_regular_files(self):
        (self.workspace / "docs").mkdir()
        (self.workspace / "docs/a").write_text("earlier")
        (self.workspace / "docs/link").symlink_to("/etc")
        self.store.keep(self.turn, ["docs", "notes"], moved=True)
        (self.workspace / "docs").rename(self.workspace / "notes")
        change, = self.store.diff(self.turn)
        self.assertEqual(change["kind"], "renamed")
        self.assertEqual(change["oldPath"], "docs/a")
        self.assertEqual(change["path"], "notes/a")
        self.assertEqual(self.store.read(self.turn, "notes/a"), b"earlier")
        later = str(uuid.uuid4())
        self.store.keep(later, ["notes"])
        (self.workspace / "notes/a").unlink()
        self.assertEqual(self.store.diff(later)[0]["kind"], "deleted")

    def test_rename_and_restore_source(self):
        (self.workspace / "old").write_text("hello")
        self.store.keep(self.turn, ["old", "new"], moved=True)
        (self.workspace / "old").rename(self.workspace / "new")
        change, = self.store.diff(self.turn)
        self.assertEqual((change["kind"], change["oldPath"], change["path"]), ("renamed", "old", "new"))
        self.assertEqual(self.store.read(self.turn, "new"), b"hello")

    def test_tar_pipe_never_extracts_and_trim_expires(self):
        buf = io.BytesIO()
        with tarfile.open(mode="w", fileobj=buf) as tar:
            entry = tarfile.TarInfo("./old.md")
            entry.size = 4
            tar.addfile(entry, io.BytesIO(b"safe"))
            link = tarfile.TarInfo("./out")
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/passwd"
            tar.addfile(link)
        buf.seek(0)
        self.store.manifest(self.turn, archive=buf)
        self.assertFalse((self.workspace / "old.md").exists())
        self.assertEqual(self.store.read(self.turn, "old.md"), b"safe")
        self.assertEqual(len(self.store.diff(self.turn)), 1)
        self.store.trim(30, 7, 1)
        with self.assertRaises(Expired):
            self.store.read(self.turn, "old.md")

    def test_manifest_caps_total_bytes_and_turns(self):
        for n in range(27):
            (self.workspace / str(n)).write_bytes(b"a" * 1024 * 1024)
        self.store.manifest(self.turn)
        for path in self.workspace.iterdir():
            path.write_bytes(b"changed")
        self.assertEqual(sum(1 for row in self.store.diff(self.turn) if row["hasCopy"]), 25)
        for n in range(33):
            self.store.keep(str(uuid.uuid4()), ["0"])
            (self.workspace / "0").write_text(str(n))
        self.store.trim(30, 7, 200 * 1024 * 1024)
        self.assertEqual(len(self.store.turns()), 30)
        with self.assertRaises(Expired):
            self.store.diff(self.turn)
