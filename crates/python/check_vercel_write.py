"""Drive fenced event writes and shipping queue envelopes over loopback."""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier, Event
from unittest import TestCase

from workflow_sdk import (
    FatalError,
    HookReceipt,
    VercelWorld,
    VercelWriteError,
    WorkflowApp,
    hook,
    step_id,
)

origin, paused = sys.argv[1:]
vm = os.environ["WORKFLOW_VM"]
spec = int(os.environ["WORKFLOW_SPEC_VERSION"])
check = TestCase()
app = WorkflowApp()
calls = []
gate = None
entered = Event()
failure = False
sequence_name = "workflow//./workflows/queue//sequence"


def world(mode, *, deployment="dpl_fixture", region="fra1", namespace=None):
    return VercelWorld(
        project_id="prj_fixture",
        team_id="team_fixture",
        environment="preview",
        deployment_id=deployment,
        region=region,
        namespace=namespace,
        token="fixture-token",
        trace_context={
            "traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
        },
        api_url=f"{origin}/{mode}",
    )


@app.step("step//./workflows/queue//increment")
def increment(n):
    calls.append(step_id())
    if failure:
        raise FatalError("declined")
    return n + 10


@app.workflow(sequence_name)
async def sequence(count, timer):
    assert timer is False
    if gate:
        entered.set()
        gate.wait(timeout=10)
    value = 0
    for _ in range(count):
        value = await increment(value)
    return value


@app.step("step//./workflows/index//reserveInventory")
def reserve(_):
    raise AssertionError("repeated a completed reservation")


@app.step("step//./workflows/index//settleOrder")
def settle(reservation, approved):
    assert approved
    return f"settled:{reservation}"


@app.workflow("workflow//./workflows/index//approvalWorkflow")
async def approval(document):
    decision = hook(f"approval:{document}")
    reservation = await reserve(document)
    response = await decision
    return {
        "status": await settle(reservation, response["approved"]),
        "reviewer": response["reviewer"],
    }


def start(client, workflow=sequence, count=3):
    return app.start(client, workflow, count, False, runtime=vm, spec_version=spec)


def recover(mode, operation):
    client = world(mode)
    with check.assertRaises(VercelWriteError) as caught:
        start(client)
    error = caught.exception
    assert error.operation == operation and error.code == "outcome-unknown"
    assert "private" not in str(error) and "fixture-token" not in str(error)
    rid = error.run_id
    assert client.get_run(rid).status == "pending"
    client.wake_pending(rid)
    assert app.replay(client, rid).output == 3
    with check.assertRaisesRegex(RuntimeError, "pending"):
        client.wake_pending(rid)
    return rid


def check_handoff():
    global failure
    client = world("manual")
    observed = app.replay(client, paused)
    assert observed.seq == 5
    receipt = HookReceipt(
        "approval:pause", {"approved": True, "reviewer": "ada"}, "review-1"
    )
    result = app.continue_run(client, paused, expected_seq=5, receipt=receipt)
    assert result.status == "completed" and (result.seq, result.seq_in_band) == (9, 8)
    assert app.replay(client, paused).output == result.output
    rid = start(client)
    before = app.replay(client, rid)
    assert before.seq == 1 and before.status == "pending"
    first = app.continue_run(client, rid, expected_seq=1, max_steps=1)
    assert first.seq == 4 and first.step_ids == tuple(calls)
    with check.assertRaisesRegex(RuntimeError, "stale SDK handoff"):
        app.continue_run(client, rid, expected_seq=1)
    done = app.continue_run(client, rid, expected_seq=4)
    assert done.output == 30 and (done.seq, done.seq_in_band) == (9, 9)
    assert app.replay(client, rid).output == 30
    assert len(set(calls)) == len(calls) == 3
    failed = start(client)
    failure = True
    result = app.continue_run(client, failed, expected_seq=1)
    failure = False
    assert result.status == "failed" and isinstance(result.error, FatalError)
    assert str(app.replay(client, failed).error) == "declined"
    return rid, failed


