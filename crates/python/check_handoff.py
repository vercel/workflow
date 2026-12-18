"""Drive a shipping SDK Local World between two stock TypeScript processes."""

import argparse
import asyncio
import json
import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from workflow_sdk import HookReceipt, WorkflowApp, hook, step_id

check = TestCase()
ROOT = Path(__file__).resolve().parents[2]


def receipt(name):
    return HookReceipt(
        f"approval:{name}", {"approved": True, "reviewer": "ada"}, "review-1"
    )


def application(
    directory, executed, *, gate=None, crash=False, changed=False, encrypted=False
):
    app = WorkflowApp()

    @app.step("step//./workflows/index//reserveInventory")
    def reserve(_):
        raise AssertionError("dispatched a completed step")

    @app.step("step//./workflows/index//settleOrder")
    async def settle(reservation, approved):
        assert approved
        # The claim must already be visible and no lock held at body entry.
        with closing(sqlite3.connect(directory / "world.db", timeout=1)) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT doc FROM steps WHERE step_id=?", (step_id(),)
            ).fetchone()
            assert json.loads(row[0])["status"] == "running"
            db.rollback()
        if crash:
            os._exit(23)
        if reservation == "reserved:cancelled":
            flags = ["--encrypted"] if encrypted else []
            await asyncio.to_thread(
                subprocess.run,
                [
                    "node",
                    ROOT / "crates/bench/handoff.mjs",
                    "cancel",
                    directory,
                    *flags,
                ],
                check=True,
                timeout=30,
            )
            return "must not commit"
        executed.append(step_id())
        if reservation == "reserved:external":
            return bytes([42]) * 8192
        return f"python:{reservation}"

    @app.workflow("workflow//./workflows/index//approvalWorkflow")
    async def approval(document):
        decision = hook(f"approval:{document}")
        reservation = await reserve("changed" if changed else document)
        if gate is not None:
            # Both contenders have already read the same snapshot.
            gate.wait(timeout=10)
        response = await decision
        status = await settle(reservation, response["approved"])
        return {"status": status, "reviewer": response["reviewer"]}

    return app


def compete(directory, run_id, key, seq, executed, **options):
    app = application(directory, executed, gate=Barrier(2))
    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [
            pool.submit(
                app.continue_run,
                directory,
                run_id,
                expected_seq=seq,
                key=key,
                **options,
            )
            for _ in range(2)
        ]
        winners = [attempt for attempt in attempts if attempt.exception() is None]
        losers = [attempt for attempt in attempts if attempt.exception() is not None]
        assert len(winners) == len(losers) == 1, [job.exception() for job in attempts]
        with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
            losers[0].result()
        return winners[0].result()


def verify_finished(app, directory, ids, key):
    completed = recovered = cancelled = 0
    for name, run_id in ids.items():
        report = app.replay(directory, run_id, key=key)
        assert not report.pending and not report.proposed
        with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
            app.continue_run(directory, run_id, expected_seq=report.seq, key=key)
        if name == "cancelled":
            assert report.status == "cancelled" and not report.has_output
            assert report.seq == 8
            cancelled += 1
            continue
        assert report.status == "completed" and report.has_output
        source = "settled" if name == "interrupted" else "python"
        value = (
            bytes([42]) * 8192 if name == "external" else f"{source}:reserved:{name}"
        )
        assert report.output == {"status": value, "reviewer": "ada"}
        assert report.retries == int(name == "interrupted")
        assert report.starts == 2 + report.retries
        completed += 1
        recovered += report.retries
    assert (completed, recovered, cancelled) == (5, 1, 1)
    print(
        json.dumps(
            {
                "guest": os.environ["WORKFLOW_VM"],
                "spec": report.spec_version,
                "encrypted": bool(key),
                "runs": len(ids),
                "completed": completed,
                "recovered": recovered,
                "cancelled": cancelled,
            }
        )
    )


def check_refusals(directory, run_id, key):
    # Damage disposable copies, checking every rejection leaves the receipt,
    # event, and projection tables unchanged.
    cases = [
        (
            """UPDATE runs SET doc=json_set(doc,'$.attributes.$retention','0') WHERE run_id=?""",
            "unsupported SDK handoff run",
        ),
        ("DELETE FROM hook_tokens WHERE run_id=?", "hook no longer owned"),
        (
            "UPDATE hook_tokens SET retention_until=123 WHERE run_id=?",
            "unsupported SDK handoff resources",
        ),
        (
            """INSERT INTO hook_resumes SELECT run_id,'review-1',hook_id,1,NULL FROM hooks WHERE run_id=?""",
            "resume ID already used",
        ),
        # A failed event insert must also undo the resume ID reservation.
        (
            """CREATE TRIGGER fail_receipt BEFORE INSERT ON events
                BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END""",
            "receipt rejected",
        ),
    ]
    for statement, reason in cases:
        with TemporaryDirectory() as tmp:
            executed = []
            app = application(Path(tmp), executed)
            path = Path(tmp) / "world.db"
            with (
                closing(sqlite3.connect(directory / "world.db")) as src,
                closing(sqlite3.connect(path)) as db,
            ):
                src.backup(db)
                if statement.startswith("CREATE TRIGGER"):
                    db.execute(statement)
                else:
                    db.execute(statement, (run_id,))
                db.commit()
                before = list(db.iterdump())
            with check.assertRaisesRegex(RuntimeError, reason):
                app.continue_run(
                    tmp, run_id, expected_seq=5, receipt=receipt("python"), key=key
                )
            with closing(sqlite3.connect(path)) as db:
                assert before == list(db.iterdump()) and not executed


