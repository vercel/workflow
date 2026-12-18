"""Replay the SDK histories recorded by record-typescript.mjs."""

import asyncio
import json
import sys
from pathlib import Path

from workflow_sdk import WorkflowApp, hook, sleep

app = WorkflowApp()


def forbidden(*args):
    raise AssertionError("replay must never execute a step body")


reserve = app.step("step//./workflows/index//reserveInventory")(forbidden)
settle = app.step("step//./workflows/index//settleOrder")(forbidden)
noop = app.step("step//./workflows/index//noopStep")(forbidden)
increment = app.step("step//./workflows/queue//increment")(forbidden)
echo = app.step("step//./workflows/queue//echoBytes")(forbidden)
flaky = app.step("step//./workflows/index//flakyStep", retries=2)(forbidden)


@app.workflow("workflow//./workflows/index//approvalWorkflow")
async def approval(document_id):
    decision = hook(f"approval:{document_id}")
    reservation = await reserve(document_id)
    receipt = await decision
    status = await settle(reservation, receipt["approved"])
    return {"status": status, "reviewer": receipt["reviewer"]}


@app.workflow("workflow//./workflows/index//oneStepWorkflow")
async def one_step():
    return await noop()


@app.workflow("workflow//./workflows/queue//parallel")
async def parallel(count):
    results = await asyncio.gather(*(increment(i) for i in range(count)))
    return sum(results)


@app.workflow("workflow//./workflows/queue//sequence")
async def sequence(count, timer):
    value = 0
    for _ in range(count):
        value = await increment(value)
    if timer:
        await sleep(1000)
        return await increment(value)
    return value


@app.workflow("workflow//./workflows/queue//binary")
async def binary(value):
    return await echo(value)


@app.workflow("workflow//./workflows/index//retryingWorkflow")
async def retrying(label):
    return await flaky(label)


@app.workflow("workflow//./workflows/index//blockedOnHookWorkflow")
async def blocked(document_id):
    decision = await hook(f"approval:{document_id}")
    return decision["approved"]


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    ids = json.loads((directory / "runs.json").read_text())
    for name, run_id in ids.items():
        key = bytes(range(32)) if "--encrypted" in sys.argv else None
        outcome = app.replay(directory, run_id, key=key)
        value = outcome.output
        if isinstance(value, bytes):
            value = f"{len(value)} bytes"
        print(name, outcome.status, value)
