"""Experimental asyncio guest for the shared Rust core via WASM or PyO3."""

import asyncio
from collections.abc import Callable, Coroutine
from contextlib import AbstractContextManager
from copy import deepcopy
from importlib.machinery import ExtensionFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from typing import Any, Protocol

import cbor2


class UnknownExtension:
    """A portable value whose type or schema version has no local reader."""

    __slots__ = ("__descriptor",)

    def __init__(self, descriptor):
        # Preserve the whole subtree without invoking any nested revivers.
        self.__descriptor = deepcopy(descriptor)

    @property
    def type(self) -> str:
        return self.__descriptor["type"]

    @property
    def version(self) -> int:
        return self.__descriptor["version"]

    def __repr__(self):
        return f"UnknownExtension(type={self.type!r}, version={self.version})"

    def _forward(self):
        return deepcopy(self.__descriptor)


type Payload = (
    None
    | bool
    | int
    | float
    | str
    | bytes
    | UnknownExtension
    | list[Payload]
    | dict[str, Payload]
)


def native_module(path: Path):
    """Load Cargo's PyO3 library without installing a wheel."""
    loader = ExtensionFileLoader("workflow_core_bridge", str(path.resolve()))
    module = module_from_spec(spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class LocalWorld(AbstractContextManager):
    """One native SQLite connection shared across deliveries in this host."""

    def __init__(self, module, directory: Path):
        self._world = module.LocalWorld(str(directory))

    def request(self, op: str, **fields):
        data = b"W\x01" + cbor2.dumps({"op": op, **fields})
        return cbor2.loads(self._world.request(data))

    def session(
        self, run_id, workflow_name, workflow, *, extensions=None, opaque=False
    ):
        """Bind a native engine and a private asyncio loop to one run."""
        return LocalSession(
            self._world.session(opaque),
            run_id,
            workflow_name,
            workflow,
            extensions or Extensions(),
        )

    def deliver(
        self,
        run_id,
        workflow_name,
        workflow,
        *,
        jobs=(),
        expected_seq=None,
        extensions=None,
        opaque=False,
    ):
        """Replay one cold turn and return only committed effects and outcome.

        The workflow receives (context, stored_argument). A {"receipt": id}
        entry selects a durable hook by operation ID in the specified order.
        """
        with self.session(
            run_id, workflow_name, workflow, extensions=extensions, opaque=opaque
        ) as session:
            return session.deliver(jobs=jobs, expected_seq=expected_seq)

    def __exit__(self, *exc):
        self._world.close()


class Bridge(Protocol):
    def advance(self, data: bytes) -> bytes | bytearray: ...


class Typed:
    """Native callback transport. Opaque mode is for synchronous forwarding."""

    def __init__(self, create, *, opaque=False):
        self.create = create
        self.opaque = opaque

    def __call__(self):
        return self.create()


class Extensions:
    """Only explicitly registered types can run a Python reviver."""

    def __init__(self):
        self._writers = {}
        self._readers = {}

    def register(self, name, version, cls, reduce, revive):
        if cls in self._writers or (name, version) in self._readers:
            raise ValueError("duplicate extension")
        self._writers[cls] = (name, version, reduce)
        self._readers[name, version] = revive

    def reduce(self, value):
        if isinstance(value, UnknownExtension):
            return value._forward()
        entry = self._writers.get(type(value))
        if entry:
            name, version, reduce = entry
            return {
                "$workflow": "extension",
                "type": name,
                "version": version,
                "data": self.reduce(reduce(value)),
            }
        if isinstance(value, list):
            return [self.reduce(v) for v in value]
        if isinstance(value, dict):
            return {k: self.reduce(v) for k, v in value.items()}
        return value

    def revive(self, value):
        if isinstance(value, list):
            return [self.revive(v) for v in value]
        if not isinstance(value, dict):
            return value
        if value.get("$workflow") == "frame":
            raise ValueError("opaque frame requires its owning codec")
        if value.get("$workflow") == "extension":
            revive = self._readers.get((value["type"], value["version"]))
            if revive is None:
                return UnknownExtension(value)
            return revive(self.revive(value["data"]))
        return {k: self.revive(v) for k, v in value.items()}


class PayloadCodec:
    def __init__(self, bridge: Bridge, extensions: Extensions | None = None):
        self._bridge = bridge
        self._extensions = extensions or Extensions()

    def _call(self, operation, data):
        response = self._bridge.advance(operation + data)
        if response[0] != ord("V"):
            raise ValueError(response[1:].decode())
        return bytes(response[1:])

    def encode(self, value, format="cbor"):
        op = {"cbor": b"Pc", "devl": b"Pl"}[format]
        return self._call(op, cbor2.dumps(self._extensions.reduce(value)))

    def decode(self, data):
        value = cbor2.loads(self._call(b"Pd", data))
        return (
            None if value == {"$workflow": "null"} else self._extensions.revive(value)
        )

    def encode_bytes(self, data: bytes):
        return self._call(b"PB", data)

    def decode_bytes(self, data: bytes):
        return self._call(b"PY", data)


class Wasm:
    """Share compiled code, never a run's WebAssembly memory."""

    def __init__(self, wasm: Path):
        import wasmtime

        self.engine = wasmtime.Engine()
        self.module = wasmtime.Module.from_file(self.engine, wasm)

    def __call__(self) -> Bridge:
        return _WasmSession(self)


class _WasmSession:
    def __init__(self, core: Wasm):
        import wasmtime

        self.store = wasmtime.Store(core.engine)
        instance = wasmtime.Instance(self.store, core.module, [])
        exports = instance.exports(self.store)
        self._reserve = exports["reserve"]
        self._advance = exports["advance"]
        self._output = exports["output"]
        self._memory = exports["memory"]

    def advance(self, data: bytes) -> bytearray:
        ptr = self._reserve(self.store, len(data))
        self._memory.write(self.store, data, ptr)
        size = self._advance(self.store)
        start = self._output(self.store)
        # Memory may have grown. Copy the response before reusing the frame.
        return self._memory.read(self.store, start, start + size)


class _Loop(asyncio.BaseEventLoop):
    """Run only work made ready by this activation, without polling for I/O."""

    now_ms = 0

    def time(self) -> float:
        return self.now_ms / 1000

    def call_at(self, when, callback, *args, context=None):
        raise RuntimeError("use workflow.sleep(ms) for durable timers")

    def _run_once(self) -> None:
        # Keep asyncio's running-loop and contextvars handling in run_forever.
        # A callback may enqueue more work (gather, sleep(0), task wakeups).
        while self._ready:
            handle = self._ready.popleft()
            if not handle.cancelled():
                handle._run()
        self.stop()


class Workflow:
    def __init__(self, loop: _Loop, extensions: Extensions, *, sdk_history=False):
        self._extensions = extensions
        self._loop = loop
        self._calls: list[dict] = []
        self._waiting: dict[int, asyncio.Future] = {}
        self._first_id = 0
        self._sdk_history = sdk_history

    def _schedule(self, name, args, retries, delay_ms):
        if self._sdk_history:
            # The SDK logs a positional argument vector. Retry policy lives
            # with the step owner, not in a production workflow call.
            return self.step(name, list(args))
        if len(args) != 1:
            raise TypeError("a local step expects one argument")
        if retries:
            return self.retrying_step(name, args[0], retries, delay_ms)
        return self.step(name, args[0])

    @property
    def now_ms(self) -> int:
        return self._loop.now_ms

    def _request(self, call: dict) -> asyncio.Future:
        future = self._loop.create_future()
        self._waiting[self._first_id + len(self._calls)] = future
        self._calls.append(call)
        return future

    def step(self, name: str, value: Payload) -> asyncio.Future[Payload]:
        return self._request(
            {"Step": {"name": name, "input": self._extensions.reduce(value)}}
        )

    def sleep(self, delay_ms: int) -> asyncio.Future[None]:
        return self._request({"Sleep": {"delay_ms": delay_ms}})

    def hook(self, token: str) -> asyncio.Future[Payload]:
        return self._request({"Hook": {"token": token}})

    def retrying_step(
        self, name: str, value: Payload, max_retries: int, delay_ms: int
    ) -> asyncio.Future[Payload]:
        return self._request(
            {
                "RetryingStep": {
                    "name": name,
                    "input": self._extensions.reduce(value),
                    "max_retries": max_retries,
                    "delay_ms": delay_ms,
                }
            }
        )

    def _activate(
        self, first_id, now_ms, jobs, root: asyncio.Task[Payload], rejected=False
    ):
        self._first_id = first_id
        self._loop.now_ms = now_ms
        for job_id, value in jobs:
            if rejected:
                self._waiting.pop(job_id).set_exception(value)
                continue
            if value == {"$workflow": "null"}:
                value = None
            self._waiting.pop(job_id).set_result(self._extensions.revive(value))
        self._loop.run_forever()
        result = root.result() if root.done() else None
        # Let the driver release outgoing trees while this guest is parked.
        calls, self._calls = self._calls, []
        return calls, root.done(), self._extensions.reduce(result)


class _Guest(AbstractContextManager):
    """Scheduler lifetime shared by direct World and explicit session drivers."""

    def __init__(self, extensions, *, sdk_history=False):
        self._loop = _Loop()
        self._guest = Workflow(self._loop, extensions, sdk_history=sdk_history)

    def start(self, workflow):
        self._root = self._loop.create_task(workflow(self._guest))

    def _callback(self, first_id, now_ms, jobs, rejected=False):
        return self._guest._activate(first_id, now_ms, jobs, self._root, rejected)

    def failed_with(self, error):
        return (
            self._root.done()
            and not self._root.cancelled()
            and self._root.exception() is error
        )

    def __exit__(self, *exc):
        # Discard suspended tasks without submitting a new turn to Rust.
        try:
            pending = asyncio.all_tasks(self._loop)
            for task in pending:
                task.cancel()
            if pending:
                self._loop.run_forever()
        finally:
            self._loop.close()


class LocalSession(AbstractContextManager):
    """Replay once, then deliver only new turns until closed or invalidated."""

    def __init__(self, native, run_id, name, workflow, registry):
        self._native = native
        self._run = {"run_id": run_id, "workflow_name": name}
        self._workflow = workflow
        self._registry = registry
        self._guest = _Guest(registry)
        self._busy = False

    def _initialize(self, argument):
        self._guest.start(
            lambda cx: self._workflow(cx, self._registry.revive(argument))
        )

    def deliver(self, *, jobs=(), expected_seq=None):
        if self._busy or self._native is None:
            raise RuntimeError("local session busy or closed")
        self._busy = True
        keep = False
        try:
            request = cbor2.dumps(
                {**self._run, "jobs": jobs, "expected_seq": expected_seq}
            )
            outcome = cbor2.loads(
                self._native.deliver(request, self._initialize, self._guest._callback)
            )
            keep = outcome["result"] is None and "terminal" not in outcome
            return outcome
        finally:
            self._busy = False
            if not keep:
                self.close()

    def close(self):
        if self._busy:
            raise RuntimeError("local session busy")
        if self._native is not None:
            self._native = None
            guest, self._guest = self._guest, None
            guest.__exit__(None, None, None)

    def __exit__(self, *exc):
        self.close()


class Session(_Guest):
    """One synchronous host driver per workflow, with a private asyncio loop."""

    def __init__(
        self,
        core: Callable[[], Bridge],
        workflow: Callable[[Workflow], Coroutine[Any, Any, Payload]],
        extensions: Extensions | None = None,
    ):
        self._bridge = core()
        self._typed = core if isinstance(core, Typed) else None
        super().__init__(extensions or Extensions())
        self.start(workflow)

    def deliver(self, history: list[dict], turn: dict) -> dict:
        """Pass a committed prefix only on a fresh session. Rust drives replay."""
        message = {"Deliver": {"history": history, "turn": turn}}
        if self._typed:
            frame = self._bridge.drive(
                cbor2.dumps([2, message]), self._callback, self._typed.opaque
            )
            return cbor2.loads(frame[1:])
        while True:
            data = cbor2.dumps([2, message])
            frame = self._bridge.advance(data)
            if frame[0] == ord("G"):
                activation = cbor2.loads(frame[1:])["Activate"]
                turn = activation["turn"]
                calls, done, result = self._callback(
                    activation["first_id"],
                    turn["now_ms"],
                    [(j["id"], j["value"]) for j in turn["jobs"]],
                )
                if done and result is None:
                    result = {"$workflow": "null"}
                message = {"Reply": {"calls": calls, "result": result}}
            elif frame[0] == ord("H"):
                return cbor2.loads(frame[1:])
            elif frame[0] == ord("E"):
                raise RuntimeError(frame[1:].decode())
            else:
                raise RuntimeError("unknown Workflow Core frame")

    def __exit__(self, *exc):
        try:
            super().__exit__(*exc)
        finally:
            if isinstance(self._bridge, _WasmSession):
                self._bridge.store.close()
            del self._bridge
