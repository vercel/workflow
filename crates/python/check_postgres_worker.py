"""Round-trip production SDK jobs between the installed wheel and Graphile."""

import argparse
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

import psycopg
from workflow_sdk import PostgresWorld, WorkflowApp, hook, step_id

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
        entered, resume = gates.pop(0)
        entered.set()
        assert resume.wait(30)
    return value + 10


@app.workflow("workflow//./workflows/queue//sequence")
async def sequence(count, timer):
    initializations.append(count)
    assert not timer
    n = 0
    for _ in range(count):
        n = await increment(n)
    return n


@app.workflow("workflow//./workflows/index//blockedOnHookWorkflow")
async def approve(document):
    decision = await hook(f"approval:{document}")
    return decision["approved"]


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


def check_admission(db):
    separator = "&" if "?" in world.url else "?"
    impatient = replace(
        world, url=world.url + separator + "options=-c%20lock_timeout%3D500ms"
    )
    with db.transaction():
        db.execute("LOCK TABLE graphile_worker._private_jobs IN SHARE MODE")
        with check.assertRaisesRegex(RuntimeError, "lock timeout"):
            start(sequence, 1, False, target=impatient)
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
    gates.extend([(entered, resume), (reclaimed, finish)])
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
    code = page.read_text().split('```python filename="worker.py"\n')[1].split("```")[0]
    output = subprocess.check_output([sys.executable, "-I", "-"], input=code, text=True)
    first, second, result = output.splitlines()
    assert first.startswith("Executing step_") and second.startswith("Executing step_")
    assert first != second and result == "Result 42"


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
        ids["yielded"] = start(sequence, 3, False)
        handoff = work(max_steps=1)
        assert handoff.status == "yielded" and len(handoff.step_ids) == 1
        ids["fromPython"] = start(sequence, 3, False)
        assert replay(ids["fromPython"]).seq == 1
        manifest.write_text(json.dumps(ids))
        typescript("finish")
        for name, expected in {
            "fromTs": 30,
            "fromPython": 3,
            "yielded": 12,
            "hook": True,
            "crash": 10,
            "stolen": 10,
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
                "runs": 7,
                "recovered": 2,
                "stale_writes": 1,
                "hook_resumes": 1,
            }
        )
    )


if __name__ == "__main__":
    main()
