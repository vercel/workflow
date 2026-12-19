"""Opt-in preview check using the installed wheel and a private queue namespace."""

import argparse
import asyncio
import json
import os
import re
import secrets
import time

from workflow_sdk import (
    RetryableError,
    VercelWorld,
    WorkflowApp,
    sleep,
    step_attempt,
    step_id,
)

app = WorkflowApp()
name = "workflow//./workflows/rust//previewSmoke"
attempts = []
exercise_renewal = False


@app.step("step//./workflows/rust//increment")
def increment(value):
    if exercise_renewal and value == 19:
        # Keep the first delivery open beyond the 30-second lease.
        # A successful handoff must use a renewed receipt.
        time.sleep(32)
    return value + 1


@app.step("step//./workflows/rust//retry", retries=1, delay_ms=1000)
def retry(value):
    attempts.append((step_id(), step_attempt()))
    if step_attempt() == 1:
        raise RetryableError("exercise a queued retry")
    return value


@app.workflow(name)
async def preview_smoke():
    left, right = await asyncio.gather(increment(19), increment(21))
    total = await retry(left + right)
    await sleep(1000)
    return total


def check_join(world, run_id, mixed):
    consumer = WorkflowApp()
    bodies = []

    @consumer.step("step//./workflows/queue//increment")
    def add(value):
        bodies.append((step_id(), step_attempt()))
        return value + 1

    async def ordered(count):
        return await asyncio.gather(*(add(i) for i in range(count)))

    async def mixed_join(long_ms, short_ms):
        _, left, _, right = await asyncio.gather(
            sleep(long_ms), add(1), sleep(short_ms), add(2)
        )
        return [left, right]

    if mixed:
        consumer.workflow("workflow//./workflows/queue//mixedJoin")(mixed_join)
    else:
        consumer.workflow("workflow//./workflows/queue//orderedParallel")(ordered)
    expected = [2, 3] if mixed else [1, 2]
    before = consumer.replay(world, run_id)
    assert before.status in ("pending", "running", "completed")
    deadline = time.monotonic() + 90
    yielded = before.starts > 0
    while before.status != "completed":
        if time.monotonic() >= deadline:
            raise TimeoutError(f"join deliveries did not finish {run_id}")
        job = consumer.work_once(world, max_steps=1 if mixed and not yielded else 32)
        if job is None:
            time.sleep(0.5)
            continue
        assert job.run_id == run_id
        if job.status == "completed":
            assert job.output == expected
            break
        if mixed:
            if not yielded:
                assert job.status == "yielded" and len(job.step_ids) == 1
                assert consumer.replay(world, run_id).seq == 6
                yielded = True
            else:
                assert job.status == "sleeping"
        else:
            assert job.status in ("dispatched", "stepped")
    assert len(bodies) == len(set(bodies)) == 2 - before.starts and all(
        n == 1 for _, n in bodies
    )
    result = consumer.replay(world, run_id)
    assert (
        result.output == expected
        and result.starts == 2
        and result.seq == (11 if mixed else 9)
    )
    # Separate step completions may leave redundant workflow wakes.
    for _ in range(3):
        duplicate = consumer.work_once(world)
        if duplicate is None:
            return
        assert duplicate.run_id == run_id and duplicate.status == "ignored"
    raise AssertionError("expected the test queue to drain")


def check():
    global exercise_renewal
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", default="iad1")
    parser.add_argument("--resume", nargs=2, metavar=("NAMESPACE", "RUN_ID"))
    parser.add_argument("--wake-pending", action="store_true")
    join = parser.add_mutually_exclusive_group()
    join.add_argument(
        "--mixed", action="store_true", help="join steps and durable sleeps"
    )
    join.add_argument(
        "--background", action="store_true", help="consume a TypeScript step group"
    )
    parser.add_argument(
        "--renew", action="store_true", help="exercise visibility renewal"
    )
    args = parser.parse_args()
    exercise_renewal = args.renew
    if (args.wake_pending or args.background or args.mixed) and not args.resume:
        parser.error("--wake-pending, --background and --mixed require --resume")
    if os.environ.get("WORKFLOW_VERCEL_ENV") != "preview":
        parser.error("set WORKFLOW_VERCEL_ENV=preview for a preview deployment")
    namespace = args.resume[0] if args.resume else "rust" + secrets.token_hex(8)
    if not re.fullmatch(r"rust[0-9a-f]{16}", namespace):
        parser.error("expected the namespace printed by this test")
    world = VercelWorld(
        project_id=os.environ["WORKFLOW_VERCEL_PROJECT"],
        team_id=os.environ["WORKFLOW_VERCEL_TEAM"],
        environment="preview",
        deployment_id=os.environ["VERCEL_DEPLOYMENT_ID"],
        token=os.environ["WORKFLOW_VERCEL_AUTH_TOKEN"],
        region=args.region,
        namespace=namespace,
        visibility_timeout_seconds=30,
    )
    print(f"namespace={namespace} region={args.region}", flush=True)
    if args.background or args.mixed:
        return check_join(world, args.resume[1], args.mixed)
    if args.resume:
        run_id = args.resume[1]
    else:
        assert app.work_once(world) is None
        run_id = app.start(world, preview_smoke)
    print(f"run_id={run_id}", flush=True)
    info = world.get_run(run_id)
    assert info.deployment_id == world.deployment_id and info.workflow_name == name
    initial = app.replay(world, run_id)
    assert initial.status in ("pending", "running", "completed")
    if not args.resume:
        assert (initial.status, initial.seq) == ("pending", 1)
    elif args.wake_pending:
        world.wake_pending(run_id)

    deadline = time.monotonic() + 90
    statuses = []
    status = initial.status
    while status != "completed":
        if time.monotonic() >= deadline:
            raise TimeoutError(f"no completion for {run_id}: {statuses}")
        job = app.work_once(world, max_steps=2, max_concurrency=2)
        if job is None:
            time.sleep(0.5)
            continue
        assert job.run_id == run_id
        status = job.status
        statuses.append(status)
        print(f"{job.status}: {len(job.step_ids)} bodies", flush=True)
        if job.status == "completed":
            assert job.output == 42
        else:
            assert job.status in ("yielded", "retrying", "stepped", "sleeping")

    result = app.replay(world, run_id)
    assert result.seq == 13
    assert (result.status, result.output, result.starts, result.retries) == (
        "completed",
        42,
        4,
        1,
    )
    if initial.status == "pending":
        assert statuses == ["yielded", "retrying", "stepped", "sleeping", "completed"]
        assert [n for _, n in attempts] == [1, 2]
        assert attempts[0][0] == attempts[1][0]
    assert app.work_once(world) is None
    print(json.dumps({"run_id": run_id, "slots": result.seq, "output": result.output}))


if __name__ == "__main__":
    check()
