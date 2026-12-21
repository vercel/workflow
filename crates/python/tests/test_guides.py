"""Run the public examples in empty application directories with the installed SDK."""

import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[3]


class GuideTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())

    def example(self, page, *args):
        text = (ROOT / "docs/content/core" / f"{page}.mdx").read_text()
        code = "\n".join(
            block.split("\n", 1)[1].split("```", 1)[0]
            for block in text.split("```python")[1:]
        )
        self.assertTrue(code)
        return subprocess.check_output(
            [sys.executable, "-I", "-", *args],
            input=code,
            text=True,
            cwd=self.directory,
        ).splitlines()

    def test_binding(self):
        self.assertEqual(
            self.example("first-binding"), ["Executing increment", "Result 42"]
        )

    def test_payloads(self):
        self.assertEqual(self.example("payloads"), [])

    def test_custom_types(self):
        self.assertEqual(self.example("custom-types"), ["1230"])

    def test_conformance(self):
        self.assertEqual(self.example("conformance"), ["All restart points matched"])

    def test_python(self):
        quote, blocked = self.example("python")
        run_id = blocked.split()[0]
        self.assertEqual(quote, f"Quoting {run_id}:0")
        self.assertEqual(blocked, f"{run_id} running None")
        self.assertEqual(self.example("python", run_id), [f"{run_id} completed 42"])
