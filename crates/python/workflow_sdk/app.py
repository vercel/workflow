"""Workflow registration and synchronous delivery of committed work."""

import asyncio
from collections.abc import Callable
from contextlib import (
    AbstractContextManager,
    ExitStack,
    closing,
    contextmanager,
    nullcontext,
)
from contextvars import ContextVar, copy_context
from dataclasses import dataclass, field
from functools import wraps
from inspect import iscoroutinefunction
from pathlib import Path
from typing import Any, Protocol

import cbor2

from .runtime import Extensions, LocalWorld, Workflow, _Guest


class DeliverySession(Protocol):
    """Commit a host-selected turn or reject it at a stale sequence."""

    def deliver(self, *, jobs, expected_seq: int) -> dict: ...


class World(Protocol):
    """Host operations used by the turn-based Python worker."""

    def request(self, op: str, **fields) -> Any: ...

    def session(
        self, run_id, workflow_name, workflow, *, extensions
    ) -> AbstractContextManager[DeliverySession]: ...


class WorkflowError(Exception):
    """Portable SDK error. No class is imported by its recorded name."""

    def __init__(self, message: str, *, name: str = "Error"):
        super().__init__(message)
        self.name = name
        self.message = message
        self.retry_after_ms: int | None = None


class RetryableError(WorkflowError):
    """Ask the engine to apply the registered step retry policy."""

    def __init__(self, message: str = ""):
        super().__init__(message, name="RetryableError")


class FatalError(WorkflowError):
    """Fail a step immediately and reject its awaitable in the workflow."""

    def __init__(self, message: str):
        super().__init__(message, name="FatalError")


def _failure(error: BaseException, depth=0):
    if depth >= 16:
        raise ValueError("workflow error cause chain too deep")
    name = error.name if isinstance(error, WorkflowError) else type(error).__name__
    value = {"name": name, "message": str(error)}
    if isinstance(error, WorkflowError) and error.retry_after_ms is not None:
        value["retryAfter"] = error.retry_after_ms
    if error.__cause__ is not None:
        value["cause"] = _failure(error.__cause__, depth + 1)
    return value


def _exception(value) -> WorkflowError:
    if value["name"] == "FatalError":
        error = FatalError(value["message"])
    elif value["name"] == "RetryableError":
        error = RetryableError(value["message"])
        error.retry_after_ms = value.get("retryAfter")
    else:
        error = WorkflowError(value["message"], name=value["name"])
    if "cause" in value:
        error.__cause__ = _exception(value["cause"])
    return error


@dataclass(frozen=True)
class Run:
    id: str
    status: str
    output: Any = None
    error: str | None = None
    hooks: tuple[str, ...] = ()
    wake_at_ms: int | None = None


@dataclass(frozen=True)
class ReplayReport:
    """Read-only comparison with a TypeScript SDK log, never a commit."""

    run_id: str
    workflow_name: str
    spec_version: int
    seq: int
    status: str
    has_output: bool
    output: Any
    pending: list[dict]
    proposed: list[dict]
    order: list[int]
    activations: list[int]
    starts: int
    retries: int
    inert: int
    abandoned: int
    error: WorkflowError | None = None


@dataclass(frozen=True)
class RunInfo:
    """Identity and lifecycle without any workflow payloads."""

    run_id: str
    workflow_name: str
    deployment_id: str
    spec_version: int
    status: str


class VercelWriteError(RuntimeError):
    """A rejected or unconfirmed Vercel API write. Recover by run ID."""

    def __init__(self, run_id: str, operation: str, code: str, status: int | None):
        self.run_id = run_id
        self.operation = operation
        self.code = code
        self.status = status
        detail = f" (HTTP {status})" if status else ""
        super().__init__(f"Vercel {operation} for {run_id}: {code}{detail}")


