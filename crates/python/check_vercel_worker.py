"""Use the installed wheel as the polling worker of the loopback VQS fixture."""

import asyncio
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from urllib.request import urlopen

from workflow_sdk import (
    FatalError,
    RetryableError,
    VercelWorld,
    VercelWriteError,
    WorkflowApp,
    hook,
    now_ms,
    sleep,
    step_attempt,
    step_id,
)

origin, from_typescript, retry_id, background_id, approval_id = sys.argv[1:]
vm = os.environ["WORKFLOW_VM"]
spec = int(os.environ["WORKFLOW_SPEC_VERSION"])
check = TestCase()
app = WorkflowApp()
calls = []
guests = []
created = []


def world(mode, **options):
    return VercelWorld(
        **options,
        project_id="prj_fixture",
        team_id="team_fixture",
        environment="preview",
        deployment_id="dpl_fixture",
        region="fra1",
        token="fixture-token",
        api_url=f"{origin}/{mode}",
        visibility_timeout_seconds=30,
        consumer_group="python" if mode == "namespaced" else "default",
        namespace="billing" if mode == "namespaced" else None,
        trace_context={
            "traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
        },
    )


def start(client, fn, *args):
    rid = app.start(client, fn, *args, runtime=vm, spec_version=spec)
    created.append(rid)
    return rid


@app.step("step//./workflows/queue//increment")
def increment(value):
    calls.append((step_id(), step_attempt()))
    return value + 10


@app.workflow("workflow//./workflows/queue//sequence")
async def sequence(count, timer):
    guests.append("sequence")
    assert not timer
    n = 0
    for _ in range(count):
        n = await increment(n)
    return n


@app.step("attempt", retries=2)
def attempt(mode):
    number = step_attempt()
    calls.append((step_id(), number))
    if mode == "retry" and number < 3:
        raise RetryableError("retry me")
    if mode == "abort" and number == 1:
        raise OSError("private worker diagnostic")
    if mode == "fatal":
        raise FatalError("declined")
    if mode in ("renew", "lost-lease") and number == 1:
        # Finish only after the broker answers a real renewal, without
        # sleeping in workflow code or guessing how slow the CI runner is.
        with urlopen(f"{origin}/{mode}/await-renewal", timeout=20) as response:
            assert response.read() == b"renewed"
    return number


@app.workflow("operation")
async def operation(mode):
    guests.append(mode)
    return await attempt(mode)


@app.workflow("join")
async def join():
    return await asyncio.gather(*(increment(i) for i in range(4)))


@app.workflow("workflow//./workflows/queue//orderedParallel")
async def ordered(count):
    guests.append("ordered")
    return await asyncio.gather(*(increment(i) for i in range(count)))


def check_background():
    client = world("ts-background")
    assert app.replay(client, background_id).seq == 4
    guests.clear()
    before = len(calls)
    with check.assertRaisesRegex(RuntimeError, "background step creation"):
        app.work_once(client)
    assert len(calls) == before and not guests
    first = app.work_once(client)
    assert first.status == "stepped" and not guests
    parked = app.work_once(client)
    assert parked.status == "dispatched" and not parked.step_ids
    assert guests == ["ordered"]
    second = app.work_once(client)
    assert second.status == "stepped" and second.step_ids != first.step_ids
    assert guests == ["ordered"] and len(calls) == before + 2
    assert app.work_once(client).output == [10, 11]
    assert app.replay(client, background_id).output == [10, 11]
    assert app.work_once(client) is None


@app.workflow("clock")
async def clock():
    started = now_ms()
    await increment(0)
    return [started, now_ms()]


@app.step("step//./workflows/index//flakyStep", retries=2)
def flaky(label):
    calls.append((step_id(), step_attempt()))
    if step_attempt() < 3:
        raise RetryableError(f"{label} failed on attempt {step_attempt()}")
    return f"{label}:ok-on-attempt-{step_attempt()}"


@app.workflow("workflow//./workflows/index//retryingWorkflow")
async def retrying(label):
    return await flaky(label)


def check_retry_crossings():
    client = world("ts-retry")
    before = app.replay(client, retry_id)
    assert before.starts == 1 and before.retries == 1
    time.sleep(max(0, before.pending[0]["retryAfter"] / 1000 - time.time() + 0.01))
    second = app.work_once(client)
    third = app.work_once(client)
    assert second.status == "retrying" and third.status == "stepped"
    assert second.step_ids == third.step_ids
    assert app.work_once(client).output == "typescript:ok-on-attempt-3"
    client = world("py-retry")
    rid = start(client, retrying, "python")
    assert app.work_once(client).status == "retrying"
    return rid


