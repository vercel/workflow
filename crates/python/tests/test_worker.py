"""Exercise the installed wheel outside the source package."""

import asyncio
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from workflow_sdk import (
    RetryableError,
    WorkflowApp,
    hook,
    now_ms,
    sleep,
    step_attempt,
    step_id,
)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())
        self.app = WorkflowApp()
        self.client = self.enterContext(self.app.local(self.directory))

    def test_reopen_in_another_process(self):
        script = Path(__file__).resolve().parents[1] / "examples/approval.py"

        def run(*args):
            return subprocess.check_output(
                [sys.executable, "-I", script, *args], cwd=self.directory, text=True
            ).splitlines()

        quote, pending = run()
        run_id, status, _ = pending.split()
        self.assertEqual(status, "running")
        self.assertEqual(quote, f"Quoting {run_id}:0")
        self.assertEqual(run(run_id), [f"{run_id} completed 42"])
        self.assertEqual(run(run_id), [f"{run_id} completed 42"])

    def test_retry_and_fanout(self):
        attempts = []

        @self.app.step("send", retries=1)
        async def send(value):
            attempts.append((step_id(), step_attempt()))
            await asyncio.sleep(0)
            if len(attempts) == 1:
                raise RetryableError("offline")
            return value

        @self.app.workflow("send-all")
        async def send_all(value):
            start = now_ms()
            result = await asyncio.gather(send(value), send(None))
            await sleep(0)
            return [*result, now_ms() >= start]

        run_id = self.client.start(send_all, b"hello")
        run = self.client.run(run_id)
        self.assertEqual(run.output, [b"hello", None, True])
        self.assertCountEqual(
            attempts,
            [(f"{run_id}:0", 1), (f"{run_id}:0", 2), (f"{run_id}:1", 1)],
        )

    def test_receipt_is_durable_and_idempotent(self):
        @self.app.workflow("wait")
        async def wait(value):
            return await hook(value)

        run_id = self.client.start(wait, "decision")
        self.assertEqual(self.client.run(run_id).hooks, ("decision",))
        self.client.resume(run_id, "decision", None, resume_id="reply")
        with self.app.local(self.directory) as other:
            self.assertEqual(other.active_runs(), [run_id])
            run = other.run(run_id)
            self.assertEqual(run.status, "completed")
            self.assertIsNone(run.output)
            other.resume(run_id, "decision", None, resume_id="reply")
            with self.assertRaisesRegex(RuntimeError, "resume id reused"):
                other.resume(run_id, "decision", True, resume_id="reply")
        self.assertEqual(self.client.active_runs(), [])

    def test_failure_deadline_and_cancellation(self):
        @self.app.step("stop", retries=2)
        def stop(value):
            raise ValueError(value)

        @self.app.workflow("route")
        async def route(value):
            if value:
                return await stop(value)
            await sleep(60_000)

        failed = self.client.run(self.client.start(route, "bad input"))
        self.assertEqual((failed.status, failed.error), ("failed", "bad input"))
        run_id = self.client.start(route, None)
        blocked = self.client.run(run_id)
        self.assertIsNotNone(blocked.wake_at_ms)
        self.assertEqual(blocked, self.client.run(run_id))
        self.assertEqual(self.client.cancel(run_id).status, "cancelled")
        self.assertEqual(self.client.run(run_id).status, "cancelled")

    def test_registration_errors_do_not_consume_a_run(self):
        @self.app.workflow("registered")
        async def registered(value):
            return value

        run_id = self.client.start(registered, 0)
        with (
            WorkflowApp().local(self.directory) as other,
            self.assertRaisesRegex(LookupError, "unregistered workflow"),
        ):
            other.run(run_id)
        self.assertEqual(self.client.run(run_id).output, 0)

    def test_sdk_history_paths_never_create_or_adopt_a_turn_run(self):
        missing = Path(self.directory) / "absent"
        with self.assertRaisesRegex(RuntimeError, "open database"):
            self.app.replay(missing, "unknown")
        with self.assertRaisesRegex(RuntimeError, "open database"):
            self.app.continue_run(missing, "unknown", expected_seq=1)
        self.assertFalse(missing.exists())

        @self.app.workflow("wait")
        async def wait(value):
            return await hook(value)

        run_id = self.client.start(wait, "wait")
        with self.assertRaisesRegex(RuntimeError, "TypeScript run not found"):
            self.app.replay(self.directory, run_id)
        with self.assertRaisesRegex(RuntimeError, "TypeScript run not found"):
            self.app.continue_run(self.directory, run_id, expected_seq=1)
        self.assertEqual(self.client.get(run_id).status, "pending")

    def test_receipt_during_step_fences_stale_output(self):
        calls = []

        @self.app.step("charge")
        def charge(amount):
            calls.append(step_id())
            if len(calls) == 1:
                self.client.resume(run_id, "tax", 2, resume_id="tax-1")
            return amount

        @self.app.workflow("invoice")
        async def invoice(amount):
            tax = hook("tax")
            return await charge(amount) + await tax

        run_id = self.client.start(invoice, 40)
        with self.assertRaisesRegex(RuntimeError, "stale log position"):
            self.client.run(run_id)
        self.assertEqual(self.client.run(run_id).output, 42)
        self.assertEqual(calls, [f"{run_id}:1"] * 2)


if __name__ == "__main__":
    unittest.main()
