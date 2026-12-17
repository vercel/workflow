# Disposable lock call: TLA+ model

`LockDisposable.tla` models the disposable call of `experimental_lock()` (`LockCall`, `src/workflow/lock.ts` and the same code in the QuickJS guest, `src/runtime/quickjs-runtime.ts`) together with one lock key of a World (`packages/world/src/locks.ts`), across several runs. It was written to check that a call the workflow gave up on never leaves a run holding a slot, and that it never leaves another run stuck behind it.

## What is modelled

- **The key.** A FIFO queue and at most `Conc` calls that hold a slot or are owed one. Every write on the key first does the housekeeping of `housekeep()`: it closes holders whose lease ran out, sends a grant whose grace ran out back to the end of the queue (only while someone waits, and never the grant of the call that is asking), and hands free slots to the heads. Housekeeping is lazy, as in the World: the clock only marks a lease or a grace as run out, and nothing happens until the next write on the key.
- **A call.** In the World: `none`, `queued`, `granted`, `held`, then `released`, `expired` or `reclaimed`. In the workflow: `new`, `wait` (called, nothing seen yet), `held` (the slot reached workflow code), `rel` (released, `lock_released` not seen yet), `done`, `rej` (refused: full waitlist).
- **The workflow VM.** `aband` is `seen.abandoned`; `leases` is `heldLockLeases` / `__lockLeases`. `Dispose` is `LockCall[Symbol.asyncDispose]` and the slot's `release()`: a held slot is released and leaves `leases`; a call that still waits (whatever the log already holds) is marked abandoned; a refused call, or a second dispose, is no step. `Deliver` is the events consumer feeding one logged event to workflow code: a `lock_acquired` of an abandoned call queues its release at once and stays out of `leases`, any other enters `leases`. `ProtectedOp` is the lease rule (`lockLeaseLost`): a step, sleep, hook or lock call made while a slot in `leases` has an expired lease throws `LockLostError`.
- **The delivery.** `Call` is the call and the `lock_created` the suspension writes for it (held at once, queued, or refused). `Ask` is `acquireLock`: the `lock_acquired` request that claims a grant, or is answered "too early". `WriteRelease` is the suspension writing a queued `lock_released`. A suspended run does nothing for a waiting call until a delivery asks: one started by the wake of the write that handed the slot over (`publishLockHandoffWakes`), which can be lost, or by the call's own retry timer (`Backstop`). A handoff to the writing run itself is asked for in the same delivery.
- **The log.** Only what the model reads of it: the events a run's workflow has not seen yet (`feed`), and which calls have a `lock_released`.
- **The end of a run**, at any time: the World reclaims its open calls in the same write, and hands the freed slots on.

Workflow code is free: a run may call, dispose or end at any point, or never. That covers a run parked on a hook or a long sleep (it takes no workflow step, and its waiting calls are served by deliveries alone).

## What is checked

Safety, on every reachable state:

