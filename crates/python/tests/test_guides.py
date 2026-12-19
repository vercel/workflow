"""Execute the public embedder examples against the installed wheel."""

import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[3]


def example(page, *args, cwd=ROOT):
    text = (ROOT / "docs/content/core" / f"{page}.mdx").read_text()
    code = text.split("```python", 1)[1].split("\n", 1)[1].split("```", 1)[0]
    return subprocess.check_output(
        [sys.executable, "-I", "-", *args], input=code, text=True, cwd=cwd
    ).splitlines()


class GuideTests(unittest.TestCase):
    def test_binding(self):
        self.assertEqual(example("first-binding"), ["Executing increment", "Result 42"])

    def test_payloads(self):
        self.assertEqual(example("payloads"), [])

    def test_custom_types(self):
        self.assertEqual(example("custom-types"), [])

    def test_conformance(self):
        self.assertEqual(example("conformance"), ["All restart points matched"])

    def test_python(self):
        with TemporaryDirectory() as directory:
            quote, blocked = example("python", cwd=directory)
            run_id = blocked.split()[0]
            self.assertEqual(quote, f"Quoting {run_id}:0")
            self.assertEqual(
                example("python", run_id, cwd=directory),
                [f"{run_id} completed 42"],
            )
