# Disposable lock call: TLA+ model

`LockDisposable.tla` models the disposable call of `experimental_lock()` (`LockCall`, `src/workflow/lock.ts` and the same code in the QuickJS guest, `src/runtime/quickjs-runtime.ts`) together with one lock key of a World (`packages/world/src/locks.ts`), across several runs. It was written to check that a call the workflow gave up on never leaves a run holding a slot, and that it never leaves another run stuck behind it.

## Assumptions

The results below hold under three assumptions. Each has a configuration that shows what happens without it.

1. **A run that is granted a slot claims it.** Either at most `MaxGrace` grants outlive their grace in a behaviour (the plain configurations use 1), or, with any number of them (`MaxGrace = 0`), a run granted the slot again and again claims it within the grace at least once (`Spec_Claim`: strong fairness of the claim). In the code that is the near-head retry time (65 s) being shorter than the time a grant is kept (about 70 s). Without it, three waiters can pass the slot around for ever (`Live_UnboundedGrace_WF`).
2. **Every run's deliveries come.** A run that is alive is delivered to: its logged events reach workflow code, its waiting calls are asked for, its queued releases are written. A run whose deployment is gone, whose replay no longer fits its time limit, or whose queue redelivery is exhausted breaks this. `Never` and `Hang` model such a run: the others are still served, but its own abandoned call never leaves (see [A run that is dead](#a-run-that-is-dead)).
3. **The World reclaims a run's calls in the write that ends the run.** `RunEnd` is one step, so "a call of an ended run is granted" cannot happen in the model (`EndedHasNothingOpen`).

