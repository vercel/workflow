"""Verify promoted step messages, deadlines and recovery with the shipping SDK."""

import argparse
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
from dataclasses import replace
from pathlib import Path
from unittest import TestCase

import cbor2
import psycopg
from workflow_sdk import (
    FatalError,
    PostgresWorld,
    RetryableError,
    WorkflowApp,
    step_attempt,
    step_id,
)

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path)
parser.add_argument("--encrypted", action="store_true")
parser.add_argument("--crash", action="store_true")
options = parser.parse_args()
vm = os.environ["WORKFLOW_VM"]
spec = int(os.environ["WORKFLOW_SPEC_VERSION"])
manifest = options.directory / "queue.json"
check = TestCase()


def typescript(mode):
    subprocess.run(
        [
            "node",
            ROOT / "crates/bench/postgres-worker.mjs",
            f"retries-{mode}",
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


if not options.crash:
    typescript("start")
ids = json.loads(manifest.read_text())
world = PostgresWorld(
    os.environ["WORKFLOW_TEST_POSTGRES_URL"], ids["jobPrefix"], ids["deploymentId"]
)
task = f"{world.job_prefix}{world.deployment_id}_flows"
app = WorkflowApp()
calls = []
guests = []
blocker = None


@app.step("step//./workflows/index//flakyStep", retries=2)
async def flaky(label):
    attempt = step_attempt()
    calls.append((label, step_id(), attempt))
    if options.crash:
        os._exit(26)
    if label == "rollback" and attempt == 1:
        # Hold this step's actual Graphile key in an uncommitted insert.
        # Promotion must roll back the event, entity and in-band counter.
        blocker.execute(
            "SELECT graphile_worker.add_job(identifier=>%s,job_key=>%s)",
            (task, f"{step_id()}:03a838b0"),
        )
    if label == "sibling":
        return label
    if label == "fatal":
        raise FatalError("permanent")
    if attempt < 3 or label == "exhausted":
        raise RetryableError(f"{label} failed on attempt {attempt}")
    return f"{label}:ok-on-attempt-{attempt}"


@app.workflow("workflow//./workflows/index//retryingWorkflow")
async def retrying(label):
    guests.append(label)
    return await flaky(label)


@app.step("later", retries=1, delay_ms=60_000)
def later():
    calls.append(("later", step_id(), step_attempt()))
    raise RetryableError("private temporary error")


@app.workflow("delayed")
async def delayed():
    return await later()


@app.workflow("join")
async def join():
    return await asyncio.gather(flaky("parallel"), flaky("sibling"))


def start(fn, *args):
    return app.start(world, fn, *args, runtime=vm, spec_version=spec, key_for_run=key)


def work(**kwargs):
    return app.work_once(world, key_for_run=key, **kwargs)


def replay(rid, through=None):
    return app.replay(world, rid, through=through, key=key(rid))


def job(db, rid):
    [(job_id, job_key, payload, at)] = db.execute(
        """SELECT j.id,j.key,j.payload,floor(extract(epoch from j.run_at)*1000)::bigint
           FROM graphile_worker._private_jobs j JOIN graphile_worker._private_tasks t
           ON j.task_id=t.id WHERE t.identifier=%s AND j.locked_by IS NULL""",
        (task,),
    ).fetchall()
    body = json.loads(base64.b64decode(payload["data"]))
    assert body["runId"] == rid and body["stepAttempt"] == 2
    assert job_key == payload["idempotencyKey"] and job_key.startswith(
        body["stepId"] + ":"
    )
    assert "failed on attempt" not in str(body) and "private" not in str(body)
    return job_id, payload["messageId"], body["stepId"], at


def check_typescript(db):
    rid = ids["fromTs"]
    jid, message, step, at = job(db, rid)
    before = replay(rid)
    assert before.seq == 4 and before.retries == 1
    assert before.pending[0]["retryAfter"] <= at
    # Wait for the committed Graphile deadline outside the workflow.
    time.sleep(max(0, at / 1000 - time.time() + 0.01))
    guests.clear()
    second = work()
    assert second.status == "retrying" and second.step_ids == (step,)
    assert job(db, rid) == (jid, message, step, second.wake_at_ms)
    third = work()
    assert third.status == "stepped" and third.step_ids == (step,)
    assert calls == [("typescript", step, 2), ("typescript", step, 3)]
    assert not guests, "a step message ran the workflow"
    assert work().output == "typescript:ok-on-attempt-3"
    assert replay(rid).activations == [2, 8]
    assert db.execute(
        "SELECT seq_in_band FROM workflow.workflow_event_slots WHERE run_id=%s", (rid,)
    ).fetchone() == (5,)


def check_deadline(db):
    rid = ids["cancelled"] = start(delayed)
    started = work(max_steps=1)
    assert started.status == "yielded"
    [identity] = started.step_ids
    # Simulate a lost send before an orchestration redelivery. A re-send
    # repairs the missing key, without invoking the body a second time.
    assert (
        db.execute(
            "DELETE FROM graphile_worker._private_jobs WHERE key LIKE %s",
            (identity + ":%",),
        ).rowcount
        == 1
    )
    first = work()
    assert first.status == "retrying" and not first.step_ids
    jid, message, step, due = job(db, rid)
    assert first.wake_at_ms == due and step == identity
    assert db.execute(
        """SELECT status,attempt,(extract(epoch from retry_after)*1000)::bigint,
           error_cbor IS NOT NULL FROM workflow.workflow_steps WHERE run_id=%s""",
        (rid,),
    ).fetchone() == ("pending", 1, due, True)
    db.execute(
        "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s", (jid,)
    )
    early = work()
    assert early.status == "retrying" and not early.step_ids and early.wake_at_ms == due
    assert job(db, rid) == (jid, message, step, due) and replay(rid).seq == 4
    manifest.write_text(json.dumps(ids))
    typescript("cancel")
    db.execute(
        "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s", (jid,)
    )
    assert [work().status, work().status, work()] == ["ignored", "ignored", None]
    assert replay(rid).status == "cancelled"
    assert [c for c in calls if c[0] == "later"] == [("later", step, 1)]


def check_exhaustion():
    rid = ids["exhausted"] = start(retrying, "exhausted")
    first, second, last = work(), work(), work()
    assert [first.status, second.status, last.status] == [
        "retrying",
        "retrying",
        "stepped",
    ]
    assert first.step_ids == second.step_ids == last.step_ids
    result = work()
    assert result.status == "failed" and isinstance(result.error, FatalError)
    assert isinstance(result.error.__cause__, RetryableError)
    assert "failed after 2 retries" in result.error.message
    report = replay(rid)
    assert (report.starts, report.retries, report.activations) == (3, 2, [2, 8])
    assert (
        report.error.__cause__.retry_after_ms == result.error.__cause__.retry_after_ms
    )
    assert replay(rid, 7).error is None and replay(rid, 8).status == "running"
    rid = start(retrying, "fatal")
    assert work().status == "failed" and replay(rid).retries == 0
    assert work() is None


def check_rollback(db):
    global blocker
    rid = start(retrying, "rollback")
    separator = "&" if "?" in world.url else "?"
    impatient = replace(
        world, url=world.url + separator + "options=-c%20lock_timeout%3D500ms"
    )
    with (
        db.transaction(force_rollback=True),
        check.assertRaisesRegex(RuntimeError, "lock timeout"),
    ):
        blocker = db
        app.work_once(impatient, key_for_run=key)
    blocker = None
    assert replay(rid).seq == 3
    assert db.execute(
        """SELECT status,attempt,retry_after,error_cbor,seq_in_band FROM workflow.workflow_steps s
           JOIN workflow.workflow_event_slots USING (run_id) WHERE s.run_id=%s""",
        (rid,),
    ).fetchone() == ("running", 1, None, None, 3)
    assert db.execute(
        """UPDATE graphile_worker._private_jobs j SET run_at=now()
        FROM graphile_worker._private_tasks t WHERE j.task_id=t.id AND t.identifier=%s
        RETURNING j.last_error""",
        (task,),
    ).fetchall() == [("SDK delivery failed",)]
    assert work().status == "retrying" and work().status == "stepped"
    assert work().output == "rollback:ok-on-attempt-3"
    assert replay(rid).retries == 1


def check_crash(db, final):
    rid = start(retrying, "crash")
    first = work()
    if final:
        assert work().status == "retrying"
    child = subprocess.run(
        [sys.executable, "-I", "-X", "faulthandler", *sys.argv, "--crash"],
        timeout=30,
        check=False,
    )
    assert (
        child.returncode == 26
        and replay(rid).starts == 2 + int(final)
        and work() is None
    )
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET locked_at=now()-interval '6 minutes'
           FROM workflow.workflow_run_delivery_leases l WHERE l.owner_job_id=j.id
           AND l.run_id=%s AND j.locked_by LIKE 'sdk-rust:%%'""",
            (rid,),
        ).rowcount
        == 1
    )
    recovered = work()
    if final:
        assert recovered.status == "stepped" and not recovered.step_ids
        # A refused fourth attempt has no start. The entity and event
        # retain the same distinct counters as the shipping step handler.
        [(started, data, wake)] = db.execute(
            """SELECT s.attempt,e.payload_cbor,r.wake_pending FROM workflow.workflow_events e
               JOIN workflow.workflow_steps s ON e.run_id=s.run_id AND e.correlation_id=s.step_id
               JOIN workflow.workflow_runs r ON e.run_id=r.id
               WHERE e.run_id=%s AND e.type='step_failed'""",
            (rid,),
        ).fetchall()
        assert (started, cbor2.loads(data)["attempt"], wake) == (3, 4, True)
        failed = work()
        assert failed.status == "failed" and "attempt 3 recorded no result" in str(
            failed.error
        )
        assert replay(rid).starts == 3
        return
    assert recovered.status == "stepped" and recovered.step_ids == first.step_ids
    assert work().output == "crash:ok-on-attempt-3"
    assert replay(rid).retries == 1


def main():
    if options.crash:
        work()
        raise AssertionError("expected an interrupted retry")
    with psycopg.connect(world.url, autocommit=True) as db:
        check_typescript(db)
        check_deadline(db)
        check_exhaustion()
        check_rollback(db)
        check_crash(db, False)
        check_crash(db, True)
        rid = start(join)
        first = work()
        assert first.status == "retrying" and len(first.step_ids) == 2
        assert work().status == "retrying" and work().status == "stepped"
        assert work().output == ["parallel:ok-on-attempt-3", "sibling"]
        assert replay(rid).starts == 4
        assert [c[2] for c in calls if c[0] == "sibling"] == [1]
        rid = ids["fromPython"] = start(retrying, "python")
        assert work().status == "retrying"
        _, ids["messageId"], _, _ = job(db, rid)
        manifest.write_text(json.dumps(ids))
        typescript("finish")
        assert replay(rid).output == "python:ok-on-attempt-3"
        assert work() is None
    with check.assertRaisesRegex(RuntimeError, "executing step"):
        step_attempt()
    print(
        json.dumps(
            {
                "guest": vm,
                "spec": spec,
                "encrypted": options.encrypted,
                "runs": 9,
                "crossings": 2,
                "early": 1,
                "cancelled": 1,
                "exhausted": 2,
                "recovered": 2,
                "repaired": 1,
                "rollbacks": 1,
            }
        )
    )


if __name__ == "__main__":
    main()
