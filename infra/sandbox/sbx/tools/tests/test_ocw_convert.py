"""The one-shot converter under the image's isolated Python. No network, persistent profile or workspace."""
import io
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import make_fixtures

sys.path.insert(0, "/opt/ocw-tools/lib")
from ocw_extract import convert


class Conversion(unittest.TestCase):
    def test_supported_formats(self):
        kinds = {"docx": "pdf", "doc": "pdf", "rtf": "pdf", "odt": "pdf", "ods": "xlsx", "xls": "xlsx"}
        with tempfile.TemporaryDirectory() as fx:
            fixtures = make_fixtures.make_all(fx, only=["plan.doc", "plan.rtf", "plan.odt", "ventas.xls", "ventas.ods"])
            for ext, target in kinds.items():
                with self.subTest(ext=ext), tempfile.TemporaryDirectory() as work:
                    name = ("plan." if target == "pdf" else "ventas.") + ext
                    out = io.BytesIO()
                    with open(fixtures[name], "rb") as source:
                        self.assertEqual(convert.run([target, ext], work, source, out), 0)
                    self.assertTrue(out.getvalue().startswith(b"%PDF-" if target == "pdf" else b"PK"))

    def test_refusals_are_bounded_and_silent(self):
        def execute(args, data=b"x"):
            output = io.BytesIO()
            with tempfile.TemporaryDirectory() as work:
                result = convert.run(args, work, io.BytesIO(data), output)
            self.assertEqual(output.getvalue(), b"")
            return result

        self.assertEqual(execute(["pdf", "../docx"]), 64)
        self.assertEqual(execute(["xlsx", "docx"]), 64)
        self.assertEqual(execute(["pdf", "doc"], b"x" * (20 * 1024 * 1024 + 1)), 65)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("ignored", 1)):
            self.assertEqual(execute(["pdf", "docx"]), 124)
        with patch.object(subprocess, "run", side_effect=OSError()):
            self.assertEqual(execute(["pdf", "docx"]), 70)

        def huge(argv, **kwargs):
            self.assertNotIn("HTTP_PROXY", kwargs["env"])
            self.assertIn("--headless", argv)
            with open(os.path.join(os.path.dirname(argv[-1]), "in.pdf"), "wb") as out:
                out.truncate(50 * 1024 * 1024 + 1)
            return subprocess.CompletedProcess(argv, 0)
        with patch.object(subprocess, "run", side_effect=huge):
            self.assertEqual(execute(["pdf", "doc"]), 65)
