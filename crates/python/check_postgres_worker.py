"""Round-trip production SDK jobs between the installed wheel and Graphile."""

import argparse
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from unittest import TestCase
from unittest.mock import patch

import psycopg
from workflow_sdk import (
    FatalError,
    PostgresWorld,
    WorkflowApp,
    hook,
    now_ms,
    sleep,
    step_id,
)

ROOT = Path(__file__).resolve().parents[2]
check = TestCase()
parser = argparse.ArgumentParser()
parser.add_argument("directory", type=Path)
parser.add_argument("--encrypted", action="store_true")
parser.add_argument("--crash", action="store_true")
options = parser.parse_args()
manifest = options.directory / "queue.json"
vm = os.environ["WORKFLOW_VM"]
spec = int(os.environ["WORKFLOW_SPEC_VERSION"])


def typescript(mode):
    subprocess.run(
        [
            "node",
            ROOT / "crates/bench/postgres-worker.mjs",
            mode,
            options.directory,
            *(["--encrypted"] if options.encrypted else []),
        ],
        check=True,
        timeout=80,
        stdout=sys.stderr,
    )


def key(run_id):
    assert run_id.startswith("wrun_")
    if options.encrypted:
        return hashlib.sha256(f"fixture:{run_id}".encode()).digest()
    return None


if not options.crash:
    typescript("start")
ids = json.loads(manifest.read_text())
world = PostgresWorld(
    os.environ["WORKFLOW_TEST_POSTGRES_URL"], ids["jobPrefix"], ids["deploymentId"]
)
app = WorkflowApp()
calls = []
initializations = []
gates = []


@app.step("step//./workflows/queue//increment")
def increment(value):
    calls.append(step_id())
    if options.crash:
        os._exit(24)
    if gates:
        entered, resume, reject = gates.pop(0)
        entered.set()
        assert resume.wait(30)
        if reject:
            raise FatalError("stale rejection")
    return value + 10


@app.workflow("workflow//./workflows/queue//sequence")
async def sequence(count, timer):
    initializations.append(count)
    n = 0
    for _ in range(count):
        n = await increment(n)
    if timer:
        await sleep(1000)
        n = await increment(n)
    return n


@app.workflow("timer-chain")
async def chain(delay):
    await sleep(delay)
    await sleep(0)
    return now_ms()


@app.workflow("workflow//./workflows/queue//mixedJoin")
async def mixed(long_ms, short_ms):
    initializations.append("mixed")
    _, left, _, right = await asyncio.gather(
        sleep(long_ms), increment(1), sleep(short_ms), increment(2)
    )
    return [left, right]


@app.workflow("workflow//./workflows/index//blockedOnHookWorkflow")
async def approve(document):
    decision = await hook(f"approval:{document}")
    return decision["approved"]


@app.workflow("approval-join")
async def approval_join(prefix, with_timer):
    initializations.append("approval-join")
    group = [hook(f"left:{prefix}"), increment(1), hook(f"right:{prefix}")]
    if with_timer:
        group.extend([increment(2), sleep(0)])
    values = await asyncio.gather(*group)
    return values[:4]


def check_hook_joins(db):
    prefix = ids["jobPrefix"]
    tokens = (f"left:{prefix}", f"right:{prefix}")
    calls.clear()
    rid = ids["joined"] = start(approval_join, prefix, False)
    first = work(max_steps=1)
    assert first.status == "yielded" and first.pending_hooks == tokens
    parked = work()
    assert (
        parked.status == "waiting"
        and parked.waiting_for == tokens[0]
        and parked.pending_hooks == tokens
    )
    typescript("join-right")
    partial = work()
    assert partial.status == "waiting" and partial.pending_hooks == tokens[:1]
    typescript("join-left")
    done = work()
    assert done.output == [1, 11, 2] and not done.pending_hooks and len(calls) == 1
    assert replay(rid).output == done.output and work() is None

    # Both hooks must exist before the step callback. Resume them while
    # it is blocked, so its result lands two positions beyond prediction.
    rid = ids["overlap"] = start(approval_join, prefix, True)
    calls.clear()
    initializations.clear()
    entered, release = Event(), Event()
    gates.append((entered, release, False))
    with ThreadPoolExecutor(max_workers=1) as pool:
        delivery = pool.submit(work, max_concurrency=1)
        try:
            assert entered.wait(15)
            assert db.execute(
                "SELECT count(*) FROM workflow.workflow_hooks WHERE run_id=%s", (rid,)
            ).fetchone() == (2,)
            typescript("join-both")
        finally:
            release.set()
        parked = delivery.result(timeout=20)
    assert parked.status == "sleeping" and not parked.pending_hooks
    assert initializations == ["approval-join"] and len(parked.step_ids) == 2
    assert work().output == [1, 11, 2, 12]
    assert len(set(calls)) == len(calls) == 2
    report = replay(rid)
    assert report.seq == 13 and report.output == [1, 11, 2, 12]
    assert db.execute(
        "SELECT seq_in_band FROM workflow.workflow_event_slots WHERE run_id=%s", (rid,)
    ).fetchone() == (11,)
    events = db.execute(
        "SELECT type,correlation_id FROM workflow.workflow_events WHERE run_id=%s ORDER BY id",
        (rid,),
    ).fetchall()
    assert events[6:8] == [
        ("hook_received", events[3][1]),
        ("hook_received", events[2][1]),
    ]
    assert events[8][0] == "step_completed"
    # Resume wakes that did not coalesce are terminal duplicates.
    for _ in range(3):
        job = work()
        if job is None:
            break
        assert job.status == "ignored" and job.run_id == rid
    else:
        raise AssertionError("hook wakes did not drain")