One more thing is assumed and not checked here: that a replay disposes of a call at the same point of its consumption as the live run did. `ReplayDeterminism` restates that assumption; it does not test it (see [What is checked](#what-is-checked)).

## What is modelled

- **The key.** A FIFO queue and at most `Conc` calls that hold a slot or are owed one. Every write on the key first does the housekeeping of `housekeep()`: it closes holders whose lease ran out, sends every grant whose grace ran out back to the end of the queue (only while someone waits, and never the grant of the call that is asking), and hands free slots to the heads, stopping at the first head that does not fit under its own concurrency. Housekeeping is lazy, as in the World: the clock only marks a lease or a grace as run out, and nothing happens until the next write on the key.
- **A call.** In the World: `none`, `queued`, `granted`, `held`, then `released`, `expired` or `reclaimed`. In the workflow: `new`, `wait` (called, nothing seen yet), `held` (the slot reached workflow code), `rel` (released, `lock_released` not seen yet), `done`, `rej` (refused: full waitlist).
- **The workflow VM.** `aband` is `seen.abandoned`; `leases` is `heldLockLeases` / `__lockLeases`. `Dispose` is `LockCall[Symbol.asyncDispose]` and the slot's `release()`: a held slot is released and leaves `leases`; a call that still waits (whatever the log already holds) is marked abandoned; a refused call is left alone. `disp` is history: the calls the workflow disposed of, whatever the code then did. `Deliver` is the events consumer feeding one logged event to workflow code: a `lock_acquired` of an abandoned call queues its release at once and stays out of `leases`, any other enters `leases`. `ProtectedOp` is the lease rule (`lockLeaseLost`): a step, sleep, hook or lock call made while a slot in `leases` has an expired lease throws `LockLostError`.
- **The delivery.** `Call` is the call and the `lock_created` the suspension writes for it (held at once, queued, or refused). `Ask` is `acquireLock`: the `lock_acquired` request that claims a grant, or is answered "too early". `WriteRelease` is the suspension writing a queued `lock_released`. A suspended run does nothing for a waiting call until a delivery asks: one started by the wake of the write that handed the slot over (`publishLockHandoffWakes`), which can be lost, or by the call's own retry timer (`Backstop`). A handoff to the writing run itself is asked for in the same delivery.
- **The log.** Only what the model reads of it: the events a run's workflow has not seen yet (`feed`), and which calls have a `lock_released`.
- **The end of a run**, at any time: the World reclaims its open calls in the same write, and hands the freed slots on.

Workflow code is free: a run may call, dispose or end at any point, or never. That covers a run parked on a hook or a long sleep (it takes no workflow step, and its waiting calls are served by deliveries alone).

Switches beyond the plain model: `Small` (runs whose calls ask for concurrency 1 while the others ask for `Conc`), `GraceAtOnce` (how many grants may be past their grace at once), `Never` and `Hang` (dead runs), `MaxGrace = 0` (no bound on lapsed grants).

## What is checked

Safety, on every reachable state:

- `AtMostConc`, `QueueOK`, `NoFreeSlotBesideWaiter`: at most `Conc` holders and grants; the queue is the queued calls; no write leaves a slot free that the head of the queue fits in.
- `AbandonedNeverLeased`: an abandoned call's slot is never in the held-lease set.
- `AbandonedNeverLost`: no abandoned call ever makes a protected call throw `LockLostError`.
- `AbandonedReleasedOnSight`: once an abandoned call's grant reached workflow code, its release is queued or written.
- `ReleaseNeverRefused`: a release a live run is about to write is for a slot the World still holds for that call, or one whose lease ran out. It is never a token the call did not hold.
- `Agreement`: the run and the World agree on which calls hold.
- `HeldIsLeased`: the held-lease set is exactly the slots the workflow holds. A held slot outside it would have no lease rule.
- `DisposeTakesEffect`: every dispose leaves the call abandoned, released or refused. None is ignored.
- `DoneIsWritten`, `ReleaseWrittenOnce`: a release the workflow saw complete was written, and a `lock_released` is written at most once per call (the code's `released ??=`).
- `EndedHasNothingOpen`: an ended run has no open call.
- `ReplayDeterminism`: what the live run decided on a grant (release at once, or hold) is what a cold replay decides, given that the replay has disposed of exactly the calls in `aband` when their `lock_acquired` reaches it. With the PR's code this holds by construction: the decision is read at that point and from the VM alone. `DecideAtClaim` is the control. Whether a replay really reaches the dispose before the settle is a question of timing inside the VM, which this model does not have. It was tested through the real runtime instead: with `lock_acquired` logged directly after the event that makes the workflow dispose, and async chains up to 1,000 deep between that event and the dispose, on both engines, replayed from three cut points, the settle always found the call abandoned. That is evidence by test, not a proof.

Liveness. The plain configurations use weak fairness of each run's deliveries (feed, asks, release writes, as one action per run) and of the lease clock. Workflow code, the end of a run, lost wakes and lapsed grants are not fair:

- `WaiterServed`: every queued or granted call comes to hold its slot, or its run ends.
- `LiveWaiterHolds`: a waiter that is not abandoned gets its slot into workflow code.
- `AbandonedLeaves`: an abandoned call leaves the World (released, expired or reclaimed).
- `AbandonedAcquiredThenReleased`: an abandoned call's `lock_acquired` is followed by its `lock_released`, or by the end of the run.
- `NoIdleGrant`: no slot stays granted and unclaimed for ever.
- `Settles`: the five above as one property (`<>[]Settled`), which TLC checks much faster. `Live_PerCall` checks the five separately beside it.
- `DisposedLeaves`, and `SettlesD` as its `<>[]` form with the five: a call the workflow disposed of leaves the World, whatever state it was in.

How slow: `stale[c]` counts the handoffs to other runs' abandoned calls while `c` waited. Each is one round trip of the other run (wake, delivery, claim, feed, release write) before the slot moves on.

## Configurations

`bash check.sh` runs them all and knows what each is expected to do.

| Config | Model | Expected |
| --- | --- | --- |
| `Safe_Conc1`, `Safe_Conc2` | The PR's code: three runs, two calls each, any may abandon or end; concurrency 1 and 2 | holds |
| `Safe_Waitlist` | The same with a waitlist of one, so calls are refused | holds |
| `Safe_Wakes` | No retry timer: asks come only from handoff wakes, which may be lost | holds |
| `Safe_Reduced` | Two runs, two calls each, with the reduction | holds |
| `Safe_Unreduced`, `Safe_Unreduced_Conc2`, `Safe_Unreduced_Waitlist` | The same with every interleaving; concurrency 2; a waitlist of one | holds |
| `Safe_Unreduced3` | Every interleaving on three runs (A two calls, B and C one) | holds |
| `Safe_Bounds`, `Safe_Bounds_Conc2` | Up to three grants outlive their grace and three leases are run out at once; with concurrency 2, two grants past their grace at once | holds |
| `Safe_Mixed`, `Live_Mixed` | A asks for concurrency 1, B and C for 2 | holds |
| `Live_Conc1`, `Live_Conc2` | Liveness: A makes two calls, B and C one each; any may abandon or end | holds |
| `Live_PerCall` | Liveness property by property: A makes two calls, B one | holds |
| `Live_Unreduced` | The same with every interleaving and fairness one action at a time | holds |
| `Live_UnboundedGrace_Claim` | Any number of lapsed grants, with the claim assumption | holds |
| `Live_UnboundedGrace_WF` | Any number of lapsed grants, weak fairness only | **violated** (`WaiterServed`) |
| `Slow_StaleAhead` | A abandons two calls; B and C make one each. `StaleBound`: a waiter sits behind at most two abandoned grants | holds |
| `Live_Never_*`, `Live_Hang_*` | A dead run; see [A run that is dead](#a-run-that-is-dead) | see there |
| `Weak_<fairness>_<property>` | Fairness weakened one action at a time; see [Fairness](#fairness) | see there |
| `NoAbandonBranch` | The settle callback does not release an abandoned call (a call dropped after a lost race, before the PR) | **violated** (`AbandonedNeverLeased`) |
| `NoAbandonBranch_LockLost` | The same, checking only the consequence | **violated** (`AbandonedNeverLost`): the dropped call's lease makes the run throw |
| `DecideAtClaim` | Abandoned is read when the claim is logged, not when it reaches workflow code | **violated** (`ReplayDeterminism`): a dispose between the two is seen by a replay and not by the live run |
| `SuspendBeforeSettle` | A delivery may suspend before the `lock_acquired` it claimed reaches workflow code | **violated** (`Settles`): the release waits for a delivery nothing starts |
| `NoBackstop_LostWake` | No retry timer, and a wake is lost | **violated** (`NoIdleGrant`): a granted slot idles for ever |
| `NoBackstop_ExpiredLease` | No retry timer, no wake lost | **violated** (`Settles`): nobody writes on the key, so an expired lease is never noticed |
| `Cov_*` | Coverage probes; see below | violated (the model reaches each) |

Coverage probes, each violated by the invariant or action property of its own name: an abandoned call released (`Cov_NeverAbandonedReleased`); one whose lease ran out first (`Cov_NeverAbandonedExpired`), including closed by another run's write while its release is queued (`Cov_NeverAbandExpiredBeforeRelease`); a dispose after the claim was logged (`Cov_NeverAbandonedAfterClaim`); an abandoned call granted while its run holds another slot on the key (`Cov_NeverAbandGrantedWhileHolding`); two abandoned calls of one run adjacent in the queue (`Cov_NeverTwoAbandAdjacent`); an abandoned grant that outlives its grace and queues again (`Cov_NeverAbandRequeued`); a run that ends while its abandoned call is granted (`Cov_NeverAbandReclaimedGranted`); a run's own write handing the slot to its abandoned call (`Cov_NeverOwnHandoffToAband`); two grants past their grace at once (`Cov_NeverTwoLapsedAtOnce`); a `LockLostError` of a held slot (`Cov_NeverLockLost`); a refused call (`Cov_NeverRejected`); a waiter behind two abandoned grants (`Cov_NeverBehindTwoStale`); an abandoned head that does not fit stopping a waiter that would (`Cov_NeverBlockedBehindAbandHead`).

## Results

TLC 1.7.4, run exhaustively from these files. The `--fast` set was also run with TLC 1.8.0, with the same outcomes and the same state counts where a configuration holds.

| Config | Result | Distinct states | Time |
| --- | --- | ---: | --- |
| `Safe_Conc1` | holds | 6,942,418 | 4 min 18 s (6 workers) |
| `Safe_Conc2` | holds | 16,399,639 | 10 min 8 s (6 workers) |
| `Safe_Waitlist` | holds | 15,188,889 | 7 min 47 s (6 workers) |
| `Safe_Wakes` | holds | 354,991 | 58 s (1 worker) |
| `Safe_Reduced` | holds | 95,690 | 12 s (1 worker) |
| `Safe_Unreduced` | holds | 326,237 | 1 min 5 s (1 worker) |
| `Safe_Unreduced_Conc2` | holds | 694,261 | 1 min 49 s (1 worker) |
| `Safe_Unreduced_Waitlist` | holds | 469,092 | 1 min 15 s (1 worker) |
| `Safe_Unreduced3` | holds | 764,408 | 2 min 32 s (1 worker) |
| `Safe_Bounds` | holds | 490,775 | 52 s (1 worker) |
| `Safe_Bounds_Conc2` | holds | 1,325,689 | 25 s (6 workers) |
| `Safe_Mixed` | holds | 653,990 | 1 min 14 s (1 worker) |
| `Live_Conc1` | holds | 1,023,953 | 1 min 23 s (6 workers) |
| `Live_Conc2` | holds | 1,467,381 | 2 min 0 s (6 workers) |
| `Live_PerCall` | holds | 31,588 | 1 min 15 s (1 worker) |
| `Live_Unreduced` | holds | 64,980 | 28 s (1 worker) |
| `Live_Mixed` | holds | 817,485 | 52 s (6 workers) |
| `Live_UnboundedGrace_Claim` | holds | 486,486 | 2 min 31 s (6 workers) |
| `Live_UnboundedGrace_WF` | violated (`WaiterServed`) | | 1 min 5 s (6 workers) |
| `Slow_StaleAhead` | holds | 131,211 | 12 s (1 worker) |
| `Live_Never_OthersServed` | holds | 9,709 | 6 s (1 worker) |
| `Live_Never_BoundedGrace` | violated (`OthersServed`) | | 10 s (1 worker) |
| `Live_Never_NoGraceClock` | violated (`OthersServed`) | | 4 s (1 worker) |
| `Live_Never_DeadAbandoned` | violated (`DeadAbandonedLeaves`) | | 3 s (1 worker) |
| `Live_Hang_OthersServed` | holds | 13,649 | 8 s (1 worker) |
| `Live_Hang_BoundedGrace` | holds | 22,953 | 17 s (1 worker) |
| `Live_Hang_NoGraceClock` | holds | 13,649 | 13 s (1 worker) |
| `Live_Hang_DeadAbandoned` | violated (`DeadAbandonedLeaves`) | | 4 s (1 worker) |
| `NoAbandonBranch` | violated (`AbandonedNeverLeased`) | | 0 s (1 worker) |
| `NoAbandonBranch_LockLost` | violated (`AbandonedNeverLost`) | | 1 s (1 worker) |
| `DecideAtClaim` | violated (`ReplayDeterminism`) | | 1 s (1 worker) |
| `SuspendBeforeSettle` | violated (`Settles`) | | 4 s (1 worker) |
| `NoBackstop_LostWake` | violated (`NoIdleGrant`) | | 4 s (1 worker) |
| `NoBackstop_ExpiredLease` | violated (`Settles`) | | 4 s (1 worker) |
| `Weak_*` (24) | 8 hold, 16 violated, as in the table under [Fairness](#fairness) | 64,980 where it holds | 3 to 60 s each |
| `Cov_*` (14) | violated | | 1 to 3 s each |

For a violated configuration TLC stops at the first counterexample, so no count is given. Times are from one machine: the five large configurations, `Live_Mixed`, `Live_UnboundedGrace_Claim`, `Live_UnboundedGrace_WF` and `Safe_Bounds_Conc2` with 6 workers and nothing else running, the rest with 1 worker and six configurations at once. The plain safety configurations use symmetry over the runs; TLC does not allow it with liveness, which is why the liveness configurations are smaller.

Bounds: three runs, at most two calls each (six calls), one key; at most one grant outlives its grace per behaviour (`MaxGrace = 1`) and at most one lease is run out and unsettled at a time (`MaxExpiry = 1`) in the plain safety configurations, three of each in `Safe_Bounds`, any number of leases in the liveness ones, any number of lapsed grants in the `Live_UnboundedGrace_*`, `Live_Never_*` and `Live_Hang_*` ones.

Run them with `bash check.sh` (about 35 minutes for all of them on 6 workers). `bash check.sh --fast` leaves out the eight slowest and takes about five minutes with `CHECK_JOBS=6 TLC_WORKERS=1`: it runs every control and probe, the unreduced safety configurations and the small liveness ones. `bash check.sh NoAbandonBranch.cfg DecideAtClaim.cfg` runs the controls in seconds. The script passes a control or a probe only when TLC reports the property it is there for.

## Fairness

`FairSpec` has one weakly fair action per run (`RunStep`: feed, asks and release writes together) and a weakly fair lease clock. That bundle is enough only with the reduction and a bounded number of lapsed grants; `Spec_WF` is fair one action at a time, and `Live_Unreduced` checks liveness with it over every interleaving.

What each fair action stands for, and when it does not hold:

| Fair action | Mechanism | Does not hold when |
| --- | --- | --- |
| Feed (`Deliver`) | The delivery that logged an event feeds it to workflow code before it suspends | The delivery dies after its write and is not redelivered; the replay exceeds its time limit every time; the deployment is gone |
| Asks (`Ask`) | The handoff's wake, else the call's retry timer, else a lock tick on a World that runs them | The wake cannot be published and the retry time is far out (5 to 60 minutes for a waiter last answered far from the head); the deployment is gone |
| Release writes (`WriteRelease`) | The suspension after the settle writes the queued `lock_released` | As for the feed |
| Lease clock | Time | Never; but nothing happens until a write on the key |

With the fairness of one of them removed (`Weak_*`, on the `Live_PerCall` bounds with every interleaving):

| Removed | `WaiterServed` | `LiveWaiterHolds` | `AbandonedLeaves` | `AbandonedAcquiredThenReleased` | `NoIdleGrant` | `DisposedLeaves` |
| --- | --- | --- | --- | --- | --- | --- |
| Feed (`NoDeliver`) | holds | violated | violated | violated | holds | violated |
| Asks (`NoAsk`) | violated | violated | violated | holds | violated | violated |
| Release writes (`NoRel`) | holds | holds | violated | violated | holds | violated |
| Lease clock (`NoLease`) | violated | violated | violated | holds | holds | violated |

The shortest stalls:

- No feed: A calls and holds at once; A disposes of the call before its `lock_acquired` is fed; it never is. The World holds the slot for A until the lease, and then until someone writes on the key.
- No release write: the same, with the event fed and the release queued and never written.
- No asks: A releases its first slot, the release hands the slot to A's second call, and no delivery asks for it. Granted for ever.
- No lease clock: A holds its first slot for ever and its second call queues behind it.

**Lapsed grants.** With any number of grants outliving their grace, weak fairness is not enough (`Live_UnboundedGrace_WF`), with or without the reduction:

1. A holds; A's second call, B's and C's queue: A2, B, C. A's slot runs out, and a waiter's ask grants A2.
2. A does not claim within the grace. C's ask sends A2 to the end and grants B. Queue: C, A2.
3. B does not claim within the grace. A's ask sends B to the end and grants C. Queue: A2, B.
4. C does not claim within the grace. B's ask sends C to the end and grants A2. Queue: B, C. Step 2 again.

Every run keeps taking delivery steps, and nobody is served. `Live_UnboundedGrace_Claim` holds: it adds that a call granted again and again is claimed (`SF_vars(Claim(c))`).

## A run that is dead

`Never`: runs that may call, but whose deliveries never ask, feed or write. `Hang`: runs whose deliveries ask, then never feed or write the release (a delivery that dies after writing `lock_acquired` and is never redelivered). Three runs, one call each, every interleaving, C dead:

| Config | Result | Meaning |
| --- | --- | --- |
| `Live_Never_OthersServed` | holds | With no bound on lapsed grants and the grace as a fair clock, A and B are served and their disposed calls leave |
| `Live_Never_BoundedGrace` | **violated** | With `MaxGrace = 1`, once that lapse is spent the slot stays with C's grant. The plain configurations cannot show that the others survive a dead run |
| `Live_Never_NoGraceClock` | **violated** | Nothing but the grace moves C's grant |
| `Live_Never_DeadAbandoned` | **violated** | C's own abandoned call never leaves the World |
| `Live_Hang_OthersServed`, `Live_Hang_BoundedGrace`, `Live_Hang_NoGraceClock` | hold | A and B are served by the lease, not the grace |
| `Live_Hang_DeadAbandoned` | **violated** | C's abandoned call, once claimed, stays held until a later write on the key finds its lease run out |

## Different concurrency on one key

`Small` runs ask for concurrency 1 while the others ask for `Conc`. `Safe_Mixed` and `Live_Mixed` hold. `Cov_NeverBlockedBehindAbandHead` is reached: an abandoned call that asks for less than the key's current holders sits at the head and stops a waiter behind it that would fit. A call that asks for more does not block anyone.

## What the model exposes

None of these is new with the PR: before it, a waiting call the workflow dropped held its slot until its lease ran out (`NoAbandonBranch`). They are what remains. Times come from the constants in `packages/world/src/locks.ts`; the model has no time.

**R1. Every abandoned call ahead costs a round trip of its run; with a lost wake, a minute or two.** Existed before (the dropped call cost a whole lease); the PR shortens it.

1. A abandons a queued call and parks on a hook. B queues behind it.
2. The holder releases. The slot goes to A's call (`housekeep`, `locks.ts`).
3. A is woken, replays its log, claims, feeds the `lock_acquired`, and writes the release when it suspends. Only then does B get the slot.
4. If the wake is not published (`publishLockHandoffWakes` logs and goes on, `src/runtime/lock-wake.ts`), the slot idles until A's retry timer, or until the grace sends the grant to the end of the queue on B's next ask (`lockGraceRanOut`: about 70 s, and B asks every 65 s). The call then comes round again.

`Slow_StaleAhead`, `Cov_NeverAbandRequeued`.

**R2. The abandoned call of a run that never comes never leaves.** Existed before, for any waiting call of such a run.

1. A abandons a queued call. A's deployment is then deleted (or its replay no longer fits, or its redelivery is exhausted). The run has not ended, so nothing reclaims the call, and nothing withdraws it (`'withdrawn'` is a close reason in `locks.ts` that nothing uses).
2. The call reaches the head and is granted. Nobody claims.
3. After the grace, and only if someone waits, the next write on the key sends it to the end. B is served.
4. It reaches the head again. Each lap idles a slot for the grace.

A newcomer that finds the queue empty behind such a grant waits for its first retry time: the housekeeping of its own `lock_created` runs before it is queued (`decideLockAcquire`), so nobody waits yet. `Live_Never_DeadAbandoned`, `Live_Never_OthersServed`.

**R3. A delivery claims the abandoned call's slot and dies before the release is written: the slot is held for the whole lease.** Existed before.

1. A's delivery writes `lock_acquired` for the abandoned call.
2. It dies before the suspension writes `lock_released`, and is not redelivered in time.
3. The World holds the slot. The lease rule cannot notice: the slot never enters `heldLockLeases`, by design.
4. B waits for the lease (`DEFAULT_LOCK_LEASE_MS`, one hour; up to a day), then for a write on the key.

`Live_Hang_DeadAbandoned`, `Live_Hang_OthersServed`.

**R4. An abandoned head that asks for a smaller concurrency stops the line.** Existed before, for any head that does not fit; an abandoned one is no longer wanted by anyone.

1. The key is used with concurrency 2. C holds one slot.
2. A calls with concurrency 1: one slot is used, so A queues, at the head. A abandons the call.
3. B calls with concurrency 2. A slot is free for B, but the line stops at the first head that does not fit (`housekeep`, last loop).
4. B waits until C releases or its lease runs out. That write grants A's call and B together (A's call fits under 1, then B fits under 2), so B does not also wait for A's round trip.

`Cov_NeverBlockedBehindAbandHead`. Tests: "an abandoned call that asked for a smaller concurrency than the calls around it" in `packages/world/src/locks.abandon.test.ts`, and the end-to-end characterization in `packages/core/src/runtime/lock-disposable-multirun.test.ts`.

**R5. Three or more waiters whose grants each outlive the grace pass the slot around.** Existed before; not about abandoned calls. The trace is under [Fairness](#fairness). It needs every granted run to miss about 70 s each time, which takes lost wakes and retry times far out.

## Mutation testing

Twelve bugs were put into the client logic of the model, one at a time, to see that the properties catch them. The mutants are not kept here; each is a change of a few lines to `Deliver`, `Dispose` or `WriteRelease`.

| Mutant | Killed by |
| --- | --- |
| M1 The abandoned release is skipped when the run holds another slot | `AbandonedReleasedOnSight` |
| M2a `seen.slot` is set, but no release is queued and the slot is not leased | `AbandonedReleasedOnSight` |
| M2b The release is taken as done but never written | `DoneIsWritten` |
| M3a Disposing of a held call marks it abandoned instead of releasing it | `AbandonedNeverLeased` |
| M3b Disposing of a held call drops it from the lease set and queues no release | `DisposeTakesEffect` |
| M4 `abandoned` is set after a rejection | Nothing, rightly: nothing reads the flag again |
| M5 The release is written twice | `ReleaseWrittenOnce` |
| M6 The held-lease set is updated before the abandoned check | `AbandonedNeverLeased` |
| M7 A dispose is ignored once the claim is logged but not yet seen | `DisposeTakesEffect` |
| M8 The abandoned branch is taken only when the grant is the last event fed | `AbandonedNeverLeased` |
| M11 The abandoned release is skipped when the lease has already run out at the settle | `DoneIsWritten`, in the unreduced configurations only |
| M15 The abandoned branch clears the run's other slots from the lease set | `HeldIsLeased` |

M11 is why the unreduced configurations matter: with the reduction the clock does not move between a claim and its feed, so logic that read the lease at the settle would not be explored. The PR's code reads no clock there.

## What the model says about waiting behind abandoned calls

An abandoned call stays in the World's queue: nothing withdraws it. It leaves when its turn comes (granted, claimed by its run, released at once), or when its run ends. So:

- A waiter sits behind every abandoned call that queued before it. `Slow_StaleAhead` and `Cov_NeverBehindTwoStale`: with two abandoned calls of run A ahead, a waiter of another run sees exactly up to two extra handoffs, each a full round trip of A. `StaleBound` is a statement about one lapsed grant: a grant that outlives its grace sends the waiter itself to the end, where it can sit behind the same abandoned calls again, and with any number of lapsed grants there is no bound.
- The round trip needs A's delivery. If the wake is lost, the slot idles until A's retry timer asks, or until the grace runs out and another write on the key sends the grant back (`NoBackstop_LostWake` is the case with neither).
- Liveness never depends on the workflow of the abandoning run: no step of its workflow code is fair in the model. It does depend on that run's deliveries (R2, R3).
- A call disposed of before its `lock_created` is written is still written, and takes a place in the queue.

## Not modelled

- **Time.** A lease or a grace runs out at any moment; the constants (60 s grace, 65 s near-head retry time, retry times by queue position) are not in the model. Neither is the workflow's deterministic clock: a slot in the held set may throw as soon as its lease has run out for the World, and a call is never refused by a clock.
- **Whether a run is in a delivery.** A run's workflow code may act at any time (one of its own timers can always start a delivery), and a delivery that claims a slot goes on to feed it and write the release. `SuspendBeforeSettle` is the control for the second.
- **Replay as a second execution, and timing inside the VM.** The model argues replay from the order of consumption (see `ReplayDeterminism`); it does not re-execute a log. That workflow code consumes a log in one order, live and cold, is the subject of [consumption order](../consumption-order/).
- **A crashed delivery.** Its redelivery replays the log into the same VM state, which is what replay determinism gives. A delivery that is never redelivered is `Hang`.
- **What the workflow believes.** The call's promise still resolves with its slot after the call was abandoned, and that slot is already released. Code that goes on awaiting a call it disposed of, or that holds the call with `await using` without awaiting it, runs without the lock. The model has no notion of it.
- **More than two calls per run**, so a loop that abandons and calls again: each attempt leaves a call in the queue and joins again at the end.
- **A call refused before it is made** or for too high a concurrency (neither writes on the key); several keys; lock ticks as a mechanism of their own (a tick is a retry timer here); the fence; rate limits.
- **The World's side beyond `locks.ts`.** The reclaim at the end of a run is one step here; a World closes the run's calls one by one in one transaction, which ends with the same holders.
- **The reduction.** With `Eager`, the feed and disposes of a run are explored only right after that run's own previous step, and no other run and no clock moves while a run has events its workflow has not seen. `Deliver` and `Dispose` read and write only the run's VM, and nothing another run or the clock does depends on it, so every behaviour can be reordered that way without changing the state it ends in. On the `Safe_Reduced` bounds the states with nothing left to feed were compared with and without it and are the same. The `*_Unreduced*` configurations explore every interleaving.