@app.workflow("approval")
async def approval():
    guests.append("approval")
    return await hook("approve:queue")


def check_sender():
    token = "approval:native + /?&=✓"
    sender = WorkflowApp()
    for fault in ("other", "no-dedup", "webhook", "changed", "wrong-token", "no-key"):
        with check.assertRaises(RuntimeError) as error:
            sender.prepare_resume(world(f"send-{fault}"), token, True)
        assert token not in str(error.exception)
    value = {"approved": True}
    prepared = sender.prepare_resume(world("send-lost"), token, value)
    value["approved"] = False
    assert prepared.run_id == approval_id and token not in repr(prepared)
    # The first response disappears after commit. The second attempt finds
    # the receipt but its wake fails. The third must publish only the wake.
    for operation in ("hook_received", "queue"):
        with check.assertRaises(VercelWriteError) as error:
            prepared.send()
        assert error.exception.operation == operation
        assert error.exception.run_id == approval_id
        assert error.exception.code == "outcome-unknown"
    assert prepared.send() == prepared.send() == f"evnt_{4:026}"


@app.workflow("hook-join")
async def hook_join(label):
    guests.append(label)
    left = hook(f"left:{label}")
    right = hook(f"right:{label}")
    if label == "duplicate":
        return await asyncio.gather(left, right, hook(f"left:{label}"), increment(0))
    if label == "timer":
        return await asyncio.gather(left, sleep(0), right)
    first = attempt(label)
    if label == "order":
        order = []
        left.add_done_callback(lambda _: order.append("left"))
        right.add_done_callback(lambda _: order.append("right"))
        first.add_done_callback(lambda _: order.append("step"))
        await asyncio.gather(left, first, right)
        return order
    if label == "parallel":
        return await asyncio.gather(left, first, right, increment(4))
    return await asyncio.gather(left, first, right)


def check_hook_joins():
    faults = {
        "bad": "unexpected or duplicate hook receipt",
        "corrupt": "displaced outcome payload mismatch",
        "position": "stale SDK outcome snapshot",
    }
    for label in ("parallel", "yield", "retry", "fatal", "order", *faults):
        client = world(f"hook-join-{label}")
        rid = start(client, hook_join, label)
        guests.clear()
        before = len(calls)
        if label in faults:
            with check.assertRaisesRegex(RuntimeError, faults[label]):
                app.work_once(client)
            assert len(calls) == before + 1
        if label == "yield":
            first = app.work_once(client, max_steps=1)
            assert first.status == "yielded" and first.pending_hooks == ()
        result = app.work_once(client)
        if label == "retry":
            assert result.status == "retrying" and not result.pending_hooks
            assert app.work_once(client).status == "retrying"
            assert app.work_once(client).status == "stepped"
            result = app.work_once(client)
        if label == "fatal":
            assert result.status == "failed" and str(result.error) == "declined"
        elif label == "order":
            assert result.output == ["right", "left", "step"]
        else:
            assert result.output == [1, 3 if label == "retry" else 1, 2] + (
                [14] if label == "parallel" else []
            )
        assert guests == [label] * (2 if label in ("yield", "retry", *faults) else 1)
        report = app.replay(client, rid)
        assert report.status == result.status and report.output == result.output
        assert (
            len(calls) - before
            == report.starts
            == {"parallel": 2, "retry": 3}.get(label, 1)
        )
        assert app.work_once(client) is None

    client = world("hook-timer")
    rid = start(client, hook_join, "timer")
    sleeping = app.work_once(client)
    assert sleeping.status == "sleeping" and sleeping.pending_hooks == (
        "left:timer",
        "right:timer",
    )
    waiting = app.work_once(client)
    assert (
        waiting.waiting_for == "left:timer"
        and waiting.pending_hooks == sleeping.pending_hooks
    )
    assert app.replay(client, rid).seq == 6
    client = world("hook-duplicate")
    rid = start(client, hook_join, "duplicate")
    with check.assertRaisesRegex(RuntimeError, "distinct nonempty hook tokens"):
        app.work_once(client)
    assert app.replay(client, rid).seq == 2


@app.workflow("bounded")
async def bounded():
    first = await increment(0)
    answer = await hook("approve:bounded")
    return await increment(await increment(first + answer))


@app.workflow("wait")
async def wait(ms):
    guests.append("wait")
    await sleep(ms)
    return "awake"


