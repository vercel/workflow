# /// script
# requires-python = ">=3.12"
# dependencies = ["wasmtime==51.0.0", "cbor2==6.3.0"]
# ///
"""Direct SQLite delivery and its explicit load/replay/commit control."""

import sys
from pathlib import Path
from time import perf_counter_ns as now

import cbor2
from extensions import Invoice
from workflow_sdk import Extensions, LocalWorld, Session, Typed, native_module


async def workflow(cx, argument):
    if isinstance(argument, str):
        return await cx.step("store", await cx.hook(argument))
    value = 0
    for _ in range(argument):
        value = await cx.step("next", value)
    await cx.sleep(0)
    return await cx.step("save", value)


def explicit_delivery(world, native, request, opaque):
    state = world.request("load", run_id=request["run_id"])
    with Session(
        Typed(native.Session, opaque=opaque), lambda cx: workflow(cx, state["input"])
    ) as session:
        record = session.deliver(
            state["history"], {"now_ms": state["now_ms"], "jobs": request["jobs"]}
        )
        cursor = world.request(
            "commit", run_id=request["run_id"], expected_seq=state["seq"], record=record
        )
        return {
            "cursor": cursor,
            "effects": record["effects"],
            "result": record["result"],
        }


def check_failed_replay(world, request):
    # The same handle must be available while a guest is running. Both
    # failures leave the original fence usable by the real workflow.
    async def fail(cx, token):
        assert request["run_id"] in world.request("active_runs")
        raise LookupError("guest failed")

    async def diverge(cx, token):
        return await cx.step("changed", await cx.hook(token))

    for fn, error, message in [
        (fail, LookupError, "guest failed"),
        (diverge, RuntimeError, "replay diverged"),
    ]:
        try:
            world.deliver(workflow=fn, **request)
        except error as exc:
            assert message in str(exc)
        else:
            raise AssertionError("failed replay committed a decision")


def check_recovery(world):
    """A failed warm activation cannot consume receipts or reuse its guest."""
    run = world.request("start", workflow_name="review", input=1)
    starts = []

    async def review(cx, argument):
        starts.append(argument)
        a, b = cx.hook("a"), cx.hook("b")
        first = await a
        second = await b
        if len(starts) == 1:
            raise LookupError("failed after receipt")
        return await cx.step("save", first + second + argument)

    def session():
        return world.session(**run, workflow_name="review", workflow=review)

    with session() as s:
        s.deliver()
        for token, value in [("b", 30), ("a", 11)]:
            world.request("resume", **run, token=token, resume_id=token, value=value)
        # Only one of the two receipts is selected. The second must survive
        # across the zero-effect commit without another SQLite event.
        applied = s.deliver(jobs=[{"receipt": 0}])
        assert not applied["effects"]
        try:
            s.deliver(jobs=[{"receipt": 1}])
        except LookupError as exc:
            assert "failed after receipt" in str(exc)
        else:
            raise AssertionError("lost guest exception")
        try:
            s.deliver(jobs=[{"receipt": 1}])
        except RuntimeError as exc:
            assert "closed" in str(exc)
        else:
            raise AssertionError("failed guest was reused")
    state = world.request("load", **run)
    assert state["seq"] == applied["cursor"]["seq"]
    assert state["receipts"] == [{"Hook": {"id": 1, "value": 30}}]
    assert starts == [1]
    with session() as recovered:
        saved = recovered.deliver(jobs=[{"receipt": 1}])
        assert saved["effects"] == [{"Step": {"id": 2, "name": "save", "input": 42}}]
        done = recovered.deliver(jobs=[{"Step": {"id": 2, "value": 42}}])
        assert done["result"] == 42
    assert starts == [1, 1]


def run_trial(native, key, trial):
    request = trial["request"]
    with LocalWorld(native, Path(trial["directory"])) as world:
        world.request("configure", format="cbor", compression="zstd", key=list(key))
        if trial.get("recovery"):
            check_recovery(world)
            return {}
        if trial.get("start"):
            run = world.request("start", workflow_name="archive", input="document")
            outcome = world.deliver(**run, workflow_name="archive", workflow=workflow)
            return {**run, "outcome": outcome}
        if trial.get("finish"):
            check_failed_replay(world, request)
            registry = Extensions()
            registry.register(
                "com.example.Invoice",
                1,
                Invoice,
                lambda v: {"lines": v.lines, "cents": v.cents},
                lambda data: Invoice(**data),
            )

            async def archive(cx, token):
                value = await cx.hook(token)
                assert isinstance(value, Invoice) and value.cents == 1200
                assert len(value.lines[-1]["contents"]) == 65536
                return await cx.step("store", value)

            return {
                "outcome": world.deliver(
                    workflow=archive, extensions=registry, **request
                )
            }
        opaque = request["workflow_name"] == "archive"
        if prime := trial.get("prime"):
            with world.session(
                request["run_id"], request["workflow_name"], workflow, opaque=opaque
            ) as session:
                prior = session.deliver(
                    jobs=prime["jobs"], expected_seq=prime["expected_seq"]
                )
                assert prior["cursor"]["seq"] == request["expected_seq"]
                if trial["retained"]:
                    start = now()
                    outcome = session.deliver(
                        jobs=request["jobs"], expected_seq=request["expected_seq"]
                    )
                    return {"outcome": outcome, "ns": now() - start}
        start = now()
        if trial["direct"]:
            outcome = world.deliver(workflow=workflow, opaque=opaque, **request)
        else:
            outcome = explicit_delivery(world, native, request, opaque)
        return {"outcome": outcome, "ns": now() - start}


if __name__ == "__main__":
    native = native_module(Path(sys.argv[1]))
    cfg = cbor2.loads(sys.stdin.buffer.read())
    rows = [run_trial(native, cfg["key"], t) for t in cfg["trials"]]
    sys.stdout.buffer.write(cbor2.dumps(rows))
