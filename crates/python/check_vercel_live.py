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


def check_background(world, run_id):
    consumer = WorkflowApp()
    bodies = []

    @consumer.step("step//./workflows/queue//increment")
    def add(value):
        bodies.append((step_id(), step_attempt()))
        return value + 1

    @consumer.workflow("workflow//./workflows/queue//orderedParallel")
    async def ordered(count):
        return await asyncio.gather(*(add(i) for i in range(count)))

    before = consumer.replay(world, run_id)
    assert before.seq == 4 and before.starts == 0
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        job = consumer.work_once(world)
        if job is None:
            time.sleep(0.5)
            continue
        assert job.run_id == run_id
        if job.status == "completed":
            assert job.output == [1, 2]
            break
        assert job.status in ("dispatched", "stepped")
    else:
        raise TimeoutError(f"background deliveries did not finish {run_id}")
    assert len(bodies) == len(set(bodies)) == 2 and all(n == 1 for _, n in bodies)
    assert consumer.replay(world, run_id).output == [1, 2]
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
    parser.add_argument(
        "--background", action="store_true", help="consume a TypeScript step group"
    )
    parser.add_argument(
        "--renew", action="store_true", help="exercise visibility renewal"
    )
    args = parser.parse_args()
    exercise_renewal = args.renew
    if (args.wake_pending or args.background) and not args.resume:
        parser.error("--wake-pending and --background require --resume")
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
    if args.background:
        return check_background(world, args.resume[1])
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