@app.workflow("workflow//./workflows/queue//mixedJoin")
async def mixed(long_ms, short_ms):
    guests.append("mixed")
    _, left, _, right = await asyncio.gather(
        sleep(long_ms), increment(1), sleep(short_ms), increment(2)
    )
    return [left, right]


@app.workflow("mixed-retry")
async def mixed_retry():
    step, _ = await asyncio.gather(attempt("retry"), sleep(0))
    return step


def check_mixed():
    client = world("mixed")
    rid = start(client, mixed, 0, 0)
    guests.clear()
    before = len(calls)
    parked = app.work_once(client, max_concurrency=1)
    assert parked.status == "sleeping" and len(parked.step_ids) == 2
    assert guests == ["mixed"]
    assert app.work_once(client).output == [11, 12]
    assert app.replay(client, rid).seq == 11 and len(calls) == before + 2
    assert app.work_once(client) is None

    # If publication of the second timer fails the first wait must
    # remain open. Recover under the same receipt's replacement.
    client = world("lost-successor")
    rid = start(client, mixed, 60000, 0)
    first = app.work_once(client)
    saved = app.replay(client, rid)
    assert saved.seq == 8 and saved.starts == 2
    deadlines = sorted(op["effect"]["Arm"]["deadline_ms"] for op in saved.pending)
    assert deadlines == [first.wake_at_ms, first.wake_at_ms + 60000]
    with check.assertRaises(VercelWriteError) as error:
        app.work_once(client)
    assert error.exception.operation == "queue"
    assert app.replay(client, rid) == saved
    assert app.work_once(client).wake_at_ms == deadlines[1]
    assert app.work_once(client).wake_at_ms == deadlines[1]
    assert app.replay(client, rid).seq == 9 and len(calls) == before + 4

    # The claims have committed but the first wait's response is lost.
    # Neither side effect may start before the waits are confirmed.
    client = world("lost-arm")
    rid = start(client, mixed, 0, 0)
    before = len(calls)
    with check.assertRaises(VercelWriteError) as error:
        app.work_once(client)
    assert error.exception.operation == "wait_created" and len(calls) == before
    assert app.replay(client, rid).seq == 5
    assert app.work_once(client).status == "sleeping"
    assert app.work_once(client).output == [11, 12]
    assert len(calls) == before + 2 and all(n == 2 for _, n in calls[before:])
    assert app.replay(client, rid).starts == 4

    client = world("mixed-budget")
    rid = start(client, mixed, 0, 0)
    with (
        patch.dict(os.environ, WORKFLOW_MAX_EVENTS_OVERRIDE="10"),
        check.assertRaisesRegex(RuntimeError, "event limit"),
    ):
        app.work_once(client, max_concurrency=1)
    assert app.replay(client, rid).seq == 2
    assert app.work_once(client, max_steps=1).status == "yielded"
    assert app.work_once(client).output == [11, 12]
    assert app.work_once(client).status == "ignored"
    assert app.replay(client, rid).starts == 2

    client = world("mixed-retry")
    rid = start(client, mixed_retry)
    first = app.work_once(client)
    assert first.status == "sleeping" and len(first.step_ids) == 1
    assert app.work_once(client).status == "retrying"
    assert app.work_once(client).status == "stepped"
    assert app.work_once(client).output == 3
    assert app.work_once(client).status == "ignored"
    assert app.replay(client, rid).retries == 2


def check_handoff():
    client = world("producer")
    assert app.replay(client, from_typescript).status == "pending"
    first = app.work_once(client, max_steps=1)
    assert first.status == "yielded" and first.run_id == from_typescript
    second = app.work_once(client)
    assert second.output == 20 and second.step_ids != first.step_ids
    assert app.replay(client, from_typescript).output == 20
    assert app.work_once(client) is None
    for mode in ("namespaced", "poison-copy", "rotate"):
        client = world(mode)
        rid = start(client, sequence, 3, False)
        assert app.work_once(client, max_steps=1).status == "yielded"
        result = app.work_once(client)
        assert result.run_id == rid and result.output == 30
        assert len(result.step_ids) == 2 and app.work_once(client) is None
    return rid