- `AtMostConc`, `QueueOK`, `NoFreeSlotBesideWaiter`: at most `Conc` holders and grants; the queue is the queued calls; no write leaves a free slot beside a waiter.
- `AbandonedNeverLeased`: an abandoned call's slot is never in the held-lease set.
- `AbandonedNeverLost`: no abandoned call ever makes a protected call throw `LockLostError`.
- `AbandonedReleasedOnSight`: once an abandoned call's grant reached workflow code, its release is queued or written.
- `ReleaseNeverRefused`: a release a live run is about to write is for a slot the World still holds for that call, or one whose lease ran out. It is never a token the call did not hold.
- `Agreement`: the run and the World agree on which calls hold, and a `lock_released` is written at most once per call (the model mirrors `released ??=`; the invariant ties it to the World's state).
- `ReplayDeterminism`: what the live run decided on a grant (release at once, or hold) is what a cold replay decides. A replay runs the same workflow code over the same events in the same order, so it has disposed of exactly the calls in `aband` when their `lock_acquired` reaches it. The invariant holds because the decision is read at that point and from the VM alone; `DecideAtClaim` is the control.

Liveness, under weak fairness of each run's deliveries (feed, asks, release writes) and of the lease clock. Workflow code, the end of a run, lost wakes and lapsed grants are not fair:

- `WaiterServed`: every queued or granted call comes to hold its slot, or its run ends.
- `LiveWaiterHolds`: a waiter that is not abandoned gets its slot into workflow code.
- `AbandonedLeaves`: an abandoned call leaves the World (released, expired or reclaimed).
- `AbandonedAcquiredThenReleased`: an abandoned call's `lock_acquired` is followed by its `lock_released`, or by the end of the run.
- `NoIdleGrant`: no slot stays granted and unclaimed for ever.
- `Settles`: the five above as one property (`<>[]Settled`), which TLC checks much faster. It is equivalent because a behaviour makes finitely many calls and a call that left the queue never returns. `Live_PerCall` checks the five separately beside it.

How slow: `stale[c]` counts the handoffs to other runs' abandoned calls while `c` waited. Each is one round trip of the other run (wake, delivery, claim, feed, release write) before the slot moves on.

## Configurations

| Config | Model | Expected |
| --- | --- | --- |
| `Safe_Conc1`, `Safe_Conc2` | The PR's code: three runs, two calls each, any may abandon or end; concurrency 1 and 2 | holds |
| `Safe_Waitlist` | The same with a waitlist of one, so calls are refused | holds |
| `Safe_Wakes` | No retry timer: asks come only from handoff wakes, which may be lost | holds |
| `Safe_Unreduced`, `Safe_Reduced` | Two runs, every interleaving, and the same with the reduction | holds |
| `Live_Conc1`, `Live_Conc2` | Liveness: A makes two calls, B and C one each; any may abandon or end | holds |
| `Live_PerCall` | Liveness property by property: A makes two calls, B one | holds |
| `Slow_StaleAhead` | A abandons two calls; B and C make one each. `StaleBound`: a waiter sits behind at most two abandoned grants | holds |
| `NoAbandonBranch` | The settle callback does not release an abandoned call (a call dropped after a lost race, before the PR) | **violated** (`AbandonedNeverLeased`) |
| `NoAbandonBranch_LockLost` | The same, checking only the consequence | **violated** (`AbandonedNeverLost`): the dropped call's lease makes the run throw |
| `DecideAtClaim` | Abandoned is read when the claim is logged, not when it reaches workflow code | **violated** (`ReplayDeterminism`): a dispose between the two is seen by a replay and not by the live run |
| `SuspendBeforeSettle` | A delivery may suspend before the `lock_acquired` it claimed reaches workflow code | **violated** (`Settles`): the release waits for a delivery nothing starts |
| `NoBackstop_LostWake` | No retry timer, and a wake is lost | **violated** (`NoIdleGrant`): a granted slot idles for ever |
| `NoBackstop_ExpiredLease` | No retry timer, no wake lost | **violated** (`Settles`): nobody writes on the key, so an expired lease is never noticed |
| `Cov_*` | Coverage probes: an abandoned call released; one whose lease ran out first; a dispose after the claim was logged; a `LockLostError` of a held slot; a refused call; a waiter behind two abandoned grants | violated (the model reaches each) |

## Results

TLC 1.7.4, run exhaustively:

| Config | Result | Distinct states | Time |
| --- | --- | ---: | --- |
| `Safe_Conc1` | holds | 6,878,254 | 4 min 12 s (6 workers) |
| `Safe_Conc2` | holds | 16,335,359 | 10 min 10 s (6 workers) |
| `Safe_Waitlist` | holds | 10,456,066 | 5 min 25 s (6 workers) |
| `Safe_Wakes` | holds | 352,191 | 31 s |
| `Safe_Unreduced` | holds | 326,237 | 33 s |
| `Safe_Reduced` | holds | 94,972 | 6 s |
| `Live_Conc1` | holds | 1,021,665 | 6 min 2 s (4 workers) |
| `Live_Conc2` | holds | 1,467,167 | 9 min 21 s (4 workers) |
| `Live_PerCall` | holds | 31,562 | 1 min 51 s |
| `Slow_StaleAhead` | holds | 130,899 | 6 s |
| `NoAbandonBranch` | violated (`AbandonedNeverLeased`) | 48 | 1 s |
| `NoAbandonBranch_LockLost` | violated (`AbandonedNeverLost`) | 228 | 1 s |
| `DecideAtClaim` | violated (`ReplayDeterminism`) | 14 | 1 s |
| `SuspendBeforeSettle` | violated (`Settles`) | 6,786 | 3 s |
| `NoBackstop_LostWake` | violated (`NoIdleGrant`) | 3,809 | 3 s |
| `NoBackstop_ExpiredLease` | violated (`Settles`) | 8,413 | 3 s |
| `Cov_*` (six) | violated | 14 to 18,540 | 1 to 2 s |

For a violated configuration the count is the states explored until the first counterexample, and changes from run to run. The safety configurations use symmetry over the runs; TLC does not allow it with liveness, which is why the liveness configurations are smaller.

Bounds: three runs, at most two calls each (six calls), one key, one concurrency for every call; at most one grant outlives its grace per behaviour (`MaxGrace`); in the safety configurations at most one lease is run out and unsettled at a time (`MaxExpiry`), in the liveness ones any number.

Run them with `bash check.sh` (about half an hour for all of them); `bash check.sh NoAbandonBranch.cfg DecideAtClaim.cfg` runs the controls in seconds. The script passes a control or a probe only when TLC reports the property it is there for.

## What the model says about waiting behind abandoned calls

An abandoned call stays in the World's queue: nothing withdraws it. It leaves when its turn comes (granted, claimed by its run, released at once), or when its run ends. So:

- A waiter sits behind every abandoned call that queued before it. `Slow_StaleAhead` and `Cov_NeverBehindTwoStale`: with two abandoned calls of run A ahead, a waiter of another run sees exactly up to two extra handoffs, each a full round trip of A. A grant that outlives its grace sends the waiter itself to the end, where it can sit behind the same abandoned calls again: with two and three lapsed grants the count reaches three and four (checked with `MaxGrace = 2` and `3`, not among the shipped configurations).
- The round trip needs A's delivery. If the wake is lost, the slot idles until A's retry timer asks, or until the grace runs out and another write on the key sends the grant back (`NoBackstop_LostWake` is the case with neither).
- Liveness never depends on the workflow of the abandoning run: no step of its workflow code is fair in the model.

## Not modelled

- **Time.** A lease or a grace runs out at any moment; the constants (60 s grace, 65 s near-head backstop, retry times by queue position) are not in the model, and neither is the workflow's deterministic clock: a slot in the held set throws as soon as its lease has run out.
- **Whether a run is in a delivery.** A run's workflow code may act at any time (one of its own timers can always start a delivery), and a delivery that claims a slot goes on to feed it and write the release. `SuspendBeforeSettle` is the control for the second.
- **Replay as a second execution.** The model argues replay from the order of consumption (see `ReplayDeterminism`); it does not re-execute a log. That workflow code consumes a log in one order, live and cold, is the subject of [consumption order](../consumption-order/).
- **A crashed delivery.** Its redelivery replays the log into the same VM state, which is what replay determinism gives.
- **Calls with different concurrency on one key**, where a head that does not fit stops the line; several keys; lock ticks as a mechanism of their own (a tick is a backstop here); the fence; rate limits.
- **The reduction.** With `Eager`, the feed and disposes of a run are explored only right after that run's own previous step. They read and write only the run's VM, so every behaviour can be reordered that way without changing the state it ends in. `Safe_Unreduced` explores every interleaving on two runs.