class VercelWorld:
    """Project-scoped Vercel API. Supply a deployment ID to enable writes.

    run_ahead=(step_name, depth) explicitly authorizes replay-safe bodies.
    turbo=False waits for run_started before deterministic activation too.
    Leave turbo unset to use Core's normal first-delivery plan.
    """

    def __init__(
        self,
        *,
        project_id: str,
        team_id: str,
        environment: str = "production",
        deployment_id: str | None = None,
        region: str = "iad1",
        namespace: str | None = None,
        consumer_group: str = "default",
        visibility_timeout_seconds: int = 300,
        token: str | None = None,
        api_url: str | None = None,
        trace_context: dict[str, str] | None = None,
        run_ahead: tuple[str, int] | None = None,
        turbo: bool | None = None,
    ):
        from . import workflow_core_bridge

        self._deployment_id = deployment_id
        self.region = region
        self.namespace = namespace
        self.consumer_group = consumer_group
        self.visibility_timeout_seconds = visibility_timeout_seconds
        self._client = workflow_core_bridge.VercelConnection(
            project_id,
            team_id,
            environment,
            token,
            api_url,
            trace_context or {},
            deployment_id,
        )
        if run_ahead is not None:
            self._client = self._client.with_run_ahead(*run_ahead)
        if turbo is not None:
            self._client = self._client.with_turbo(turbo)

    @property
    def deployment_id(self) -> str | None:
        return self._deployment_id

    def get_run(self, run_id: str) -> RunInfo:
        """Read run metadata without loading events or resolving a key."""
        _require_idle_thread()
        return RunInfo(*self._client.get_run(run_id))

    def wake_pending(self, run_id: str) -> None:
        """Send a wake for an existing pending run after uncertain admission."""
        _require_idle_thread()
        self._client.wake_pending(run_id)


@dataclass(frozen=True)
class PostgresWorld:
    """Scope SDK admission, queue delivery and replay to a Postgres deployment."""

    url: str = field(repr=False)
    job_prefix: str = "workflow_"
    deployment_id: str | None = None
    namespace: str | None = None


def _target(world: str | Path | PostgresWorld | VercelWorld):
    if isinstance(world, VercelWorld):
        return nullcontext(world._client)
    if isinstance(world, PostgresWorld):
        from . import workflow_core_bridge

        return closing(
            workflow_core_bridge.PostgresConnection(
                world.url, world.job_prefix, world.deployment_id
            )
        )
    return nullcontext(str(world))


@dataclass(frozen=True)
class JobResult:
    """One queue delivery, including handoffs and terminal duplicates."""

    run_id: str
    status: str
    step_ids: tuple[str, ...] = ()
    output: Any = None
    waiting_for: str | None = None
    wake_at_ms: int | None = None
    error: WorkflowError | None = None
    pending_hooks: tuple[str, ...] = ()


@dataclass(frozen=True)
class PreparedResume:
    """One in-memory submission, pinned to the original hook and payload."""

    run_id: str
    resume_id: str
    _send: Callable[[], str] = field(repr=False)

    def send(self) -> str:
        """Submit once and return the durable event ID. Retry on the same object."""
        _require_idle_thread()
        return self._send()


@dataclass(frozen=True)
class HookReceipt:
    token: str
    value: Any
    resume_id: str


@dataclass(frozen=True)
class HandoffResult:
    """The last committed cursor and steps executed during this handoff."""

    run_id: str
    seq: int
    seq_in_band: int
    step_ids: tuple[str, ...]
    status: str
    output: Any = None
    waiting_for: str | None = None
    error: WorkflowError | None = None


def _require_idle_thread():
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return
    raise RuntimeError("use asyncio.to_thread to drive a workflow")


_active = ContextVar[tuple["WorkflowApp", Workflow]]("workflow")
_step_id = ContextVar[str]("step_id")
_step_attempt = ContextVar[int]("step_attempt")


def _context():
    active = _active.get(None)
    if active is None:
        raise RuntimeError("expected an active workflow")
    return active


def step_id() -> str:
    """Stable idempotency key across attempts of the same step."""
    key = _step_id.get(None)
    if key is None:
        raise RuntimeError("expected an executing step")
    return key


def step_attempt() -> int:
    """One-based number of the current committed step start."""
    attempt = _step_attempt.get(None)
    if attempt is None:
        raise RuntimeError("expected an executing step")
    return attempt


def hook(token: str):
    return _context()[1].hook(token)


def sleep(delay_ms: int):
    return _context()[1].sleep(delay_ms)


def now_ms() -> int:
    return _context()[1].now_ms


