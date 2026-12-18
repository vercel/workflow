# /// script
# requires-python = ">=3.12"
# dependencies = ["wasmtime==51.0.0", "cbor2==6.3.0"]
# ///
"""Conformance and timings for an asyncio guest driving the shared WASM core."""

import argparse
import asyncio
import base64
import json
import os
import platform
import sys
from functools import partial
from importlib.metadata import version
from pathlib import Path
from time import perf_counter_ns as now

import cbor2
from workflow_sdk import Session, Typed, Wasm, Workflow, native_module

FIXTURES = Path(__file__).resolve().parents[1] / "sdk" / "fixtures"


async def reverse_join(cx: Workflow) -> int:
    a, b = await asyncio.gather(cx.step("lookup", 1), cx.step("lookup", 2))
    await cx.sleep(1000)
    return await cx.step("save", a * 100 + b + cx.now_ms)


async def observe(cx: Workflow) -> int:
    first = cx.step("first", 1)
    stopped = False

    def on_stop(_):
        nonlocal stopped
        stopped = True

    cx.step("stop", 2).add_done_callback(on_stop)
    await first
    await asyncio.sleep(0)
    return await cx.step("save", int(stopped))


async def sequential(cx: Workflow, count: int) -> int:
    value = 0
    for _ in range(count):
        value = await cx.step("next", value)
    await cx.sleep(1000)
    return await cx.step("save", value)


async def control(cx: Workflow) -> int:
    value = await cx.hook("approval")
    return await cx.retrying_step("save", value, max_retries=1, delay_ms=25)


async def store(cx: Workflow):
    return await cx.step("store", await cx.hook("document"))


def verify_cuts(core, workflow, trace):
    # Every prefix is a possible crash point, including commandless turns.
    for cut in range(len(trace)):
        with Session(core, workflow) as session:
            history = trace[:cut]
            for expected in trace[cut:]:
                actual = session.deliver(history, expected["turn"])
                assert actual == expected, (cut, actual, expected)
                history = []


def verify(core, golden):
    verify_cuts(core, reverse_join, golden)
    for trace in json.loads(
        (FIXTURES / "activation-boundaries.json").read_text()
    ).values():
        verify_cuts(core, observe, trace)
    for trace in json.loads((FIXTURES / "control.json").read_text()).values():
        verify_cuts(core, control, trace)

    def fixture_value(obj):
        if obj.get("$workflow") == "bytes":
            return base64.b64decode(obj["value"])
        return obj

    for trace in json.loads(
        (FIXTURES / "payloads.json").read_text(), object_hook=fixture_value
    ).values():
        verify_cuts(core, store, trace)

    changed = json.loads((FIXTURES / "reverse-join.json").read_text())
    changed[0]["effects"][0]["Step"]["input"] += 1
    for prefix, turn, reason in [
        (changed[:3], golden[3]["turn"], "replay diverged"),
        (golden[:3], {**golden[3]["turn"], "now_ms": 1019}, "timer fired early"),
    ]:
        with Session(core, reverse_join) as session:
            try:
                session.deliver(prefix, turn)
            except RuntimeError as error:
                assert reason in str(error), error
            else:
                raise AssertionError(f"core accepted invalid history: {reason}")


def run(core, restore):
    log, ready, history = [], [], []
    turn = {"now_ms": 0, "jobs": []}
    while True:
        with Session(core, reverse_join) as session:
            while True:
                record = session.deliver(history, turn)
                history = []
                log.append(record)
                if record["result"] is not None:
                    return log
                next_time = turn["now_ms"] + 10
                for effect in record["effects"]:
                    if "Step" in effect:
                        step = effect["Step"]
                        value = step["input"] + (10 if step["name"] == "lookup" else 0)
                        ready.append({"Step": {"id": step["id"], "value": value}})
                    else:
                        timer = effect["Arm"]
                        next_time = timer["deadline_ms"]
                        ready.append({"Timer": {"id": timer["id"]}})
                job = ready.pop()  # LIFO, so lookup B completes before A.
                turn = {"now_ms": next_time, "jobs": [job]}
                if restore and "Timer" in job:
                    history = log
                    break


def measure_trace(bindings, golden):
    for round_num in range(36):
        for restore in (False, True):
            for name, core in bindings:
                start = now()
                result = run(core, restore)
                elapsed = now() - start
                assert result == golden
                if round_num >= 6:
                    yield {"name": name, "restore": restore, "ns": elapsed}
        bindings.reverse()