def check_refusals():
    calls.clear()
    cases = {
        "superseded": "in-band-superseded",
        "superseded-json": "in-band-superseded",
        "precondition": "precondition-failed",
        "displaced": "reload-required",
        "duplicate": "reload-required",
        "incomplete": "reload-required",
        "wrong-id": "outcome-unknown",
        "wrong-owner": "outcome-unknown",
        "wrong-attempt": "outcome-unknown",
    }
    for mode, reason in cases.items():
        client = world(mode)
        rid = start(client)
        with check.assertRaises(VercelWriteError) as caught:
            app.continue_run(client, rid, expected_seq=1)
        err = caught.exception
        assert (err.run_id, err.operation, err.code) == (rid, "step_started", reason)
        if "superseded" in mode or mode == "precondition":
            assert err.status == 412 and app.replay(client, rid).seq == 2
        else:
            # The backend actually committed a start. A fresh manual
            # handoff cannot adopt this in-flight claim.
            with check.assertRaisesRegex(RuntimeError, "new serial step"):
                app.continue_run(client, rid, expected_seq=3)
    assert calls == []
    client = world("limit")
    rid = start(client)
    with check.assertRaisesRegex(RuntimeError, "event limit"):
        app.continue_run(client, rid, expected_seq=1)
    with check.assertRaisesRegex(RuntimeError, "wrong Vercel deployment"):
        app.continue_run(world("limit", deployment="dpl_other"), rid, expected_seq=2)
    assert not calls
    with check.assertRaisesRegex(TypeError, "read-only"):
        start(world("manual", deployment=None))
    for mode in ("bad-key", "missing-key"):
        with check.assertRaisesRegex(RuntimeError, "invalid run-key response"):
            start(world(mode))
    return len(cases)


def check_lost_result():
    client = world("lost-result")
    rid = start(client, count=1)
    with check.assertRaises(VercelWriteError) as err:
        app.continue_run(client, rid, expected_seq=1)
    assert err.exception.operation == "step_completed"
    assert app.replay(client, rid).output == 10
    result = app.continue_run(client, rid, expected_seq=4)
    assert result.output == 10 and not result.step_ids and len(calls) == 1
    return rid


def check_race():
    global gate
    calls.clear()
    client = world("race")
    rid = start(client, count=1)
    gate = Barrier(2)
    # Compete on the same run_started snapshot after the winning begin.
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(app.continue_run, client, rid, expected_seq=1, max_steps=1)
        assert entered.wait(10)
        second = pool.submit(app.continue_run, client, rid, expected_seq=2, max_steps=1)
        assert (
            len(
                [
                    job
                    for job in (first, second)
                    if job.exception() is None and job.result().seq == 4
                ]
            )
            == 1
        )
        [error] = [job.exception() for job in (first, second) if job.exception()]
        assert (
            isinstance(error, VercelWriteError) and error.code == "in-band-superseded"
        )
        gate = None
    assert len(calls) == 1
    assert app.continue_run(client, rid, expected_seq=4).output == 10


def check_guide():
    page = Path(__file__).resolve().parents[2] / "docs/content/core/vercel.mdx"
    block = (
        page.read_text()
        .split('```python filename="start-vercel.py"\n')[1]
        .split("```")[0]
    )
    setup = """
import sys
from functools import partial
import workflow_sdk
workflow_sdk.VercelWorld = partial(workflow_sdk.VercelWorld, api_url=sys.argv[1],
    trace_context={"traceparent":"00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"})
"""
    run_id = subprocess.check_output(
        [sys.executable, "-I", "-", origin + "/guide"],
        input=setup + block,
        text=True,
        timeout=30,
        env={
            **os.environ,
            "WORKFLOW_TEAM_ID": "team_fixture",
            "WORKFLOW_PROJECT_ID": "prj_fixture",
            "WORKFLOW_ENVIRONMENT": "preview",
            "WORKFLOW_DEPLOYMENT_ID": "dpl_fixture",
            "WORKFLOW_VERCEL_AUTH_TOKEN": "fixture-token",
        },
    ).strip()
    assert app.replay(world("guide"), run_id).output == 3


def main():
    check_guide()
    completed, failed = check_handoff()
    client = world("execute", region="sfo1")
    assert app.replay(client, start(client, sequence_name)).output == 3
    deferred = world("deferred", namespace="billing")
    assert deferred.get_run(start(deferred)).status == "pending"
    report = {
        "completed": completed,
        "failed": failed,
        "lostCreate": recover("lost-create", "run_created"),
        "lostQueue": recover("lost-queue", "queue"),
        "refusals": check_refusals(),
        "lostResult": check_lost_result(),
    }
    check_race()
    print(json.dumps(report))


if __name__ == "__main__":
    main()
