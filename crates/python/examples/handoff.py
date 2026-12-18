"""Resume a TypeScript approval in Python and hand the final decision back."""

import json
import sys
from pathlib import Path

from workflow_sdk import HookReceipt, WorkflowApp, hook, step_id

app = WorkflowApp()


@app.step("step//./workflows/index//reserveInventory")
def reserve(document):
    raise AssertionError("the TypeScript worker already reserved inventory")


@app.step("step//./workflows/index//settleOrder")
async def settle(reservation, approved):
    print("Executing", step_id())
    assert approved
    return f"python:{reservation}"


@app.workflow("workflow//./workflows/index//approvalWorkflow")
async def approval(document):
    decision = hook(f"approval:{document}")
    reservation = await reserve(document)
    receipt = await decision
    status = await settle(reservation, receipt["approved"])
    return {"status": status, "reviewer": receipt["reviewer"]}


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    run_id = json.loads((directory / "handoff.json").read_text())["typescript"]
    before = app.replay(directory, run_id)
    result = app.continue_run(
        directory,
        run_id,
        expected_seq=before.seq,
        receipt=HookReceipt(
            "approval:typescript", {"approved": True, "reviewer": "ada"}, "review-1"
        ),
        max_steps=1,
    )
    print(result.status, result.seq, result.seq_in_band)
