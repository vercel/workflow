"""Compare the installed hosted reader with every cut of the SQLite source."""

import json
import os
import runpy
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from workflow_sdk import RunInfo, VercelWorld, WorkflowApp

ROOT = Path(__file__).resolve().parents[2]
directory = Path(sys.argv[1])
origin = sys.argv[2]
ids = json.loads((directory / "runs.json").read_text())
app = runpy.run_path(str(ROOT / "crates/python/examples/replay.py"))["app"]
scope = {
    "project_id": "prj_example",
    "team_id": "team_example",
    "environment": "preview",
}
check = TestCase()


def vercel(mode, **kwargs):
    return VercelWorld(
        **scope,
        api_url=f"{origin}/{mode}",
        token=None if mode == "anonymous" else "fixture-token",
        **kwargs,
    )


def compare():
    client = vercel(
        "trace",
        trace_context={
            "traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
            "tracestate": "test=123",
            "baggage": "fixture=vercel",
        },
    )
    assert "fixture-token" not in repr(client)
    cuts = 0
    with closing(
        sqlite3.connect(f"file:{directory / 'world.db'}?mode=ro", uri=True)
    ) as db:
        for rid in ids.values():
            doc, seq = db.execute(
                "SELECT doc,seq FROM runs WHERE run_id=?", (rid,)
            ).fetchone()
            run = json.loads(doc)
            assert client.get_run(rid) == RunInfo(
                rid,
                run["workflowName"],
                run["deploymentId"],
                run["specVersion"],
                run["status"],
            )
            context = run["executionContext"]
            key = bytes(range(32)) if context["features"]["encryption"] else None
            for slot in range(1, seq + 1):
                expected = app.replay(directory, rid, through=slot, key=key)
                assert app.replay(client, rid, through=slot) == expected
                cuts += 1
            assert app.replay(client, rid) == expected
            assert app.replay(vercel("explicit"), rid, key=key) == expected
    return {
        "guest": context["workflowVm"],
        "spec": run["specVersion"],
        "encrypted": bool(key),
        "runs": len(ids),
        "prefixes": cuts,
    }


def check_pages(encrypted):
    rid = ids["sequence"]
    for mode in ("headers", "json", "transient"):
        assert app.replay(vercel(mode), rid).output == 4
    with patch.dict(
        os.environ, VERCEL_TOKEN="ambient", WORKFLOW_VERCEL_AUTH_TOKEN="ambient"
    ):
        assert app.replay(vercel("anonymous"), rid).output == 4
    pinned = app.replay(vercel("growing"), rid)
    assert pinned.status == "running" and pinned.output == 4
    assert pinned.seq == app.replay(vercel("trace-free"), rid).seq - 1
    # Refusals must happen before any user activation.
    probe = WorkflowApp()
    entered = []

    @probe.workflow("workflow//./workflows/queue//sequence")
    async def unintended(*args):
        entered.append(args)

    faults = {
        "gap": "gap or wrong run",
        "repeat": "repeated hosted page cursor",
        "short": "incomplete hosted event snapshot",
        "regress": "snapshot regressed",
        "no-snapshot": "missing hosted event snapshot",
        "invalid": "invalid event snapshot counters",
        "stream-error": "payload is missing",
        "expired": "expired",
        "wrong-run": "wrong hosted run identity",
        "denied": "HTTP 403",
        "redirect": "HTTP 302",
    }
    if encrypted:
        faults["missing-key"] = "no key for encrypted run"
        with check.assertRaisesRegex(RuntimeError, "authentication failed"):
            probe.replay(vercel("explicit"), rid, key=bytes(32))
    for mode, reason in faults.items():
        with check.assertRaisesRegex(RuntimeError, reason) as error:
            probe.replay(vercel(mode), rid)
        assert "private server detail" not in str(error.exception)
        assert "fixture-token" not in str(error.exception)
    assert not entered
    with check.assertRaisesRegex(TypeError, "read-only"):
        app.continue_run(vercel("explicit"), rid, expected_seq=2)
    return len(faults)


def check_guide():
    page = ROOT / "docs/content/core/vercel.mdx"
    blocks = page.read_text().split('```python filename="vercel.py"\n')[1:]
    assert len(blocks) == 2
    # Point the example's client at the local REST proxy. Run the published
    # blocks verbatim with only the installed SDK on Python's import path.
    code = """
import sys
from functools import partial
import workflow_sdk
workflow_sdk.VercelWorld = partial(workflow_sdk.VercelWorld, api_url=sys.argv[1])
"""
    code += "\n".join(block.split("```")[0] for block in blocks)
    out = subprocess.check_output(
        [sys.executable, "-I", "-", origin + "/guide"],
        input=code,
        text=True,
        timeout=30,
        env={
            **os.environ,
            "WORKFLOW_PROJECT_ID": scope["project_id"],
            "WORKFLOW_TEAM_ID": scope["team_id"],
            "WORKFLOW_ENVIRONMENT": scope["environment"],
            "WORKFLOW_RUN_ID": ids["sequence"],
            "WORKFLOW_VERCEL_AUTH_TOKEN": "fixture-token",
        },
    )
    meta, result = out.splitlines()
    assert meta.startswith("workflow//./workflows/queue//sequence ")
    assert result.split()[::2] == ["completed", "4"]


if __name__ == "__main__":
    report = compare()
    report["refusals"] = check_pages(report["encrypted"])
    check_guide()
    print(json.dumps(report))
