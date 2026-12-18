"""Cross-runtime SDK rejections and the boundary with delivery failures."""

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from unittest import TestCase

import psycopg
from workflow_sdk import FatalError, PostgresWorld, WorkflowApp, WorkflowError, step_id

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path)
parser.add_argument("--encrypted", action="store_true")
parser.add_argument("--interrupt", action="store_true")
options = parser.parse_args()
vm = os.environ["WORKFLOW_VM"]
spec = int(os.environ["WORKFLOW_SPEC_VERSION"])
manifest = options.directory / "queue.json"
check = TestCase()
expected = ["FatalError", "card declined", "TypeError", "invalid card"]


def typescript(mode):
    subprocess.run(
        [
            "node",
            ROOT / "crates/bench/postgres-worker.mjs",
            f"failures-{mode}",
            options.directory,
            *(["--encrypted"] if options.encrypted else []),
        ],
        check=True,
        timeout=80,
        stdout=sys.stderr,
    )


def key(run_id):
    if options.encrypted:
        return hashlib.sha256(f"fixture:{run_id}".encode()).digest()
    return None


if not options.interrupt:
    typescript("start")
ids = json.loads(manifest.read_text())
world = PostgresWorld(
    os.environ["WORKFLOW_TEST_POSTGRES_URL"], ids["jobPrefix"], ids["deploymentId"]
)
app = WorkflowApp()
calls = []


@app.step("step//./workflows/queue//decline")
async def decline():
    calls.append(step_id())
    raise FatalError("card declined") from TypeError("invalid card")


def describe(exc):
    assert isinstance(exc, FatalError) and isinstance(exc.__cause__, WorkflowError)
    return [exc.name, str(exc), exc.__cause__.name, str(exc.__cause__)]


@app.workflow("workflow//./workflows/queue//payment")
async def payment(mode):
    if mode == "workflow":
        raise TypeError("invalid order")
    try:
        await decline()
    except FatalError as exc:
        if options.interrupt:
            # Rust has durably rejected the step, but has not seen this reply.
            os._exit(25)
        if mode == "catch":
            return describe(exc)
        raise


@app.step("lookup")
def lookup(index):
    calls.append(step_id())
    if index == 1 and calls.count(step_id()) == 1:
        raise OSError("private database detail")
    return index


@app.workflow("join")
async def join(mode):
    collect = mode == "collect"
    try:
        a, error, b = await asyncio.gather(
            lookup(0), decline(), lookup(1 if collect else 2), return_exceptions=collect
        )
    except FatalError as exc:
        if mode == "catch":
            return describe(exc)
        raise
    return [a, describe(error), b]


def start(fn, *args):
    return app.start(world, fn, *args, runtime=vm, spec_version=spec, key_for_run=key)


def work(**kwargs):
    return app.work_once(world, key_for_run=key, **kwargs)


def replay(rid, through=None):
    return app.replay(world, rid, through=through, key=key(rid))


def check_history(db, rid, scenario):
    report = replay(rid)
    assert not report.pending and not report.proposed
    assert report.starts == int(scenario != "workflow") and report.retries == 0
    before = replay(rid, report.seq - 1)
    assert before.status == "running"
    if scenario == "catch":
        assert report.status == "completed" and report.error is None
        assert before.output == report.output == expected
        return
    assert report.status == "failed" and not report.has_output
    for error in (before.error, report.error):
        if scenario == "workflow":
            assert (error.name, str(error)) == ("TypeError", "invalid order")
        else:
            assert describe(error) == expected
    assert db.execute(
        """SELECT status, error_code, output_cbor IS NULL, completed_at IS NOT NULL,
           wake_pending, seq_in_band FROM workflow.workflow_runs r
           JOIN workflow.workflow_event_slots s ON r.id=s.run_id WHERE r.id=%s""",
        (rid,),
    ).fetchone() == ("failed", "USER_ERROR", True, True, False, report.seq)
    frames = db.execute(
        """SELECT error_cbor FROM workflow.workflow_runs WHERE id=%s
           UNION ALL SELECT error_cbor FROM workflow.workflow_steps WHERE run_id=%s
           AND status='failed' AND output_cbor IS NULL AND completed_at IS NOT NULL""",
        (rid, rid),
    ).fetchall()
    assert len(frames) == 1 + report.starts
    if options.encrypted:
        assert all(b"encr" in frame and b"invalid" not in frame for (frame,) in frames)
        with check.assertRaisesRegex(RuntimeError, "authentication failed"):
            app.replay(world, rid, key=bytes(32))


