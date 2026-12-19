"""Exercise overlapping bodies, durable joins and interrupted Postgres batches."""

import argparse
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from contextvars import ContextVar
from pathlib import Path
from threading import Barrier, Event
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
parser.add_argument("--interrupt", action="store_true")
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
            f"parallel-{mode}",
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
request_id = ContextVar("request_id")
calls = []
entered = [Event() for _ in range(5)]
release = [Event() for _ in range(5)]
all_claimed = Barrier(4)
scenario = "normal"


@app.step("step//./workflows/queue//increment", retries=1)
async def increment(value):
    assert request_id.get() == "delivery"
    identity = step_id()
    calls.append((value, identity))
    if options.interrupt:
        all_claimed.wait(timeout=15)
        # The parent kills this process after observing exactly one
        # committed result while the three other bodies remain open.
        if value != 2:
            assert release[value].wait(30)
    elif scenario == "overlap":
        entered[value].set()
        assert release[value].wait(30)
    elif scenario == "fail" and value == 1:
        raise OSError("one unavailable sibling")
    elif scenario == "dispatch" and value == 0 and step_attempt() == 1:
        raise RetryableError("retry the first queued step")
    elif scenario == "dispatch" and value == 1 and step_attempt() == 1:
        raise OSError("interrupted background body")
    await asyncio.sleep(0)
    assert step_id() == identity
    return value + 10


@app.workflow("workflow//./workflows/queue//orderedParallel")
async def ordered(count):
    return await asyncio.gather(*(increment(i) for i in range(count)))


@app.step("sync")
def sync_step(index):
    entered[index].set()
    assert release[index].wait(30)
    if options.encrypted:
        raise FatalError("cancelled during step execution")
    return step_id()


@app.workflow("cancel-group")
async def cancelled(count):
    return await asyncio.gather(*(sync_step(i) for i in range(count)))


def start(count):
    return app.start(
        world, ordered, count, runtime=vm, spec_version=spec, key_for_run=key
    )


def work(**kwargs):
    token = request_id.set("delivery")
    try:
        return app.work_once(world, key_for_run=key, **kwargs)
    finally:
        request_id.reset(token)


def replay(run_id):
    return app.replay(world, run_id, key=key(run_id))


def events(db, run_id, kind):
    return [
        r[0]
        for r in db.execute(
            "SELECT correlation_id FROM workflow.workflow_events WHERE run_id=%s AND type=%s ORDER BY id",
            (run_id, kind),
        )
    ]


def await_completion(listener, db, run_id, count):
    # LISTEN is a signal; the log is the authority. Use a separate
    # connection for reading it so no notifications are consumed by SQL.
    with closing(listener.notifies(timeout=15)) as notices:
        for notice in notices:
            if notice.payload == run_id:
                done = events(db, run_id, "step_completed")
                if len(done) >= count:
                    return done
    raise AssertionError("step did not commit while siblings were blocked")


def check_overlap(db, listener):
    global scenario
    rid = ids["fromTs"]
    scenario = "overlap"
    with ThreadPoolExecutor(max_workers=1) as pool:
        delivery = pool.submit(work, max_concurrency=3)
        try:
            assert all(gate.wait(15) for gate in entered[:3])
            assert not any(gate.is_set() for gate in entered[3:])
            starts = events(db, rid, "step_started")
            assert len(starts) == 3 and not events(db, rid, "step_completed")
            assert work() is None
            order = [2, 0, 1, 4, 3]
            for count, index in enumerate(order, 1):
                if count == 4:
                    assert all(gate.wait(15) for gate in entered[3:])
                    starts = events(db, rid, "step_started")
                    assert len(starts) == 5
                release[index].set()
                committed = await_completion(listener, db, rid, count)
                assert committed == [starts[i] for i in order[:count]]
        finally:
            for gate in release:
                gate.set()
    result = delivery.result()
    scenario = "normal"
    assert result.step_ids == tuple(starts)
    assert result.output == [10, 11, 12, 13, 14]
    assert sorted(calls) == list(enumerate(starts))
    assert replay(rid).output == result.output


