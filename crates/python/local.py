# /// script
# requires-python = ">=3.12"
# dependencies = ["wasmtime==51.0.0", "cbor2==6.3.0"]
# ///
"""Start the approval workflow and exit once its hook is durable."""

import argparse
import json
from pathlib import Path

from workflow_sdk import LocalWorld, Session, Wasm, Workflow, native_module


async def approval(cx: Workflow, amount: int) -> int:
    adjustment = await cx.hook("approval")
    return await cx.step("save", amount + adjustment)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("wasm", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("amount", type=int)
    args = parser.parse_args()

    with LocalWorld(native_module(args.native), args.directory) as world:
        run = world.request(
            "start", workflow_name="workflow//./local//approval", input=args.amount
        )
        snapshot = world.request("load", **run)
        with Session(
            Wasm(args.wasm), lambda cx: approval(cx, snapshot["input"])
        ) as session:
            record = session.deliver([], {"now_ms": snapshot["now_ms"], "jobs": []})
            position = world.request(
                "commit_checkpoint", **run, expected_seq=snapshot["seq"], record=record
            )
    print(json.dumps({**run, "position": position}))


if __name__ == "__main__":
    main()