def start(workflow, *args, target=world):
    return app.start(
        target, workflow, *args, runtime=vm, spec_version=spec, key_for_run=key
    )


def work(target=world, **kwargs):
    return app.work_once(target, key_for_run=key, **kwargs)


def replay(run_id):
    return app.replay(world, run_id, key=key(run_id))


def age(db, run_id):
    # Advance just this job's database clock across the stale window.
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET locked_at=now()-interval '6 minutes'
           FROM workflow.workflow_run_delivery_leases l
           WHERE l.owner_job_id=j.id AND l.run_id=%s AND j.locked_by LIKE 'sdk-rust:%%'""",
            (run_id,),
        ).rowcount
        == 1
    )


def short_timeout():
    separator = "&" if "?" in world.url else "?"
    return replace(
        world, url=world.url + separator + "options=-c%20lock_timeout%3D500ms"
    )


def check_sender(db, rid, token):
    # No workflow registration or run-key resolver in the sender process.
    sender = WorkflowApp()
    for other in (
        replace(world, deployment_id="other"),
        replace(world, job_prefix="other_"),
        replace(world, namespace="other"),
    ):
        with check.assertRaises(RuntimeError):
            sender.prepare_resume(other, token, True)
    value = {"approved": True}
    prepared = sender.prepare_resume(short_timeout(), token, value)
    assert prepared.run_id == rid and token not in repr(prepared)
    value["approved"] = False
    conflict = sender.prepare_resume(world, token, value)
    assert conflict.resume_id == prepared.resume_id
    with db.transaction(), check.assertRaisesRegex(RuntimeError, "lock timeout"):
        db.execute("LOCK TABLE graphile_worker._private_tasks IN ACCESS EXCLUSIVE MODE")
        prepared.send()
    assert replay(rid).seq == 3
    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = [pool.submit(prepared.send) for _ in range(2)]
        assert [f.result() for f in receipts] == [f"evnt_{4:026}"] * 2
    with check.assertRaisesRegex(RuntimeError, "different submission"):
        conflict.send()
    assert db.execute(
        """SELECT s.seq_in_band,e.resume_id,e.id FROM workflow.workflow_events e
           JOIN workflow.workflow_event_slots s USING(run_id)
           WHERE e.run_id=%s AND type='hook_received'""",
        (rid,),
    ).fetchall() == [(3, prepared.resume_id, f"evnt_{4:026}")]
    jobs = db.execute(
        """SELECT j.payload FROM graphile_worker._private_jobs j
           JOIN graphile_worker._private_tasks t ON j.task_id=t.id WHERE t.identifier=%s""",
        (f"{world.job_prefix}{world.deployment_id}_flows",),
    ).fetchall()
    wakes = [json.loads(base64.b64decode(job["data"])) for (job,) in jobs]
    assert [wake for wake in wakes if wake["runId"] == rid] == [
        {"runId": rid, "runSpecVersion": spec, "wakeEventId": f"evnt_{4:026}"}
    ]
    return prepared


def check_admission(db):
    with db.transaction():
        db.execute("LOCK TABLE graphile_worker._private_jobs IN SHARE MODE")
        with check.assertRaisesRegex(RuntimeError, "lock timeout"):
            start(sequence, 1, False, target=short_timeout())
    assert db.execute(
        "SELECT count(*) FROM workflow.workflow_runs WHERE app_prefix=%s",
        (world.job_prefix,),
    ).fetchone() == (1,)
    assert work(replace(world, deployment_id="other")) is None
    assert work(replace(world, namespace="other")) is None
    assert WorkflowApp().work_once(world) is None
    assert replay(ids["fromTs"]).status == "pending"
    result = work()
    assert result.run_id == ids["fromTs"] and result.output == 30
    assert result.step_ids == tuple(calls) and len(set(calls)) == 3
    assert initializations == [3], "retained worker replayed its own prefix"
    assert work() is None


def check_crash(db):
    rid = ids["crash"] = start(sequence, 1, False)
    child = subprocess.run(
        [sys.executable, "-I", *sys.argv, "--crash"], check=False, timeout=30
    )
    assert child.returncode == 24
    pending = replay(rid)
    assert pending.seq == 3 and pending.starts == 1 and work() is None
    age(db, rid)
    recovered = work()
    assert recovered.step_ids == (pending.pending[0]["correlationId"],)
    assert recovered.output == 10 and replay(rid).starts == 2


def check_fence(db):
    rid = ids["stolen"] = start(sequence, 1, False)
    entered, resume, reclaimed, finish = Event(), Event(), Event(), Event()
    gates.extend([(entered, resume, options.encrypted), (reclaimed, finish, False)])
    with ThreadPoolExecutor(max_workers=2) as pool:
        former = pool.submit(work)
        try:
            assert entered.wait(15)
            # A live holder excludes a competing worker. Simulate loss of
            # renewal, then let a successor actually reclaim the same job.
            assert work() is None
            age(db, rid)
            successor = pool.submit(work)
            assert reclaimed.wait(15)
            # Both workers refer to the same Graphile job ID. The old
            # holder must not acknowledge it or overwrite the new claim.
            resume.set()
            with check.assertRaisesRegex(
                RuntimeError, "lost Postgres job or run lease"
            ):
                former.result(timeout=10)
            assert replay(rid).seq == 4
            assert work() is None
            # Model a concurrent SDK runner leaving both kinds of messages
            # on the owner's lease. Release must publish both or neither.
            assert (
                db.execute(
                    """UPDATE workflow.workflow_run_delivery_leases AS l
                   SET wake=jsonb_build_object('task',t.identifier,'payload',j.payload,'jobKey','wake:' || l.run_id),
                       deferred=jsonb_build_array(jsonb_build_object('task',t.identifier,'payload',j.payload,'jobKey','deferred:' || l.run_id))
                   FROM graphile_worker._private_jobs j JOIN graphile_worker._private_tasks t ON t.id=j.task_id
                   WHERE l.run_id=%s AND l.owner_job_id=j.id AND j.locked_by IS NOT NULL""",
                    (rid,),
                ).rowcount
                == 1
            )
        finally:
            resume.set()
            finish.set()
        recovered = successor.result()
        assert recovered.run_id == rid and recovered.output == 10
        assert calls[-2] == calls[-1] == recovered.step_ids[0]
    assert [work().status, work().status, work()] == ["ignored", "ignored", None]
    report = replay(rid)
    assert report.seq == 6 and report.starts == 2 and report.output == 10


def check_retry(db):
    # A failed key lookup happens before the first lifecycle write. Keep
    # the job available with backoff, without persisting exception text.
    target = replace(world, namespace="billing")
    rid = start(sequence, 1, False, target=target)
    assert work() is None

    def unavailable(_):
        raise LookupError("private resolver detail")

    with check.assertRaisesRegex(LookupError, "private resolver detail"):
        app.work_once(target, key_for_run=unavailable)
    assert replay(rid).status == "pending"
    row = db.execute(
        """UPDATE graphile_worker._private_jobs j SET run_at=now()
           FROM graphile_worker._private_tasks t WHERE j.task_id=t.id
           AND t.identifier=%s AND j.run_at>now() AND j.locked_by IS NULL
           RETURNING j.last_error,j.attempts""",
        (f"{world.job_prefix}{world.deployment_id}_flows",),
    ).fetchone()
    assert row == ("SDK delivery failed", 1)
    assert work(target).output == 10


def check_guide():
    page = ROOT / "docs/content/core/postgres-worker.mdx"
    blocks = page.read_text().split('```python filename="worker.py"\n')[1:]
    assert len(blocks) == 8
    code = "\n".join(block.split("```")[0] for block in blocks)
    # Finish the example on its real queued deadline, outside the guest.
    code += """