def check_deliveries():
    # The fixture changes the projected clock. Cold replay must see the
    # committed time whether or not the replay-safe body ran speculatively.
    for options in ({}, {"run_ahead": ("step//./workflows/queue//increment", 1)}):
        client = world("clock", **options)
        rid = start(client, clock)
        times = app.work_once(client).output
        replay = app.replay(client, rid)
        assert replay.output == times and replay.starts == 1
    client = world("worker")
    rid = start(client, join)
    result = app.work_once(client, max_concurrency=2)
    assert len(set(result.step_ids)) == 4 and result.output == [10, 11, 12, 13]
    assert app.replay(client, rid).output == result.output
    rid = start(client, operation, "fatal")
    failed = app.work_once(client)
    assert failed.status == "failed" and isinstance(failed.error, FatalError)
    assert app.replay(client, rid).status == "failed"
    rid = start(client, operation, "abort")
    with check.assertRaisesRegex(OSError, "private worker diagnostic"):
        app.work_once(client)
    assert app.replay(client, rid).seq == 3
    assert app.work_once(client).output == 2
    assert calls[-2][0] == calls[-1][0]
    rid = start(client, operation, "retry")
    guests.clear()
    first = app.work_once(client)
    second = app.work_once(client)
    third = app.work_once(client)
    assert [first.status, second.status, third.status] == [
        "retrying",
        "retrying",
        "stepped",
    ]
    assert first.step_ids == second.step_ids == third.step_ids
    assert guests == ["retry"]
    assert app.work_once(client).output == 3
    assert app.replay(client, rid).retries == 2
    assert app.work_once(client) is None


def check_recovery():
    # Fail each first send after the event committed. Only redelivery of
    # the owning queue message can repair it.
    for mode, fn, args in (
        ("lost-retry", operation, ("retry",)),
        ("lost-timer", wait, (60000,)),
    ):
        client = world(mode)
        rid = start(client, fn, *args)
        with check.assertRaises(VercelWriteError) as caught:
            app.work_once(client)
        assert caught.exception.operation == "queue"
        before = app.replay(client, rid)
        repaired = app.work_once(client)
        assert not repaired.step_ids and app.replay(client, rid).seq == before.seq
        if mode == "lost-retry":
            assert (
                repaired.status == "retrying"
                and app.work_once(client).status == "retrying"
            )
            assert app.work_once(client).status == "stepped"
            assert app.work_once(client).output == 3
        else:
            assert repaired.status == "sleeping"
            assert app.work_once(client).wake_at_ms == repaired.wake_at_ms
    # The second attempt would schedule a retry beyond the step message's
    # remaining lifetime. Commit a catchable failure, not a stranded step.
    client = world("expiry")
    rid = start(client, operation, "retry")
    assert app.work_once(client).status == "retrying"
    assert app.work_once(client).status == "stepped"
    failed = app.work_once(client)
    assert isinstance(failed.error, FatalError) and "retention" in str(failed.error)
    assert app.replay(client, rid).starts == 2
    client = world("lost-wake")
    rid = start(client, operation, "retry")
    assert app.work_once(client).status == "retrying"
    assert app.work_once(client).status == "retrying"
    with check.assertRaises(VercelWriteError):
        app.work_once(client)
    before = len(calls)
    assert app.work_once(client).status == "ignored"
    assert app.work_once(client).output == 3
    assert app.replay(client, rid).starts == 3 and len(calls) == before


def check_timers():
    client = world("timer")
    rid = start(client, wait, 0)
    assert app.work_once(client).status == "sleeping"
    assert app.work_once(client).output == "awake"
    assert app.replay(client, rid).output == "awake"
    client = world("early")
    rid = start(client, wait, 60000)
    parked = app.work_once(client)
    early = app.work_once(client)
    assert early.status == "sleeping" and parked.wake_at_ms == early.wake_at_ms
    assert app.replay(client, rid).seq == 3
    client = world("long")
    start(client, wait, 86_400_000)
    parked = app.work_once(client)
    guests.clear()
    hop = app.work_once(client)
    assert hop.status == "forwarded" and hop.wake_at_ms == parked.wake_at_ms
    assert guests == []