class WorkflowApp:
    """A registry of stable workflow and step names for one application."""

    def __init__(self, *, extensions: Extensions | None = None):
        self.extensions = extensions or Extensions()
        self._workflows = {}
        self._names = {}
        self._steps = {}
        self._policies = {}

    def workflow(self, name: str):
        def register(fn):
            if not iscoroutinefunction(fn):
                raise TypeError("a workflow must be an async function")
            if not name or name in self._workflows or fn in self._names:
                raise ValueError(f"missing or duplicate workflow name: {name!r}")

            async def invoke(cx, *args):
                token = _active.set((self, cx))
                try:
                    return await fn(*args)
                finally:
                    _active.reset(token)

            self._workflows[name] = invoke
            self._names[fn] = name
            return fn

        return register

    def step(self, name: str, *, retries: int = 0, delay_ms: int = 0):
        if (
            type(retries) is not int
            or not 0 <= retries < 2**31 - 1
            or type(delay_ms) is not int
            or not 0 <= delay_ms < 2**53
        ):
            raise ValueError("invalid retry policy")

        def register(fn):
            if not name or name in self._steps:
                raise ValueError(f"missing or duplicate step name: {name!r}")
            self._steps[name] = fn
            self._policies[name] = (retries, delay_ms)

            @wraps(fn)
            def schedule(*args, **kwargs):
                app, cx = _context()
                if app is not self:
                    raise RuntimeError("step belongs to another workflow app")
                if kwargs:
                    if args or kwargs.keys() != {"value"}:
                        raise TypeError("expected positional step arguments")
                    args = (kwargs["value"],)
                return cx._schedule(name, args, retries, delay_ms)

            return schedule

        return register

    @contextmanager
    def local(self, directory: str | Path):
        """Open the Rust SQLite World bundled in the Python wheel."""
        from . import workflow_core_bridge

        with LocalWorld(workflow_core_bridge, Path(directory)) as world:
            yield Client(self, world)

    @contextmanager
    def _sdk_guest(self):
        with ExitStack() as stack:
            guest = None

            def initialize(name, args):
                nonlocal guest
                workflow = self._workflows.get(name)
                if workflow is None:
                    raise LookupError(f"unregistered workflow: {name}")
                # Each coalesced rerun starts from the new committed prefix.
                # Release the old coroutine and scheduler as a single unit.
                stack.close()
                guest = stack.enter_context(_Guest(self.extensions, sdk_history=True))
                guest.start(lambda cx: workflow(cx, *self.extensions.revive(args)))

            def callback(first_id, now, jobs, rejected):
                if rejected:
                    [(op, error)] = jobs
                    jobs = [(op, _exception(error))]
                try:
                    return (*guest._callback(first_id, now, jobs, rejected), None)
                except Exception as exc:
                    # Only a rejection of the workflow task is an application
                    # failure. Scheduler and payload conversion errors escape.
                    if not guest.failed_with(exc):
                        raise
                    return [], False, None, _failure(exc)

            yield initialize, callback

    def replay(
        self,
        directory: str | Path | PostgresWorld | VercelWorld,
        run_id: str,
        *,
        through: int | None = None,
        key: bytes | None = None,
    ) -> ReplayReport:
        """Verify an SDK history through an inclusive physical slot.

        The guest runs workflow code only. No application step body, queue,
        or writer is available on this path.
        """
        from . import workflow_core_bridge

        _require_idle_thread()
        with _target(directory) as target, self._sdk_guest() as (initialize, callback):
            frame = workflow_core_bridge.replay_local(
                target, run_id, initialize, callback, through, key
            )
        workflow_name, version, seq, report = cbor2.loads(frame)
        result = report.pop("result")
        error = report.pop("error", None)
        return ReplayReport(
            run_id=run_id,
            workflow_name=workflow_name,
            spec_version=version,
            seq=seq,
            has_output=result is not None,
            output=None
            if result == {"$workflow": "null"}
            else self.extensions.revive(result),
            error=None if error is None else _exception(error),
            **report,
        )

    def _execute_sdk_step(self, name, correlation_id, attempt, args, *, queued=False):
        fn = self._steps[name]
        args = self.extensions.revive(args)
        token = _step_id.set(correlation_id)
        attempt_token = _step_attempt.set(attempt)
        try:
            result = asyncio.run(fn(*args)) if iscoroutinefunction(fn) else fn(*args)
        except FatalError as exc:
            return "failed", _failure(exc)
        except RetryableError as exc:
            if not queued:
                raise
            return "retry", _failure(exc)
        finally:
            _step_id.reset(token)
            _step_attempt.reset(attempt_token)
        return "completed", self.extensions.reduce(result)

    def start(
        self,
        world: PostgresWorld | VercelWorld,
        workflow: Callable | str,
        *args,
        runtime: str = "node",
        spec_version: int = 9,
        key_for_run: Callable[[str], bytes | None] | None = None,
    ) -> str:
        """Create an SDK run and publish its first queue message."""
        _require_idle_thread()
        if isinstance(world, VercelWorld):
            if not world.deployment_id:
                raise TypeError("VercelWorld is read-only without a deployment ID")
            if key_for_run is not None:
                raise ValueError("VercelWorld resolves the deployment's run key")
            name = workflow if isinstance(workflow, str) else self._names.get(workflow)
            if not name:
                raise ValueError(
                    "expected a deployed workflow name or a registered workflow"
                )
            return world._client.start(
                name,
                self.extensions.reduce(list(args)),
                (runtime, spec_version, world.region, world.namespace),
            )
        if workflow not in self._names:
            raise ValueError("workflow not registered with this app")
        if not isinstance(world, PostgresWorld):
            raise TypeError("expected a PostgresWorld")
        with _target(world) as db:
            return db.start(
                self._names[workflow],
                self.extensions.reduce(list(args)),
                (runtime, spec_version, world.namespace),
                key_for_run,
            )

    def prepare_resume(
        self, world: PostgresWorld | VercelWorld, token: str, value: Any
    ) -> PreparedResume:
        """Resolve a one-shot hook and encode its value without submitting it.

        Keep the result until send() succeeds. A retry must use the same
        sealed bytes even if the token has since been reassigned.
        """
        _require_idle_thread()
        if not isinstance(world, (PostgresWorld, VercelWorld)):
            raise TypeError("expected a PostgresWorld or VercelWorld")
        if not isinstance(token, str) or not token:
            raise ValueError("expected a nonempty hook token")
        payload = self.extensions.reduce(value)
        with _target(world) as client:
            run_id, resume_id, handle = client.prepare_resume(
                token, payload, world.namespace
            )
        if isinstance(world, VercelWorld):
            return PreparedResume(run_id, resume_id, handle.send)

        def send():
            with _target(world) as db:
                return db.send_resume(handle)

        return PreparedResume(run_id, resume_id, send)

    def work_once(
        self,
        world: PostgresWorld | VercelWorld,
        *,
        max_steps: int = 32,
        max_concurrency: int = 8,
        key_for_run: Callable[[str], bytes | None] | None = None,
    ) -> JobResult | None:
        """Drive one registered queue message. Return None when idle.

        max_steps bounds all body starts in this delivery. max_concurrency
        bounds one group of independent steps. Bodies may run on separate
        threads; the workflow itself stays on its private asyncio loop.
        """
        _require_idle_thread()
        if not isinstance(world, (PostgresWorld, VercelWorld)):
            raise TypeError("expected a PostgresWorld or VercelWorld")
        if type(max_steps) is not int or max_steps <= 0:
            raise ValueError("max_steps must be a positive integer")
        if type(max_concurrency) is not int or not 1 <= max_concurrency <= 64:
            raise ValueError("max_concurrency must be between 1 and 64")
        # Native body threads inherit the host's context, never the guest
        # task's scheduling context or another step's idempotency key.
        context = copy_context()

        def execute(name, correlation_id, attempt, args):
            return context.copy().run(
                self._execute_sdk_step, name, correlation_id, attempt, args, queued=True
            )

        with _target(world) as db, self._sdk_guest() as (initialize, callback):
            registry = (list(self._workflows), self._policies)
            limits = (max_steps, max_concurrency)
            callbacks = (initialize, callback, execute)
            if isinstance(world, VercelWorld):
                if not world.deployment_id:
                    raise TypeError("VercelWorld is read-only without a deployment ID")
                if key_for_run is not None:
                    raise ValueError("VercelWorld resolves the deployment's run key")
                routing = (
                    world.region,
                    world.namespace,
                    world.consumer_group,
                    world.visibility_timeout_seconds,
                )
                frame = db.work_once(registry, routing, limits, callbacks)
            else:
                frame = db.work_once(
                    registry, world.namespace, limits, callbacks, key_for_run
                )
        if frame is None:
            return None
        run_id, outcome, forwarded = cbor2.loads(frame)
        if forwarded is not None:
            return JobResult(run_id, "forwarded", wake_at_ms=forwarded)
        if outcome is None:
            return JobResult(run_id, "ignored")
        steps = tuple(outcome.get("step_ids", ()))
        hooks = tuple(outcome.get("pending_hooks", ()))
        action = outcome["action"]
        if action == "Yielded":
            return JobResult(run_id, "yielded", steps, pending_hooks=hooks)
        if action == "Ignored":
            return JobResult(run_id, "ignored")
        if "Dispatched" in action:
            return JobResult(run_id, "dispatched", steps, pending_hooks=hooks)
        if "Retrying" in action:
            return JobResult(
                run_id,
                "retrying",
                steps,
                wake_at_ms=action["Retrying"]["wake_at_ms"],
                pending_hooks=hooks,
            )
        if "Step" in action:
            return JobResult(run_id, "stepped", steps)
        if "Waiting" in action:
            return JobResult(
                run_id,
                "waiting",
                steps,
                waiting_for=action["Waiting"],
                pending_hooks=hooks,
            )
        if "Sleeping" in action:
            return JobResult(
                run_id,
                "sleeping",
                steps,
                wake_at_ms=action["Sleeping"]["wake_at_ms"],
                pending_hooks=hooks,
            )
        if "Failed" in action:
            return JobResult(
                run_id, "failed", steps, error=_exception(action["Failed"])
            )
        if "Completed" in action:
            output = action["Completed"]
            return JobResult(
                run_id,
                "completed",
                steps,
                output=None
                if output == {"$workflow": "null"}
                else self.extensions.revive(output),
            )
        raise RuntimeError("unknown queue delivery outcome")

    def continue_run(
        self,
        directory: str | Path | PostgresWorld | VercelWorld,
        run_id: str,
        *,
        expected_seq: int,
        receipt: HookReceipt | None = None,
        max_steps: int | None = None,
        key: bytes | None = None,
    ) -> HandoffResult:
        """Continue a paused SDK run at an observed slot.

        Stop the other worker first. A step limit returns control after
        the last selected body commits, before the next workflow decision.
        """
        _require_idle_thread()
        if isinstance(directory, VercelWorld) and not directory.deployment_id:
            raise TypeError("VercelWorld is read-only without a deployment ID")
        if max_steps is not None and (
            type(max_steps) is not int
            or max_steps < 0
            or (max_steps == 0 and receipt is None)
        ):
            raise ValueError(
                "max_steps must be a positive integer or zero with a receipt"
            )
        request = {"run_id": run_id, "expected_seq": expected_seq}
        if receipt is not None:
            request["receipt"] = {
                "token": receipt.token,
                "value": self.extensions.reduce(receipt.value),
                "resume_id": receipt.resume_id,
            }
        with _target(directory) as target:
            return self._drive_sdk(target, request, max_steps, key)

    def _drive_sdk(self, target, request, max_steps, key):
        from . import workflow_core_bridge

        run_id = request["run_id"]
        steps = []
        while True:
            with self._sdk_guest() as (initialize, callback):
                frame = workflow_core_bridge.continue_local(
                    target,
                    cbor2.dumps(request),
                    initialize,
                    callback,
                    self._execute_sdk_step,
                    key,
                )
            outcome = cbor2.loads(frame)
            cursor, action = outcome["cursor"], outcome["action"]
            if action == "Started":
                request["expected_seq"] = cursor["seq"]
                continue
            if action == "Received":
                del request["receipt"]
            elif "Step" in action:
                steps.append(action["Step"])
            elif "Failed" in action:
                return HandoffResult(
                    run_id,
                    **cursor,
                    step_ids=tuple(steps),
                    status="failed",
                    error=_exception(action["Failed"]),
                )
            elif "Completed" in action:
                result = action["Completed"]
                return HandoffResult(
                    run_id,
                    **cursor,
                    step_ids=tuple(steps),
                    status="completed",
                    output=None
                    if result == {"$workflow": "null"}
                    else self.extensions.revive(result),
                )
            elif "Waiting" in action:
                return HandoffResult(
                    run_id,
                    **cursor,
                    step_ids=tuple(steps),
                    status="running",
                    waiting_for=action["Waiting"],
                )
            else:
                raise RuntimeError("unknown SDK handoff action")
            if len(steps) == max_steps:
                return HandoffResult(
                    run_id, **cursor, step_ids=tuple(steps), status="running"
                )
            request["expected_seq"] = cursor["seq"]