def check_interrupted_group(db, listener):
    rid = ids["crash"] = start(4)
    child = subprocess.Popen(
        [sys.executable, "-I", "-X", "faulthandler", *sys.argv, "--interrupt"]
    )
    try:
        done = await_completion(listener, db, rid, 1)
        starts = events(db, rid, "step_started")
        assert len(starts) == 4 and done == [starts[2]]
    finally:
        child.kill()
        child.wait(timeout=10)
    assert len(replay(rid).pending) == 3 and work() is None
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET locked_at=now()-interval '6 minutes'
           FROM workflow.workflow_run_delivery_leases l
           WHERE l.owner_job_id=j.id AND l.run_id=%s AND j.locked_by LIKE 'sdk-rust:%%'""",
            (rid,),
        ).rowcount
        == 1
    )
    # A narrower redelivery must carry ownership across its step limit.
    calls.clear()
    first = work(max_steps=1)
    assert first.status == "yielded" and first.step_ids == (starts[0],)
    rest = work(max_concurrency=2)
    assert rest.output == [10, 11, 12, 13] and rest.step_ids == (starts[1], starts[3])
    assert sorted(calls) == [(i, starts[i]) for i in (0, 1, 3)]
    assert replay(rid).starts == 7


def check_partial_failure(db):
    global scenario
    rid = ids["partial"] = start(3)
    scenario = "fail"
    with check.assertRaisesRegex(OSError, "unavailable sibling"):
        work()
    scenario = "normal"
    starts = events(db, rid, "step_started")
    assert set(events(db, rid, "step_completed")) == {starts[0], starts[2]}
    assert [op["correlationId"] for op in replay(rid).pending] == [starts[1]]
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET run_at=now()
           FROM graphile_worker._private_tasks t WHERE t.id=j.task_id AND t.identifier=%s
           AND j.last_error='SDK delivery failed'""",
            (f"{world.job_prefix}{world.deployment_id}_flows",),
        ).rowcount
        == 1
    )
    calls.clear()
    assert work(max_concurrency=1).output == [10, 11, 12]
    assert calls == [(1, starts[1])]


def check_cancellation(db):
    for gate in entered + release:
        gate.clear()
    rid = ids["cancelled"] = app.start(
        world, cancelled, 3, runtime=vm, spec_version=spec, key_for_run=key
    )
    manifest.write_text(json.dumps(ids))
    with ThreadPoolExecutor(max_workers=1) as pool:
        delivery = pool.submit(work, max_concurrency=3)
        try:
            assert all(gate.wait(15) for gate in entered[:3])
            typescript("cancel")
        finally:
            for gate in release:
                gate.set()
        with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
            delivery.result(timeout=15)
    assert len(events(db, rid, "step_started")) == 3
    assert events(db, rid, "step_completed") == []
    assert events(db, rid, "step_failed") == []
    assert replay(rid).status == "cancelled"
    # The cancellation wake and the former owner's delayed retry must
    # both be harmless and cannot obscure later messages in this test.
    db.execute(
        """UPDATE graphile_worker._private_jobs j SET run_at=now()
           FROM graphile_worker._private_tasks t WHERE j.task_id=t.id AND t.identifier=%s""",
        (f"{world.job_prefix}{world.deployment_id}_flows",),
    )
    assert [work().status, work().status, work()] == ["ignored", "ignored", None]