import time
time.sleep(max(0, parked.wake_at_ms / 1000 - time.time()))
assert app.work_once(world).output == "ready"
assert app.replay(world,review_id).output==42
"""
    output = subprocess.check_output(
        [sys.executable, "-I", "-"],
        input=code,
        text=True,
        timeout=45,
        env={
            **os.environ,
            "WORKFLOW_POSTGRES_URL": os.environ["WORKFLOW_TEST_POSTGRES_URL"],
        },
    )
    first, second, result, doubled = output.splitlines()
    assert first.startswith("Executing step_") and second.startswith("Executing step_")
    assert first != second and result == "Result 42"
    assert doubled == "Doubled [8, 2, 14]"


def timer_job(db, run_id):
    """Read the durable envelope independently of the SDK and its clock."""
    rows = db.execute(
        """SELECT j.id,j.key,j.payload,floor(extract(epoch FROM j.run_at)*1000)::bigint,
                  floor(extract(epoch FROM w.resume_at)*1000)::bigint
           FROM workflow.workflow_waits w
           JOIN graphile_worker._private_jobs j ON starts_with(j.key,
             'wait:' || substring(w.wait_id FROM length(w.run_id)+2) || ':')
           WHERE w.run_id=%s AND w.status='waiting'""",
        (run_id,),
    ).fetchall()
    assert len(rows) == 1, rows
    job, identity, payload, hop_at, due = rows[0]
    body = json.loads(base64.b64decode(payload["data"]))
    assert body["runId"] == run_id
    continuation = body["waitContinuation"]
    cid = continuation["correlationId"]
    assert payload["idempotencyKey"] == identity
    assert identity.startswith(f"wait:{cid}:{due}:")
    return job, identity, payload["messageId"], continuation, hop_at, due


def check_timer_rollback(db):
    rid = start(chain, 0)

    def block_queue(run_id):
        # The claim has committed. Block Graphile's task lookup during
        # wait creation, after both the event and wait row were prepared.
        db.execute("LOCK TABLE graphile_worker._private_tasks IN ACCESS EXCLUSIVE MODE")
        return key(run_id)

    with db.transaction(), check.assertRaisesRegex(RuntimeError, "lock timeout"):
        app.work_once(short_timeout(), key_for_run=block_queue)
    assert replay(rid).seq == 2
    assert db.execute(
        """SELECT seq_in_band,(SELECT count(*) FROM workflow.workflow_waits WHERE run_id=s.run_id)
           FROM workflow.workflow_event_slots s WHERE run_id=%s""",
        (rid,),
    ).fetchone() == (2, 0)
    assert (
        db.execute(
            """UPDATE graphile_worker._private_jobs j SET run_at=now()
           FROM graphile_worker._private_tasks t WHERE t.id=j.task_id AND t.identifier=%s
           AND j.last_error='SDK delivery failed'""",
            (f"{world.job_prefix}{world.deployment_id}_flows",),
        ).rowcount
        == 1
    )
    first, second, done = work(), work(), work()
    assert first.status == second.status == "sleeping"
    assert (
        done.status == "completed"
        and done.output >= second.wake_at_ms >= first.wake_at_ms
    )
    assert replay(rid).seq == 7 and work() is None


def check_hops(db):
    def forbidden(_):
        raise AssertionError("intermediate hops must not load the run key")

    rid = ids["longTimer"] = start(chain, 300_000)
    with patch.dict(os.environ, WORKFLOW_WAIT_CONTINUATION_MAX_DELAY_SECONDS="100"):
        parked = work()
        assert parked.status == "sleeping" and work() is None
        due = parked.wake_at_ms
        before = replay(rid)
        cid = before.pending[0]["correlationId"]
        assert before.pending[0]["effect"]["Arm"]["deadline_ms"] == due
        # All three hops are delivered early enough that the re-arm has to
        # traverse the grid again. Intermediate hops preserve the attempt.
        for attempt in (0, 1, 2):
            suffix = f":a{attempt}" if attempt else ""
            db.execute(
                "INSERT INTO workflow.workflow_run_delivery_leases(run_id,owner_job_id) VALUES(%s,-1)",
                (rid,),
            )
            try:
                for hop in (due - 200_000, due - 100_000):
                    job, identity, _, info, at, deadline = timer_job(db, rid)
                    assert at == info["hopAtMs"] == hop
                    assert info["resumeAtMs"] == deadline == due
                    assert info["attempt"] == attempt
                    assert identity == f"wait:{cid}:{due}:{hop}{suffix}"
                    db.execute(
                        "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s",
                        (job,),
                    )
                    advanced = app.work_once(world, key_for_run=forbidden)
                    assert advanced.status == "forwarded" and advanced.wake_at_ms == due
                    assert replay(rid) == before
            finally:
                assert (
                    db.execute(
                        "DELETE FROM workflow.workflow_run_delivery_leases WHERE run_id=%s AND owner_job_id=-1",
                        (rid,),
                    ).rowcount
                    == 1
                )
            job, identity, _, info, at, deadline = timer_job(db, rid)
            assert at == deadline == due
            assert info == {"correlationId": cid, "attempt": attempt}
            assert identity == f"wait:{cid}:{due}:{due}{suffix}"
            if attempt < 2:
                db.execute(
                    "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s",
                    (job,),
                )
                assert work().wake_at_ms == due and replay(rid) == before
    # A delayed timer after cancellation cannot complete the wait or
    # reactivate the guest. The cancellation wake is also a duplicate.
    manifest.write_text(json.dumps(ids))
    typescript("cancel")
    db.execute(
        "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s", (job,)
    )
    assert [work().status, work().status, work()] == ["ignored", "ignored", None]
    report = replay(rid)
    assert report.status == "cancelled" and report.seq == before.seq + 1


def check_typescript_timer(db):
    typescript("park")
    rid = ids["tsTimer"] = json.loads(manifest.read_text())["tsTimer"]
    before = replay(rid)
    assert before.seq == 5 and before.starts == 1
    job, _, _, info, _, due = timer_job(db, rid)
    assert info["correlationId"] == before.pending[0]["correlationId"]
    assert due == before.pending[0]["effect"]["Arm"]["deadline_ms"]
    # Wait for the actual recorded Graphile send, not a guessed duration.
    db.execute(
        """SELECT pg_sleep(greatest(0,extract(epoch FROM run_at-clock_timestamp())))
                  FROM graphile_worker._private_jobs WHERE id=%s""",
        (job,),
    )
    result = work()
    assert (
        result.status == "completed"
        and result.output == 11
        and len(result.step_ids) == 1
    )
    assert replay(rid).seq == 9


def check_mixed(db):
    def timers(rid):
        return db.execute(
            """SELECT j.id,j.key, floor(extract(epoch FROM w.resume_at)*1000)::bigint
               FROM workflow.workflow_waits w JOIN graphile_worker._private_jobs j
               ON starts_with(j.key,'wait:'||substring(w.wait_id FROM length(w.run_id)+2)||':')
               WHERE w.run_id=%s AND w.status='waiting' ORDER BY w.resume_at""",
            (rid,),
        ).fetchall()

    def wait_until_due(jid):
        db.execute(
            """SELECT pg_sleep(greatest(0,extract(epoch FROM run_at-clock_timestamp())))
                      FROM graphile_worker._private_jobs WHERE id=%s""",
            (jid,),
        )

    # A yield after one body must already have fixed both deadlines, and
    # the cold continuation may only run the other body.
    calls.clear()
    rid = start(mixed, 1800, 1200)
    first = work(max_steps=1)
    assert first.status == "yielded" and len(first.step_ids) == 1
    before = timers(rid)
    assert len(before) == 2 and before[1][2] - before[0][2] == 600
    second = work()
    assert second.status == "sleeping" and second.wake_at_ms == before[0][2]
    assert second.step_ids != first.step_ids and len(second.step_ids) == 1
    assert timers(rid) == before
    # The second timer fires early. Re-arm that timer, not the earliest
    # one returned to the binding.
    db.execute(
        "UPDATE graphile_worker._private_jobs SET run_at=now() WHERE id=%s",
        (before[1][0],),
    )
    early = work()
    assert early.wake_at_ms == before[0][2] and not early.step_ids
    after = timers(rid)
    assert after[0] == before[0] and after[1][1] == before[1][1] + ":a1"
    wait_until_due(after[0][0])
    assert work().wake_at_ms == after[1][2]
    assert timers(rid) == [after[1]]
    wait_until_due(after[1][0])
    assert work().output == [11, 12]
    assert replay(rid).seq == 11 and len(calls) == len(set(calls)) == 2
    assert work() is None

    # Identical deadlines complete together, in issue order. A duplicate
    # timer after the terminal event has no application work.
    rid = start(mixed, 0, 0)
    initializations.clear()
    parked = work(max_concurrency=1)
    assert parked.status == "sleeping" and len(parked.step_ids) == 2
    assert initializations == ["mixed"]
    assert work().output == [11, 12]
    assert work().status == "ignored" and work() is None
    assert replay(rid).seq == 11

    # The shipping orchestrator can send just the first wait in a chain.
    # Python must arrange its successor before closing that wait.
    typescript("park-mixed")
    rid = ids["tsMixed"] = json.loads(manifest.read_text())["tsMixed"]
    saved = replay(rid)
    assert saved.starts == 2 and len(saved.pending) == 2
    deadlines = sorted(w["effect"]["Arm"]["deadline_ms"] for w in saved.pending)
    first, *others = timers(rid)
    assert first[2] == deadlines[0]
    for other in others:
        db.execute("DELETE FROM graphile_worker._private_jobs WHERE id=%s", (other[0],))
    calls.clear()
    wait_until_due(first[0])
    resume = work()
    if resume.status == "sleeping":
        assert resume.wake_at_ms == deadlines[1]
        [successor] = timers(rid)
        assert successor[2] == deadlines[1]
        wait_until_due(successor[0])
        resume = work()
    assert resume.output == [2, 3] and not calls
    assert replay(rid).seq == 11
    assert work() is None


def main():
    if options.crash:
        work()
        raise AssertionError("expected interrupted body")
    if spec == 9:
        check_guide()
    with psycopg.connect(world.url, autocommit=True) as db:
        check_admission(db)
        check_crash(db)
        check_fence(db)
        check_retry(db)
        ids["hook"] = start(approve, ids["jobPrefix"])
        waiting = work()
        assert (
            waiting.status == "waiting"
            and waiting.waiting_for == f"approval:{ids['jobPrefix']}"
        )
        assert work() is None
        manifest.write_text(json.dumps(ids))
        typescript("resume")
        received = work()
        assert received.run_id == ids["hook"] and received.output is True
        check_hook_joins(db)
        check_timer_rollback(db)
        check_hops(db)
        check_typescript_timer(db)
        check_mixed(db)
        ids["pythonMixed"] = start(mixed, 2200, 1100)
        mixed_job = work()
        assert mixed_job.status == "sleeping" and len(mixed_job.step_ids) == 2
        document = f"{world.job_prefix} + /?&=✓"
        token = f"approval:{document}"
        ids["sent"] = start(approve, document)
        assert work().pending_hooks == (token,)
        ids["pythonTimer"] = start(sequence, 1, True)
        ids["yielded"] = start(sequence, 3, False)
        parked = work()
        assert parked.run_id == ids["pythonTimer"] and parked.status == "sleeping"
        _, _, ids["pythonTimerMessage"], _, at, deadline = timer_job(db, parked.run_id)
        assert at == deadline == parked.wake_at_ms
        handoff = work(max_steps=1)
        assert handoff.status == "yielded" and len(handoff.step_ids) == 1
        sent = check_sender(db, ids["sent"], token)
        ids["fromPython"] = start(sequence, 3, False)
        assert replay(ids["fromPython"]).seq == 1
        manifest.write_text(json.dumps(ids))
        typescript("finish")
        assert sent.send() == f"evnt_{4:026}"
        for name, expected in {
            "fromTs": 30,
            "fromPython": 3,
            "yielded": 12,
            "hook": True,
            "sent": True,
            "joined": [1, 11, 2],
            "overlap": [1, 11, 2, 12],
            "crash": 10,
            "stolen": 10,
            "tsTimer": 11,
            "pythonTimer": 11,
            "tsMixed": [2, 3],
            "pythonMixed": [11, 12],
        }.items():
            report = replay(ids[name])
            assert report.status == "completed" and report.output == expected
        assert db.execute(
            """SELECT count(*) FROM workflow.workflow_run_delivery_leases l
               JOIN workflow.workflow_runs r ON l.run_id=r.id WHERE r.app_prefix=%s""",
            (world.job_prefix,),
        ).fetchone() == (0,)
        assert work() is None
    print(
        json.dumps(
            {
                "guest": vm,
                "spec": spec,
                "encrypted": options.encrypted,
                "runs": 18,
                "hook_sends": 1,
                "mixed_joins": 4,
                "mixed_crossings": 2,
                "recovered": 2,
                "stale_writes": 1,
                "hook_resumes": 5,
                "hook_joins": 2,
                "timer_crossings": 2,
                "intermediate_hops": 6,
                "early_rearms": 2,
            }
        )
    )


if __name__ == "__main__":
    main()
