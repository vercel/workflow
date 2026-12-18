"""Drive a shipping SDK World between two stock TypeScript processes."""

import argparse
import asyncio
import json
import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from workflow_sdk import (
    FatalError,
    HookReceipt,
    PostgresWorld,
    WorkflowApp,
    hook,
    step_id,
)

check = TestCase()
ROOT = Path(__file__).resolve().parents[2]


def receipt(name):
    return HookReceipt(
        f"approval:{name}", {"approved": True, "reviewer": "ada"}, "review-1"
    )


def inspect_sqlite_claim(directory, correlation):
    # This process has no Rust World open. The stdlib and the wheel link
    # separate SQLite libraries, whose POSIX lock tables do not coordinate
    # when they open the same WAL file in one process.
    with closing(sqlite3.connect(directory / "world.db", timeout=1)) as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT doc FROM steps WHERE step_id=?", (correlation,)
        ).fetchone()
        assert json.loads(row[0])["status"] == "running"
        db.rollback()


def application(
    directory,
    executed,
    *,
    gate=None,
    crash=False,
    changed=False,
    encrypted=False,
    fixture=None,
):
    app = WorkflowApp()

    @app.step("step//./workflows/index//reserveInventory")
    def reserve(_):
        raise AssertionError("dispatched a completed step")

    @app.step("step//./workflows/index//settleOrder")
    async def settle(reservation, approved):
        assert approved
        # The claim must already be visible and no lock held at body entry.
        if isinstance(directory, PostgresWorld):
            import psycopg

            with psycopg.connect(directory.url) as db:
                assert db.execute(
                    """SELECT status FROM workflow.workflow_steps WHERE step_id=%s
                       FOR UPDATE NOWAIT""",
                    (step_id(),),
                ).fetchone() == ("running",)
        else:
            await asyncio.to_thread(
                subprocess.run,
                [
                    sys.executable,
                    "-I",
                    __file__,
                    directory,
                    "--inspect-claim",
                    step_id(),
                ],
                check=True,
                timeout=15,
            )
        if crash:
            os._exit(23)
        if reservation == "reserved:cancelled":
            flags = ["--encrypted"] if encrypted else []
            sender = (
                "postgres-handoff.mjs"
                if isinstance(directory, PostgresWorld)
                else "handoff.mjs"
            )
            await asyncio.to_thread(
                subprocess.run,
                [
                    "node",
                    ROOT / "crates/bench" / sender,
                    "cancel",
                    fixture,
                    *flags,
                ],
                check=True,
                timeout=30,
            )
            return "must not commit"
        executed.append(step_id())
        if reservation == "reserved:failed":
            raise FatalError("cannot settle") from ValueError("invalid reservation")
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
    completed = recovered = cancelled = failed = 0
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
        if name == "failed":
            assert report.status == "failed" and not report.has_output
            assert isinstance(report.error, FatalError) and report.seq == 9
            assert report.error.__cause__.name == "ValueError"
            failed += 1
            continue
        assert report.status == "completed" and report.has_output
        source = "settled" if name == "interrupted" else "python"
        value = (
            bytes([42]) * 8192 if name == "external" else f"{source}:reserved:{name}"
        )
        assert report.output == {"status": value, "reviewer": "ada"}
        # Postgres redelivers an interrupted inline start directly. Local
        # World first releases the owner via an explicit step_retrying.
        assert report.retries == int(
            name == "interrupted" and not isinstance(directory, PostgresWorld)
        )
        assert report.starts == 2 + int(name == "interrupted")
        completed += 1
        recovered += int(name == "interrupted")
    assert (completed, recovered, cancelled, failed) == (5, 1, 1, 1)
    print(
        json.dumps(
            {
                "world": "postgres"
                if isinstance(directory, PostgresWorld)
                else "local",
                "guest": os.environ["WORKFLOW_VM"],
                "spec": report.spec_version,
                "encrypted": bool(key),
                "runs": len(ids),
                "completed": completed,
                "recovered": recovered,
                "cancelled": cancelled,
                "failed": failed,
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


def check_postgres(app, world, ids, key):
    import psycopg

    assert world.url not in repr(world)
    for wrong in [
        PostgresWorld(world.url, world.job_prefix, "other"),
        PostgresWorld(world.url, "another_app_", world.deployment_id),
    ]:
        with check.assertRaisesRegex(RuntimeError, "not found in this deployment"):
            app.replay(wrong, ids["python"], key=key)
    run_id = ids["external"]
    prefix = app.replay(world, run_id, through=5, key=key)
    assert prefix.seq == 5 and not prefix.proposed and len(prefix.pending) == 1
    with psycopg.connect(world.url, autocommit=True) as db:
        # Force a refusal after the in-band counter was tentatively advanced.
        db.execute(
            "INSERT INTO workflow.workflow_run_delivery_leases(run_id,owner_job_id) VALUES(%s,-1)",
            (run_id,),
        )
        try:
            with check.assertRaisesRegex(RuntimeError, "delivery lease already held"):
                app.continue_run(world, run_id, expected_seq=6, key=key)
        finally:
            db.execute(
                "DELETE FROM workflow.workflow_run_delivery_leases WHERE run_id=%s AND owner_job_id=-1",
                (run_id,),
            )
        assert db.execute(
            "SELECT seq_in_band FROM workflow.workflow_event_slots WHERE run_id=%s",
            (run_id,),
        ).fetchone() == (5,)
        assert app.replay(world, run_id, key=key).seq == 6


def check_queue_rollback(app, world, run_id, key):
    import psycopg

    # Force add_job to block while replacing the receipt's wake. It runs
    # after the step row and event have been inserted in the transaction.
    separator = "&" if "?" in world.url else "?"
    impatient = replace(
        world, url=world.url + separator + "options=-c%20lock_timeout%3D500ms"
    )
    with psycopg.connect(world.url) as db:
        assert db.execute(
            "SELECT id FROM graphile_worker._private_jobs WHERE key=%s FOR UPDATE",
            ("sdk-handoff:" + run_id,),
        ).fetchone()
        with check.assertRaisesRegex(RuntimeError, "lock timeout"):
            app.continue_run(impatient, run_id, expected_seq=6, key=key)
        assert db.execute(
            """SELECT seq_in_band, (SELECT count(*) FROM workflow.workflow_steps WHERE run_id=s.run_id)
               FROM workflow.workflow_event_slots s WHERE run_id=%s""",
            (run_id,),
        ).fetchone() == (5, 1)
    assert app.replay(world, run_id, key=key).seq == 6


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--encrypted", action="store_true")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--crash", action="store_true")
    parser.add_argument("--postgres", action="store_true")
    parser.add_argument("--inspect-claim")
    options = parser.parse_args()
    directory = options.directory
    if options.inspect_claim:
        inspect_sqlite_claim(directory, options.inspect_claim)
        return
    ids = json.loads((directory / "handoff.json").read_text())
    if options.postgres:
        scope = json.loads((directory / "postgres.json").read_text())
        directory = PostgresWorld(
            os.environ["WORKFLOW_TEST_POSTGRES_URL"],
            scope["jobPrefix"],
            scope["deploymentId"],
        )
    key = bytes(range(32)) if options.encrypted else None
    executed = []
    app = application(
        directory,
        executed,
        crash=options.crash,
        encrypted=options.encrypted,
        fixture=options.directory,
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

    if options.postgres:
        check_postgres(app, directory, ids, key)
    else:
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
    elif not options.postgres:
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
            if options.postgres:
                check_queue_rollback(app, directory, run_id, key)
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
        if name == "failed":
            assert after.status == result.status == "failed"
            assert (
                isinstance(result.error, FatalError)
                and str(result.error) == "cannot settle"
            )
            assert (result.seq, result.seq_in_band) == (9, 8)
            continue
        assert after.output == {"status": f"python:reserved:{name}", "reviewer": "ada"}
        assert after.has_output and after.seq == result.seq == result.seq_in_band + 1
        if name == "typescript":
            assert result.status == "running" and result.seq == 8
        else:
            assert result.status == "completed" and result.seq == 9
            assert result.output == after.output
    assert len(executed) == len(set(executed)) == 5
    print(
        "Python handoff: four successful steps, one rejection, two stale writers, one interrupted claim, one cancellation"
    )


if __name__ == "__main__":
    main()