class Client:
    """Drive one run on a thread without another running event loop."""

    def __init__(self, app: WorkflowApp, world: World):
        self._app = app
        self._world = world

    def start(self, workflow: Callable, value: Any) -> str:
        name = self._app._names.get(workflow)
        if name is None:
            raise ValueError("workflow not registered with this app")
        return self._world.request(
            "start", workflow_name=name, input=self._app.extensions.reduce(value)
        )["run_id"]

    def resume(self, run_id: str, token: str, value: Any, *, resume_id: str) -> None:
        self._world.request(
            "resume",
            run_id=run_id,
            token=token,
            resume_id=resume_id,
            value=self._app.extensions.reduce(value),
        )

    def active_runs(self) -> list[str]:
        return self._world.request("active_runs")

    def get(self, run_id: str) -> Run:
        return self._view(run_id, self._world.request("work", run_id=run_id))

    def _revive(self, value):
        if value == {"$workflow": "null"}:
            return None
        return self._app.extensions.revive(value)

    def _view(self, run_id, state):
        hooks = []
        deadlines = []
        for effect in state["pending"]:
            if "Listen" in effect:
                hooks.append(effect["Listen"]["token"])
            elif timer := effect.get("Arm") or effect.get("RetryAt"):
                deadlines.append(timer["deadline_ms"])
        error = None
        if state["status"] == "failed":
            error = state["terminal"]["Failed"]["reason"]
        return Run(
            run_id,
            state["status"],
            self._revive(state["result"]),
            error,
            tuple(hooks),
            min(deadlines, default=None),
        )

    def _step(self, run_id, effect):
        op = effect.get("Attempt") or effect["Step"]
        step = op.get("step", op)
        fn = self._app._steps.get(step["name"])
        if fn is None:
            raise LookupError(f"unregistered step: {step['name']}")
        value = self._revive(step["input"])
        token = _step_id.set(f"{run_id}:{op['id']}")
        attempt_token = _step_attempt.set(op.get("attempt", 1))
        try:
            output = asyncio.run(fn(value)) if iscoroutinefunction(fn) else fn(value)
        except Exception as exc:  # noqa: BLE001 - convert user step errors into durable jobs
            return {
                "AttemptFailed": {
                    "id": op["id"],
                    "attempt": op.get("attempt", 1),
                    "retryable": isinstance(exc, RetryableError),
                    "reason": str(exc) or type(exc).__name__,
                }
            }
        finally:
            _step_id.reset(token)
            _step_attempt.reset(attempt_token)
        job = {"id": op["id"], "value": self._app.extensions.reduce(output)}
        if "Attempt" in effect:
            return {"AttemptSucceeded": {**job, "attempt": op["attempt"]}}
        return {"Step": job}

    def _next(self, run_id, state):
        # Consume durable receipts in arrival order. Each host-selected
        # resolution occupies its own turn, including control-only jobs.
        if state["receipts"]:
            return {"receipt": state["receipts"][0]}
        for effect in state["pending"]:
            if "Step" in effect or "Attempt" in effect:
                return self._step(run_id, effect)
            timer = effect.get("Arm") or effect.get("RetryAt")
            if timer and state["now_ms"] >= timer["deadline_ms"]:
                if "RetryAt" in effect:
                    return {
                        "RetryDue": {"id": timer["id"], "attempt": timer["attempt"]}
                    }
                return {"Timer": {"id": timer["id"]}}
        return None

    def run(self, run_id: str) -> Run:
        """Drive ready work until a hook, future deadline or terminal outcome."""
        return self._drive(run_id, cancel=False)

    def cancel(self, run_id: str) -> Run:
        return self._drive(run_id, cancel=True)

    def _drive(self, run_id, *, cancel):
        _require_idle_thread()
        state = self._world.request("work", run_id=run_id)
        active = ("pending", "running")
        if state["status"] not in active:
            return self._view(run_id, state)
        name = state["workflow_name"]
        workflow = self._app._workflows.get(name)
        if workflow is None:
            raise LookupError(f"unregistered workflow: {name}")
        with self._world.session(
            run_id, name, workflow, extensions=self._app.extensions
        ) as session:
            while state["status"] in active:
                if cancel:
                    jobs = [{"Cancel": {}}]
                elif state["status"] == "pending":
                    jobs = []
                else:
                    job = self._next(run_id, state)
                    if job is None:
                        break
                    jobs = [job]
                session.deliver(jobs=jobs, expected_seq=state["seq"])
                state = self._world.request("work", run_id=run_id)
        return self._view(run_id, state)
