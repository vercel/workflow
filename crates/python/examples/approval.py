"""Run once to request approval. Run again with the printed ID to approve."""

import sys
from uuid import uuid4

from workflow_sdk import WorkflowApp, hook, step_id

app = WorkflowApp()


@app.step("quote")
def quote(amount):
    print("Quoting", step_id())
    return amount + 2


@app.workflow("checkout")
async def checkout(order):
    total = await quote(order["amount"])
    approved = await hook(order["token"])
    return total if approved else None


with app.local(".workflow-data/python-approval") as client:
    if len(sys.argv) == 1:
        order = {"amount": 40, "token": str(uuid4())}
        run_id = client.start(checkout, order)
    else:
        run_id = sys.argv[1]
        run = client.get(run_id)
        if run.hooks:
            client.resume(run_id, run.hooks[0], True, resume_id="approval-1")
    run = client.run(run_id)
    print(run.id, run.status, run.output)