def check_guide(directory):
    page = ROOT / "docs/content/core/python-handoff.mdx"
    code = (
        page.read_text().split('```python filename="handoff.py"\n')[1].split("```")[0]
    )
    with (
        TemporaryDirectory() as tmp,
        closing(sqlite3.connect(directory / "world.db")) as src,
        closing(sqlite3.connect(Path(tmp) / "world.db")) as db,
    ):
        src.backup(db)
        (Path(tmp) / "handoff.json").write_bytes(
            (directory / "handoff.json").read_bytes()
        )
        output = subprocess.check_output(
            [sys.executable, "-I", "-", tmp], input=code, text=True
        )
        assert output.startswith("Executing step_") and output.endswith("running 8 7\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--encrypted", action="store_true")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--crash", action="store_true")
    options = parser.parse_args()
    directory = options.directory
    ids = json.loads((directory / "handoff.json").read_text())
    key = bytes(range(32)) if options.encrypted else None
    executed = []
    app = application(
        directory, executed, crash=options.crash, encrypted=options.encrypted
    )
    if options.verify:
        verify_finished(app, directory, ids, key)
        assert executed == []
        return
    if options.crash:
        app.continue_run(
            directory,
            ids["interrupted"],
            expected_seq=5,
            receipt=receipt("interrupted"),
            key=key,
        )
        raise AssertionError("expected an interrupted step")

    check_refusals(directory, ids["python"], key)
    if key:
        with check.assertRaisesRegex(RuntimeError, "authentication failed"):
            app.continue_run(
                directory,
                ids["python"],
                expected_seq=5,
                receipt=receipt("python"),
                key=bytes(32),
            )
    else:
        check_guide(directory)

    for name, run_id in ids.items():
        before = app.replay(directory, run_id, key=key)
        if name == "external":
            assert before.seq == 6 and len(before.proposed) == 1
            with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
                app.continue_run(directory, run_id, expected_seq=5, key=key)
            with (
                patch.dict(os.environ, WORKFLOW_MAX_EVENTS_OVERRIDE="8"),
                check.assertRaisesRegex(RuntimeError, "event limit reached"),
            ):
                app.continue_run(directory, run_id, expected_seq=6, key=key)
            result = app.continue_run(directory, run_id, expected_seq=6, key=key)
            assert result.step_ids == (before.proposed[0]["correlationId"],)
            assert (
                result.status == "completed"
                and result.output["status"] == bytes([42]) * 8192
            )
            continue
        assert before.seq == 5 and before.starts == 1
        assert before.status == "running" and not before.has_output
        waiting = app.continue_run(directory, run_id, expected_seq=5, key=key)
        assert waiting.waiting_for == f"approval:{name}" and waiting.seq == 5
        with check.assertRaisesRegex(RuntimeError, "invalid hook receipt"):
            app.continue_run(
                directory, run_id, expected_seq=5, receipt=receipt("wrong"), key=key
            )
        if name == "cancelled":
            with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
                app.continue_run(
                    directory, run_id, expected_seq=5, receipt=receipt(name), key=key
                )
            assert app.replay(directory, run_id, key=key).status == "cancelled"
            continue
        if name == "race":
            received = compete(
                directory, run_id, key, 5, executed, receipt=receipt(name), max_steps=0
            )
            assert (received.seq, received.seq_in_band) == (6, 5)
            claimed = compete(directory, run_id, key, 6, executed, max_steps=1)
            assert (claimed.seq, claimed.seq_in_band) == (8, 7)
            assert claimed.step_ids == (executed[-1],)
            result = app.continue_run(directory, run_id, expected_seq=8, key=key)
        elif name == "interrupted":
            child = subprocess.run(
                [sys.executable, "-I", *sys.argv, "--crash"], check=False
            )
            assert child.returncode == 23
            pending = app.replay(directory, run_id, key=key)
            assert pending.seq == 7 and pending.pending[0]["starts"] == 1
            with check.assertRaisesRegex(RuntimeError, "new serial step"):
                app.continue_run(directory, run_id, expected_seq=7, key=key)
            continue
        else:
            divergent = application(directory, executed, changed=True)
            with check.assertRaisesRegex(RuntimeError, "creation diverged"):
                divergent.continue_run(
                    directory, run_id, expected_seq=5, receipt=receipt(name), key=key
                )
            result = app.continue_run(
                directory,
                run_id,
                expected_seq=5,
                receipt=receipt(name),
                max_steps=1 if name == "typescript" else None,
                key=key,
            )
            assert result.step_ids == (executed[-1],)
        after = app.replay(directory, run_id, key=key)
        assert after.output == {"status": f"python:reserved:{name}", "reviewer": "ada"}
        assert after.has_output and after.seq == result.seq == result.seq_in_band + 1
        if name == "typescript":
            assert result.status == "running" and result.seq == 8
        else:
            assert result.status == "completed" and result.seq == 9
            assert result.output == after.output
    assert len(executed) == len(set(executed)) == 4
    print(
        "Python handoff: four committed steps, two stale writers, one interrupted claim, one cancellation"
    )


if __name__ == "__main__":
    main()