def check_dispatched(db):
    global scenario
    scenario = "dispatch"
    calls.clear()
    typescript("dispatch")
    rid = ids["background"] = json.loads(manifest.read_text())["background"]
    task = f"{world.job_prefix}{world.deployment_id}_flows"

    def jobs():
        return [
            (jid, body, json.loads(base64.b64decode(body["data"])))
            for jid, body in db.execute(
                """SELECT j.id,j.payload FROM graphile_worker._private_jobs j
            JOIN graphile_worker._private_tasks t ON j.task_id=t.id
            WHERE t.identifier=%s ORDER BY j.id""",
                (task,),
            )
        ]

    def replace_job(jid, wrapper, payload):
        encoded = base64.b64encode(json.dumps(payload).encode()).decode()
        db.execute(
            "UPDATE graphile_worker._private_jobs SET payload=%s,run_at=now()-interval '1 second' WHERE id=%s",
            (json.dumps({**wrapper, "data": encoded}), jid),
        )

    rows = jobs()
    assert len(rows) == 4 and rows[0][2]["runId"] == rid
    creations = events(db, rid, "step_created")
    assert {msg["stepId"] for _, _, msg in rows[1:]} == set(creations)
    # Simulate a process dying between step_created and the first send.
    missing = rows[-1]
    db.execute("DELETE FROM graphile_worker._private_jobs WHERE id=%s", (missing[0],))
    assert work().status == "dispatched" and not calls
    repaired = jobs()
    assert len(repaired) == 3 and repaired[-1][2]["stepResent"]
    assert repaired[-1][1]["idempotencyKey"] == missing[1]["idempotencyKey"]
    assert repaired[-1][2]["stepCreatedEventId"] == missing[2]["stepCreatedEventId"]
    # A valid key with a displaced creation still cannot authorize a body.
    jid, wrapper, payload = repaired[0]
    replace_job(
        jid,
        wrapper,
        {**payload, "stepCreatedEventId": "evnt_00000000000000000000000002"},
    )
    with check.assertRaisesRegex(RuntimeError, "background step creation"):
        work()
    assert not calls and replay(rid).seq == 5
    # A separate creation can also explicitly reserve execution for its
    # inline owner. A queued copy cannot claim that body.
    creation = payload["stepCreatedEventId"]
    [(original,)] = db.execute(
        "SELECT payload_cbor FROM workflow.workflow_events WHERE run_id=%s AND id=%s",
        (rid, creation),
    ).fetchall()
    change = (
        "UPDATE workflow.workflow_events SET payload_cbor=%s WHERE run_id=%s AND id=%s"
    )
    db.execute(
        change, (cbor2.dumps({**cbor2.loads(original), "inline": True}), rid, creation)
    )
    try:
        replace_job(jid, wrapper, payload)
        with check.assertRaisesRegex(RuntimeError, "no committed background creation"):
            work()
        assert not calls
    finally:
        db.execute(change, (original, rid, creation))
    replace_job(jid, wrapper, {**payload, "stepInput": {"input": "bad copy"}})
    statuses = []
    interrupted = None
    for _ in range(12):
        try:
            result = work()
        except OSError as error:
            assert str(error) == "interrupted background body" and interrupted is None
            [(interrupted, _, _)] = [
                job for job in jobs() if job[2].get("stepId") == creations[1]
            ]
            db.execute(
                "UPDATE graphile_worker._private_jobs SET run_at=now()+interval '1 day' WHERE id=%s",
                (interrupted,),
            )
            continue
        if result is None:
            if interrupted is not None and "restarted" not in statuses:
                # Drain the wakes while that claim is still running. They
                # may neither adopt the step nor replace the holder's job.
                [(remaining, _, _)] = jobs()
                assert remaining == interrupted
                db.execute(
                    "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s",
                    (interrupted,),
                )
                statuses.append("restarted")
                continue
            break
        statuses.append(result.status)
        if result.status == "completed":
            assert result.output == [10, 11, 12]
    assert statuses.count("stepped") == 3 and statuses.count("completed") == 1
    assert (
        "retrying" in statuses
        and "dispatched" in statuses
        and "restarted" in statuses
        and not jobs()
    )
    assert sorted(calls) == sorted(
        [
            (0, creations[0]),
            (0, creations[0]),
            (1, creations[1]),
            (1, creations[1]),
            (2, creations[2]),
        ]
    )
    assert replay(rid).output == [10, 11, 12]
    assert db.execute(
        "SELECT seq_in_band FROM workflow.workflow_event_slots WHERE run_id=%s", (rid,)
    ).fetchone() == (6,)
    assert sorted(
        db.execute(
            """SELECT attempt FROM workflow.workflow_steps
        WHERE run_id=%s AND status='completed' AND started_at IS NOT NULL""",
            (rid,),
        ).fetchall()
    ) == [(1,), (2,), (2,)]
    scenario = "normal"


def main():
    if options.interrupt:
        work()
        raise AssertionError("expected process termination")
    with (
        psycopg.connect(world.url, autocommit=True) as db,
        psycopg.connect(world.url, autocommit=True) as listener,
    ):
        listener.execute("LISTEN workflow_run_events")
        check_overlap(db, listener)
        check_interrupted_group(db, listener)
        check_partial_failure(db)
        check_cancellation(db)
        check_dispatched(db)
        ids["yielded"] = start(3)
        result = work(max_steps=2)
        assert result.status == "yielded" and len(result.step_ids) == 2
        assert replay(ids["yielded"]).seq == 6
        manifest.write_text(json.dumps(ids))
        typescript("finish")
        assert replay(ids["yielded"]).output == [10, 11, 3]
        assert work() is None
    print(
        json.dumps(
            {
                "guest": vm,
                "spec": spec,
                "encrypted": options.encrypted,
                "runs": 6,
                "background_steps": 3,
                "repaired_steps": 1,
                "verified_width": 3,
                "recovered_claims": 4,
                "crossings": 3,
                "cancelled": 1,
            }
        )
    )


if __name__ == "__main__":
    main()
