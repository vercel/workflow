"""Compare an installed Python wheel to a shipping Local World recording."""

import argparse
import base64
import hashlib
import json
import runpy
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from workflow_sdk import WorkflowApp

app = runpy.run_path(str(Path(__file__).parent / "examples/replay.py"))["app"]
expected = {
    "approvalWorkflow": {"status": "settled:reserved:doc", "reviewer": "ada"},
    "oneStepWorkflow": None,
    "parallel": 15,
    "sequence": 4,
    "binary": bytes([42]) * 8192,
    "retryingWorkflow": "invoice:ok-on-attempt-3",
    "blockedOnHookWorkflow": None,
}
check = TestCase()


def read_events(db, run_id):
    return [
        json.loads(doc)
        for (doc,) in db.execute(
            "SELECT doc FROM events WHERE run_id=? ORDER BY seq", (run_id,)
        )
    ]


def check_run(directory, run_id, name, events, args):
    # The guest sees only the log through each cut. Check predictions
    # against the next physical creation, including concurrent proposals.
    creation_count = 0
    before = None
    for slot, event in enumerate(events, 1):
        report = app.replay(directory, run_id, through=slot, key=args.key)
        assert report.run_id == run_id and report.seq == slot
        assert report.spec_version == args.spec
        assert sorted(report.order) == list(range(1, slot + 1))
        assert report.starts == sum(
            e["eventType"] == "step_started" for e in events[:slot]
        )
        kind = event["eventType"]
        data = event.get("eventData", {})
        if slot == 1:
            assert data["executionContext"]["workflowVm"] == args.guest
            assert data["executionContext"]["features"]["encryption"] == bool(args.key)
        if kind in ("hook_created", "wait_created", "step_created") or (
            kind == "step_started" and "input" in data
        ):
            cid = event["correlationId"]
            issued = next(op for op in before.proposed if op["correlationId"] == cid)
            pending = next(op for op in report.pending if op["correlationId"] == cid)
            if kind == "wait_created":
                assert issued["effect"]["Arm"]["id"] == pending["effect"]["Arm"]["id"]
            else:
                assert issued["effect"] == pending["effect"]
            creation_count += 1
        if kind == "step_retrying":
            assert report.activations == before.activations
            assert report.pending[0]["starts"] == data["attempt"]
            assert report.pending[0]["retryAfter"] is not None
        if kind == "run_completed":
            assert before.status == "running" and before.has_output
            assert before.output == expected[name]
        before = report

    full = app.replay(directory, run_id, key=args.key)
    assert full == before
    assert not full.pending and not full.proposed
    assert full.retries == (2 if name == "retryingWorkflow" else 0)
    assert full.output == expected[name]
    if name == "blockedOnHookWorkflow":
        assert full.status == "cancelled" and not full.has_output
    else:
        assert full.status == "completed" and full.has_output
    if name == "parallel":
        assert any(e["eventType"] == "step_created" for e in events)
    return creation_count


def check_divergence(directory, run_id, key, offset, result):
    changed = WorkflowApp()

    @changed.step("step//./workflows/queue//increment")
    def increment(_):
        raise AssertionError("unexpected step dispatch")

    @changed.workflow("workflow//./workflows/queue//parallel")
    async def parallel(count):
        for job in [increment(i + offset) for i in range(count)]:
            await job
        return result

    reason = "creation diverged" if offset else "result diverged"
    with check.assertRaisesRegex(RuntimeError, reason):
        changed.replay(directory, run_id, key=key)


def check_corruption(db, directory, run_id, key):
    # Mutate only a disposable clone. Even a malformed future slot must
    # not prevent reconstruction of an earlier, intact prefix.
    path = directory / "world.db"
    with closing(sqlite3.connect(path)) as copy:
        db.backup(copy)
        events = read_events(copy, run_id)
        slot = next(
            i for i, e in enumerate(events, 1) if e["eventType"] == "hook_received"
        )
        event = events[slot - 1]
        payload = event["eventData"]["payload"]
        raw = bytearray(base64.b64decode(payload["data"]))
        assert raw[:4] == (b"encp" if key else b"devl")
        if key:
            raw[-1] ^= 1
        else:
            raw[:4] = b"oops"
        payload["data"] = base64.b64encode(raw).decode()
        copy.execute(
            "UPDATE events SET doc=? WHERE run_id=? AND seq=?",
            (json.dumps(event), run_id, slot),
        )
        copy.commit()
        assert app.replay(directory, run_id, through=slot - 1, key=key).pending
        with check.assertRaisesRegex(RuntimeError, f"slot {slot}:"):
            app.replay(directory, run_id, key=key)


def check_guide(directory, run_id):
    page = Path(__file__).resolve().parents[2] / "docs/content/core/python-replay.mdx"
    code = page.read_text().split('```python filename="replay.py"\n')[1].split("```")[0]
    output = subprocess.check_output(
        [sys.executable, "-I", "-", ".", run_id], input=code, text=True, cwd=directory
    )
    assert output.strip() == "completed 4"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("guest", choices=["node", "quickjs"])
    parser.add_argument("spec", type=int)
    parser.add_argument("--encrypted", action="store_true")
    args = parser.parse_args()
    args.key = bytes(range(32)) if args.encrypted else None
    ids = json.loads((args.directory / "runs.json").read_text())
    assert ids.keys() == expected.keys()
    path = args.directory / "world.db"
    digest = hashlib.sha256(path.read_bytes()).digest()
    cuts = creations = 0
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as db:
        for name, run_id in ids.items():
            events = read_events(db, run_id)
            creations += check_run(args.directory, run_id, name, events, args)
            cuts += len(events)
        check_divergence(args.directory, ids["parallel"], args.key, 1, 15)
        check_divergence(args.directory, ids["parallel"], args.key, 0, 16)
        with TemporaryDirectory() as tmp:
            check_corruption(db, Path(tmp), ids["approvalWorkflow"], args.key)
        if args.key:
            with check.assertRaisesRegex(RuntimeError, "authentication failed"):
                app.replay(args.directory, ids["binary"], key=bytes(32))
        else:
            check_guide(args.directory, ids["sequence"])
    assert hashlib.sha256(path.read_bytes()).digest() == digest
    print(
        json.dumps(
            {
                "guest": args.guest,
                "spec": args.spec,
                "encrypted": args.encrypted,
                "runs": len(ids),
                "prefixes": cuts,
                "creations": creations,
            }
        )
    )


if __name__ == "__main__":
    main()