def sample_history(core, turns, timer, save):
    n = len(turns) - 1
    workflow = partial(sequential, count=n)
    times = {"size": n}
    start = now()
    with Session(core, workflow) as live:
        times["setupNs"] = now() - start
        records = [live.deliver([], turns[0])]
        start = now()
        for i in range(1, n + 1):
            records.append(live.deliver([], turns[i]))
        times["prefixNs"] = now() - start
        start = now()
        retained = live.deliver([], timer)
        times["retainedNs"] = now() - start
        assert retained == save
    for i, record in enumerate(records):
        effect = (
            {"Step": {"id": i, "name": "next", "input": i}}
            if i < n
            else {"Arm": {"id": i, "deadline_ms": n + 1000}}
        )
        assert record == {"turn": turns[i], "effects": [effect], "result": None}
    with Session(core, workflow) as fresh:
        start = now()
        recovered = fresh.deliver(records, timer)
        times["replayNs"] = now() - start
        assert recovered == save
    return times


def measure_history(bindings, check):
    rounds = 1 if check else int(os.getenv("BENCH_ITERATIONS", "5"))
    sizes = [int(s) for s in os.getenv("BENCH_LOG_SIZES", "0,100,1000,2000").split(",")]
    if rounds < 1 or not all(0 <= n <= 100_000 for n in sizes):
        raise ValueError("expected positive rounds and prefix lengths in 0..100000")
    for n in sizes:
        turns = [{"now_ms": 0, "jobs": []}] + [
            {"now_ms": i, "jobs": [{"Step": {"id": i - 1, "value": i}}]}
            for i in range(1, n + 1)
        ]
        timer = {"now_ms": n + 1000, "jobs": [{"Timer": {"id": n}}]}
        save = {
            "turn": timer,
            "effects": [{"Step": {"id": n + 1, "name": "save", "input": n}}],
            "result": None,
        }
        for iteration in range(rounds + 1):
            bindings.reverse()
            for name, core in bindings:
                times = sample_history(core, turns, timer, save)
                if iteration:
                    yield {"name": name, **times}


def verify_typed(native):
    async def stale(cx):
        original = await cx.hook("document")
        await cx.step("store", original)
        return original

    typed = Typed(native, opaque=True)
    frame = {"$workflow": "frame", "value": b"priv\x00unknown"}
    step = {"$workflow": "frame", "value": b"priv\x00second"}
    for workflow in (store, stale):
        with Session(typed, workflow) as session:
            session.deliver([], {"now_ms": 0, "jobs": []})
            pending = session.deliver(
                [], {"now_ms": 1, "jobs": [{"Hook": {"id": 0, "value": frame}}]}
            )
            assert pending["effects"][0]["Step"]["input"] == frame
            turn = {"now_ms": 2, "jobs": [{"Step": {"id": 1, "value": step}}]}
            if workflow is store:
                assert session.deliver([], turn)["result"] == step
            else:
                try:
                    session.deliver([], turn)
                except ValueError as error:
                    assert "expired payload handle" in str(error)
                else:
                    raise AssertionError("stale input resolved to a different job")

    async def fail(cx):
        raise LookupError("guest failure")

    with Session(Typed(native), fail) as session:
        try:
            session.deliver([], {"now_ms": 0, "jobs": []})
        except LookupError as error:
            assert str(error) == "guest failure"
        else:
            raise AssertionError("lost guest exception")


def native_cases(native, check):
    cases = cbor2.loads(sys.stdin.buffer.read())
    rounds = 1 if check else int(os.getenv("BENCH_ITERATIONS", "30"))
    for case in cases:
        steps = case.get("steps")
        fn = store if steps is None else partial(sequential, count=steps)
        bindings = [("cbor", native), ("callback", Typed(native))]
        if steps is None:
            bindings.append(("opaque", Typed(native, opaque=True)))
        for i in range(-5, rounds):
            bindings.append(bindings.pop(0))
            for label, core in bindings:
                with Session(core, fn) as s:
                    start = now()
                    actual = s.deliver(case["history"], case["expected"]["turn"])
                    elapsed = now() - start
                assert actual == case["expected"], (case["name"], label)
                if i >= 0:
                    yield {"name": case["name"], "binding": label, "ns": elapsed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wasm", type=Path)
    parser.add_argument("--native", type=Path)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--history", action="store_true")
    parser.add_argument("--native-cases", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        parser.error("conformance checks require Python assertions")
    if args.native_cases:
        native = native_module(args.native).Session
        print(json.dumps(list(native_cases(native, args.check))))
        return
    bindings = [("python-wasm", Wasm(args.wasm))]
    if args.native:
        native = native_module(args.native).Session
        verify_typed(native)
        bindings.extend([("python-pyo3", native), ("python-typed", Typed(native))])
    golden = json.loads((FIXTURES / "reverse-join.json").read_text())
    for _, core in bindings:
        verify(core, golden)
    if args.history:
        rows = list(measure_history(bindings, args.check))
    elif args.check:
        for _, core in bindings:
            for restore in (False, True):
                assert run(core, restore) == golden
        rows = []
    else:
        rows = list(measure_trace(bindings, golden))
    print(
        json.dumps(
            {
                "python": platform.python_version(),
                "wasmtime": version("wasmtime"),
                "samples": rows,
            }
        )
    )


if __name__ == "__main__":
    main()