def check_crash(db):
    rid = ids["recovered"] = start(payment, "uncaught")
    child = subprocess.run(
        [sys.executable, "-I", "-X", "faulthandler", *sys.argv, "--interrupt"],
        check=False,
        timeout=30,
    )
    assert child.returncode == 25
    before = replay(rid)
    assert before.status == "running" and before.seq == 4
    assert describe(before.error) == expected
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET locked_at=now()-interval '6 minutes'
           FROM workflow.workflow_run_delivery_leases l WHERE l.owner_job_id=j.id
           AND l.run_id=%s AND j.locked_by LIKE 'sdk-rust:%%'""",
            (rid,),
        ).rowcount
        == 1
    )
    result = work()
    assert result.status == "failed" and not result.step_ids
    assert describe(result.error) == expected
    check_history(db, rid, "uncaught")


def check_join(db):
    calls.clear()
    rid = start(join, "collect")
    with check.assertRaisesRegex(OSError, "private database detail"):
        work()
    report = replay(rid)
    assert report.status == "running" and report.error is None
    [pending] = report.pending
    retry = pending["correlationId"]
    assert len(set(calls)) == 3 and retry in calls
    assert db.execute(
        """UPDATE graphile_worker._private_jobs j SET run_at=now()
           FROM graphile_worker._private_tasks t WHERE t.id=j.task_id AND t.identifier=%s
           RETURNING j.last_error""",
        (f"{world.job_prefix}{world.deployment_id}_flows",),
    ).fetchall() == [("SDK delivery failed",)]
    result = work()
    assert result.step_ids == (retry,) and len(calls) == 4
    assert result.output == replay(rid).output == [0, expected, 1]
    # A fail-fast join must commit both dispatched siblings even if their
    # results arrive after the rejection. Replay must not wake the root twice.
    for mode in ("catch", "uncaught"):
        rid = start(join, mode)
        result = work()
        if mode == "catch":
            assert result.status == "completed" and result.output == expected
        else:
            assert result.status == "failed" and describe(result.error) == expected
        assert replay(rid).status == result.status
        assert db.execute(
            """SELECT status, count(*) FROM workflow.workflow_steps WHERE run_id=%s
               GROUP BY status ORDER BY status::text""",
            (rid,),
        ).fetchall() == [("completed", 2), ("failed", 1)]


def main():
    if options.interrupt:
        work()
        raise AssertionError("expected process exit after step_failed")
    with psycopg.connect(world.url, autocommit=True) as db:
        for mode in ("catch", "uncaught", "workflow"):
            check_history(db, ids[mode], mode)
        assert calls == []
        ids["python"] = start(payment, "uncaught")
        result = work()
        assert result.status == "failed" and describe(result.error) == expected
        assert result.step_ids == tuple(calls) and len(calls) == 1
        check_history(db, ids["python"], "uncaught")
        ids["direct"] = start(payment, "workflow")
        result = work()
        assert result.status == "failed" and result.error.name == "TypeError"
        check_history(db, ids["direct"], "workflow")
        check_crash(db)
        check_join(db)
        assert work() is None
        ids["resume"] = start(payment, "catch")
        assert work(max_steps=1).status == "yielded"
        assert replay(ids["resume"]).seq == 4
        manifest.write_text(json.dumps(ids))
        typescript("finish")
        check_history(db, ids["resume"], "catch")
        assert work() is None
    print(
        json.dumps(
            {
                "guest": vm,
                "spec": spec,
                "encrypted": options.encrypted,
                "runs": 10,
                "failed": 6,
                "caught": 4,
                "recovered": 2,
            }
        )
    )


if __name__ == "__main__":
    main()