def check_settlement():
    client = world("coalesced")
    rid = start(client, approval)
    guests.clear()
    assert app.work_once(client).output == 42
    assert guests == ["approval", "approval"]
    assert app.replay(client, rid).output == 42
    # One body before the conditional ack and one in the fresh guest
    # together spend the delivery budget. The last needs a new receipt.
    client = world("coalesced-budget")
    rid = start(client, bounded)
    first = app.work_once(client, max_steps=2)
    assert first.status == "yielded" and len(first.step_ids) == 2
    second = app.work_once(client)
    assert second.output == 72 and len(second.step_ids) == 1
    assert app.replay(client, rid).starts == 3
    client = world("lost-ack")
    rid = start(client, sequence, 1, False)
    with check.assertRaises(VercelWriteError) as err:
        app.work_once(client)
    assert err.exception.operation == "acknowledge" and err.exception.run_id == rid
    assert "private" not in str(err.exception)
    before = len(calls)
    assert app.work_once(client).status == "ignored" and len(calls) == before
    assert app.work_once(client) is None
    client = world("superseded")
    rid = start(client, sequence, 1, False)
    with check.assertRaises(VercelWriteError) as err:
        app.work_once(client)
    assert err.exception.code == "in-band-superseded" and len(calls) == before
    assert app.work_once(client).output == 10
    client = world("throttled")
    start(client, sequence, 1, False)
    with check.assertRaises(VercelWriteError) as err:
        app.work_once(client)
    assert err.exception.code == "throttled"
    assert app.work_once(client).output == 10
    for mode in (
        "wrong-env",
        "wrong-spec",
        "wrong-topic",
        "wrong-deployment",
        "wrong-region",
    ):
        client = world(mode)
        rid = start(client, sequence, 1, False)
        with check.assertRaises(RuntimeError):
            app.work_once(client)
        assert app.replay(client, rid).status == "pending"


def check_guide():
    client = world("guide-worker")
    rid = start(client, sequence, 3, False)
    page = Path(__file__).resolve().parents[2] / "docs/content/core/vercel.mdx"
    block = (
        page.read_text()
        .split('```python filename="worker-vercel.py"\n')[1]
        .split("```")[0]
    )
    setup = """
from functools import partial
import sys
import workflow_sdk
workflow_sdk.VercelWorld = partial(workflow_sdk.VercelWorld, api_url=sys.argv[1],
    trace_context={"traceparent":"00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"})
"""

    def run(mode, code, **env):
        return subprocess.check_output(
            [sys.executable, "-I", "-", f"{origin}/{mode}"],
            input=setup + code,
            text=True,
            timeout=30,
            env={
                **os.environ,
                "WORKFLOW_TEAM_ID": "team_fixture",
                "WORKFLOW_PROJECT_ID": "prj_fixture",
                "WORKFLOW_ENVIRONMENT": "preview",
                "WORKFLOW_DEPLOYMENT_ID": "dpl_fixture",
                "WORKFLOW_VERCEL_AUTH_TOKEN": "fixture-token",
                **env,
            },
        )

    out = run("guide-worker", block)
    assert out.strip() == f"{rid} completed 3"
    assert app.work_once(client) is None
    client = world("namespaced")
    rid = start(client, approval)
    assert app.work_once(client).pending_hooks == ("approve:queue",)
    with check.assertRaisesRegex(RuntimeError, "namespace"):
        app.prepare_resume(world("send-namespace"), "approve:queue", True)
    sender = (
        page.read_text()
        .split('```python filename="sender-vercel.py"\n')[1]
        .split("```")[0]
    )
    out = run(
        "namespaced",
        block.split("app = WorkflowApp()")[0] + sender + "\nprint(event_id)",
        WORKFLOW_QUEUE_NAMESPACE="billing",
        APPROVAL_RUN_ID=rid,
        APPROVAL_TOKEN="approve:queue",
    )
    assert out.strip() == f"evnt_{4:026}"
    assert app.work_once(client).output is True and app.work_once(client) is None


def check_renewal():
    renewed, lost = world("renew"), world("lost-lease")
    start(renewed, operation, "renew")
    rid = start(lost, operation, "lost-lease")
    with ThreadPoolExecutor(max_workers=2) as pool:
        live = pool.submit(app.work_once, renewed)
        stale = pool.submit(app.work_once, lost)
        assert live.result(timeout=25).output == 1
        with check.assertRaises(VercelWriteError) as error:
            stale.result(timeout=25)
        assert (
            error.exception.code == "lease-lost"
            and error.exception.operation == "renew"
        )
    assert app.replay(lost, rid).seq == 3
    assert app.work_once(lost).output == 2


if __name__ == "__main__":
    completed = check_handoff()
    check_deliveries()
    check_recovery()
    check_timers()
    check_mixed()
    check_hook_joins()
    check_sender()
    check_settlement()
    retry = check_retry_crossings()
    check_background()
    check_guide()
    slow = vm == "node" and spec == 9
    if slow:
        check_renewal()
    print(
        json.dumps(
            {
                "completed": completed,
                "retry": retry,
                "stats": {
                    "runs": len(created) + 4,
                    "hook_sends": 2,
                    "lost": int(slow),
                    "repaired": 3,
                    "retry_crossings": 2,
                    "mixed_joins": 5,
                    "hook_joins": 10,
                },
            }
        )
    )
