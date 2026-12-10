#!/usr/bin/env python3
"""Run the fault-model matrix. Pass case names to run a subset."""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODULE = "SpeculativeDecisionFailures"


def config(matrix, case):
    constants = {**matrix["defaults"], **case.get("constants", {})}
    lines = ["SPECIFICATION Spec", "CONSTANTS"]
    for name, value in constants.items():
        literal = str(value).upper() if isinstance(value, bool) else json.dumps(value)
        lines.append(f"  {name} = {literal}")
    invariants = matrix["invariants"] + case.get("invariants", [])
    lines.append("INVARIANTS " + " ".join(invariants))
    if "property" in case:
        lines.append("PROPERTY " + case["property"])
    return "\n".join(lines) + "\n"


def check(java, jar, matrix, name, show_trace):
    case = matrix["cases"][name]
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        shutil.copy(ROOT / f"{MODULE}.tla", tmp)
        (tmp / "case.cfg").write_text(config(matrix, case))
        command = [
            java, "-XX:+UseParallelGC", "-cp", str(jar), "tlc2.TLC",
            "-workers", "1", "-fp", "0", "-seed", "1", "-deadlock",
            "-config", "case.cfg", MODULE,
        ]
        run = subprocess.run(command, cwd=tmp, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True)

    violation = case.get("violation")
    if violation is None:
        passed = run.returncode == 0 and "No error has been found" in run.stdout
    elif violation == case.get("property"):
        passed = run.returncode == 13 and (
            f"Temporal property {violation} was violated" in run.stdout
            or "Temporal properties were violated" in run.stdout
        )
    else:
        passed = run.returncode == 12 and re.search(
            rf"\bInvariant {re.escape(violation)} is violated\b", run.stdout
        )
    if not passed:
        print(f"{name}: unexpected TLC result\n{run.stdout}", file=sys.stderr)
        return False
    if violation and show_trace:
        print(run.stdout)
    print(f"{name}: " + (f"witnessed {violation}" if violation else "holds"), flush=True)
    return True


def main():
    matrix = json.loads((ROOT / "cases.json").read_text())
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace", action="store_true", help="show counterexamples")
    parser.add_argument("cases", nargs="*", help="case names from cases.json")
    args = parser.parse_args()
    names = args.cases or list(matrix["cases"])
    for name in names:
        if name not in matrix["cases"]:
            sys.exit(f"Unknown case {name}. Available cases: {', '.join(matrix['cases'])}")
    cache = Path(os.getenv("XDG_CACHE_HOME", str(Path.home() / ".cache")))
    jar = Path(os.getenv("TLA2TOOLS_JAR", str(cache / "tla2tools-1.8.0.jar"))).resolve()
    if not jar.is_file():
        sys.exit("Set TLA2TOOLS_JAR to the TLC release JAR as shown in README.md")
    java = os.getenv("JAVA", "java")
    results = [check(java, jar, matrix, name, args.trace) for name in names]
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
