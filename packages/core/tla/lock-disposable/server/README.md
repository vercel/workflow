# Abandoned lock calls on the Vercel World: TLA+ model

`LockAbandon.tla` models one shard of workflow-server's lock store at revision 90337d1, with what its own models leave out and a disposed (abandoned) waiting call leans on: the grace, per-run wakes, several calls per run, and runs that stop coming. It asks whether a waiter nobody wants can leave another run stuck behind it.

It was written for the review of the disposable `experimental_lock()` call. The model in the parent directory covers the SDK and the Local and Postgres Worlds; this one covers the server.

**This model belongs in `workflow-server/specs` eventually.** It sits here so it travels with the review. Paths below are in the workflow-server repository at 90337d1 unless they start with `packages/`.

## What is modelled

Each store decision is one atomic step, as in the server's `specs/LockTicks.tla`. The safety of the interleaved reads and conditioned commits is `specs/LockShards.tla`'s, and is not repeated here.

| Action | What it is | Where |
| --- | --- | --- |
| `Arrive` | A live run's new call: held at once on a shard with room and no queue, otherwise appended with no decision | `decideAcquire` `lib/data/lock-store.ts:1572`, `appendedEntry` `:1744`, `shouldAppend` `:1775` |
| `Abandon` | The workflow disposes of a call that still waits. Nothing is written; the server never sees it | `packages/core/src/workflow/lock.ts:362` (`seen.abandoned = true`) |
| `Deliver` | A wake reaches its run. A live run asks the store about every open call it has; a stuck or ended run replays nothing | one wake per run: `packages/core/src/runtime/lock-wake.ts:91`; every open call asked: `lockDue` `packages/core/src/runtime/spec9/delivery.ts:496`, `acquireLock` `:6535` |
| `Claim` | One `lock_acquired` landing on the store: housekeeping, then `granted → held`; still queued is a 425. It lands whatever became of the run since it was sent | `decideLockAcquired` `lib/data/v5/lock-acquired.ts:112` (`existingOnly` `:144`), `decideAcquire` `lib/data/lock-store.ts:1572`, `decideClaim` `:1669` |
| `Release` | A live run gives a held slot back. A wanted call does it when its section ends, an abandoned one right after its claim; it is the same write | `decideLockReleased` `lib/data/v5/lock-released.ts:296`, `decideRelease` `lib/data/lock-store.ts:2026`; the SDK side: `packages/core/src/workflow/lock.ts:315` |
| `Tick` | A lock tick: one housekeeping decision that wakes whom it grants and re-sends old grants. Taken while some live run has a call queued or granted | `lockTick` `lib/handlers/v5/lock-ticks.ts:60`, `DynamoLockStore.tick` `lib/data/lock-store-dynamo.ts:1879`, `decideHousekeep` `lib/data/lock-store.ts:1686` |
| `Reclaim` | Reclaim closes one open call of a run that ended, and hands its slot on. `EndWakes` says whether the write wakes the grantee (the inline reclaim does, the drain does not) | `reclaimRunLocks` `lib/data/lock-reclaim.ts:172`, `reclaimRunLocksInline` `:313`, `decideClose` `lib/data/lock-store.ts:2059` |
| `Age` | An unclaimed grant's grace runs out | `graceRanOut` `lib/data/lock-store.ts:1387` (60 s grace `:36`, 5 s slack `:62`) |
| `AgeResend` | An unclaimed grant grows old enough for its wake to be sent again | `resendDue` `lib/data/lock-store.ts:1047`, `resendsFor` `:1068` |
| `LeaseRunsOut` | A holder's lease runs out. Its slot is freed by the next decision, not by the clock | `housekeep` `lib/data/lock-store.ts:1322` |
| `LoseWake` | A wake is lost, at most `MaxLosses` times in all | — |
| `GoStuck` | A run stops coming without ending: its deployment is gone, or no wake reaches it. Reclaim never touches its calls | — |
| `End` | A run ends | — |

Housekeeping, which every decision does first (`Housekeep`, `Picks`, `SendBack`, `FillFrom`), follows `housekeep` at `lib/data/lock-store.ts:1322`:

- holders whose lease ran out are closed;
- one unclaimed grant past its grace is sent to the back of the queue (`requeue` `:1227`), only while someone waits, never the claimer's own, one per write (`MAX_GRACE_RECLAIMS_PER_WRITE` `:565`);
- free slots go to the queue's heads in order (`fill` `:1287`).

A call is `idle`, `queued`, `granted`, `held` or `done`. A run is `live`, `stuck` or `ended`.

## Fairness

Weak fairness on: `Claim`, `Release`, `LeaseRunsOut`, `Age`, `AgeResend`, `Reclaim` (per call), `Deliver` (per run) and `Tick`. In words: requests in flight land, held slots are released or run out, time passes, the termination drain is re-driven until it is done, wakes in flight are delivered, and ticks are taken while a live run waits.

Not fair, so they may never happen: `Arrive`, `Abandon`, `LoseWake`, `GoStuck`, `End`.

Two assumptions carry weight:

- **The tick chain stays alive while a live run waits.** That is what `specs/LockTicks.tla` checks; it is taken as given here. A stuck run's own deployment is assumed not to tick.
- **A live run is late past the grace at most `MaxSlow` times in all.** Without the bound a run that is over a minute late for every wake starves itself (`X_SlowForever`).

## What is checked

Invariants: `Admission` (never more slots out than the cap) and `QueueMatches` (the queue is the queued calls, each once).

Liveness:

- `WaiterServed`: every waiting call of a live run is eventually held or over, or its run stops being live. Wanted and abandoned calls alike.
- `AbandonedDrains`: an abandoned call of a live run ends.
- `EndedLeavesNothing`: a run that ended leaves nothing on the shard.
- `NoSlotLostForGood`: no slot stays out of use for good while a live run waits. A stuck run's grant and an expired hold count as out of use.

## Results

Run with `bash check.sh` (TLC 1.7.4 and 1.8, Java 21). Times are from a shared 32-core machine at 3 to 6 workers and vary a lot with load; distinct-state counts of the witnesses vary with worker scheduling.

| Config | Scenario | Expected | Actual | Distinct states | Time |
| --- | --- | --- | --- | --- | --- |
| `A_SlowAbandoner` | Concurrency 1, runs A, B, C. B abandons and is slow: two late graces, two lost wakes | holds | holds | 83,845 | 8 min |
| `H_SlowOnce` | The same with one late grace, no lost wake | holds | holds | 12,901 | 21 s |
| `B_StuckRun` | B abandons, then may stop coming for good | holds (`WaiterServed`, `NoSlotLostForGood`) | holds | 64,514 | 6 min |
| `C_ThreeRunsEnd` | B abandoned; B or C may end at any step, reclaim waking or not; leases expire; one lost wake; one late grace | holds | holds | 193,164 | 24 min |
| `C_ThreeRunsEndLean` | The same without the lost wake, the late grace and the waking reclaim | holds | holds | 33,180 | 2.5 min |
| `L_SameRunStuck` | One run keeps B1 and may abandon B2 on the same key, then may get stuck; C waits | holds | holds | 54,074 | 2.5 min |
| `L_SameRunEndsLean` | The same calls; runs B and C may end | holds | holds | 37,676 | 2.5 min |
| `L_RetryLoopStuck` | A retry loop: run B has two calls it may abandon, behind A and ahead of C, and may get stuck | holds | holds | 246,914 | 25 min |
| `K_Cap2Stuck` | Concurrency 2, four runs, B abandons and may get stuck | holds | holds | 96,554 | 10 min |
| `W_HappyPath` | Witness: A releases, abandoned B is claimed and released, that release hands the slot to C | `NoHappyPath` violated | violated, 9 states | under 1,000 | 1 s |
| `W_StuckCycles` | Witness: a stuck run's abandoned call is granted and sent back twice | `NeverCycles` violated | violated, 14 states | about 25,000 | 4 s |
| `X_StuckNoGrace` | Counterfactual: no grace | `WaiterServed` violated | violated | 8,378 | 24 s |
| `X_NoTicksNoResend` | Counterfactual: one lost wake, no ticks, no re-sent wakes | `WaiterServed` violated | violated | 1,205 | 4 s |
| `X_SlowForever` | Counterfactual: live runs late without bound | `WaiterServed` violated | violated | 13,805 | 1 min |

`check.sh` passes a witness or a counterfactual only when TLC reports the property it is there for.

Two larger configurations were started and not finished, and are not included: the same-run scenario with runs ending plus a lost wake and a late grace, and a concurrency-2 retry loop with runs ending. Neither had found an error when it was stopped (at about 65% and 20% of its states).

## The LockShards probe (`shards/`)

`specs/LockShards.tla` is not copied here. `shards/reproduce.sh <workflow-server checkout>` copies it to a temporary directory, appends the probe in `shards/ChainOfThree.tla.txt`, and checks the configurations beside it. The probe is the shape "three slots handed out one after another to three calls, the first two over and the third live".

| Config | Bounds | Expected | Actual | Distinct states | Time |
| --- | --- | --- | --- | --- | --- |
| `ProbeShipped` | `LockShards.cfg` as shipped; the probe only at time zero | holds: unreachable | holds | 27,234,377 | 8 min |
| `ProbeShippedAny` | The same; the probe at any time | `NoChainOfThree` violated | violated, 13 states, two clock ticks | about 470,000 | 12 s |
| `ExtSeq7Time0` | `MaxSeq = 7`, `MaxTime = 0`, all six shipped invariants | holds | holds | 13,252,711 | 2 min |

The same bounds with one clock tick (`MaxTime = 1`, so the grace can fire mid-chain) found no violation in 36.5 million distinct states before it was stopped. It is not included.

## Findings

Numbered as in the review.

**F2. An abandoned waiter whose run never comes cycles for ever, and each pass parks a slot for 65 to 71 seconds.** The run must be alive but never claim: its deployment was deleted, or no wake reaches it. A run that ended is reclaimed, and a slow run claims at the next re-sent wake. The mechanism is older than the disposable call; the disposable call raises how many such waiters one run can leave, one per abandoned attempt, and the server has no per-run cap on open lock calls.

The `W_StuckCycles` trace, concurrency 1, runs A, B, C, D:

1. A holds the slot. B queues behind it.
2. A releases. B is granted the slot and its run is woken.
3. C queues.
4. B's run stops coming.
5. B's grace runs out.
6. A tick sends B to the back of the queue and grants C. First cycle.
7. D queues, behind B.
8. C's run is delivered, claims, and releases. B is at the head, so B is granted again, while D waits.
9. B's grace runs out again.
10. A tick sends B to the back and grants D. Second cycle.

It repeats for as long as anyone else arrives. Live waiters are always served (`B_StuckRun`, `L_RetryLoopStuck`, `K_Cap2Stuck`), only late.

How late, from the server's own decision functions (`decideAcquire`, `decideRelease`, `decideHousekeep`, `nextTickAtMs` in `lib/data/lock-store.ts`) driven over an in-memory shard with a fake clock; live runs claim 1 s after a wake and hold for 2 s. The script imports the server's source, so it is not included here.

| Scenario, concurrency 1 | Result |
| --- | --- |
| 4 live waiters, no stuck waiter | the last holds at 12 s |
| 4 live waiters behind 1 stuck waiter | 83 s; the grant sat unclaimed 71 s |
| 4 live waiters behind 3 stuck waiters of one run | 225 s; three grants of 71 s, one after another |
| one call every 5 s for 20 minutes, no stuck waiter | median wait 0 s, longest 2 s |
| the same with 1 stuck waiter | median 122 s, longest 168 s |
| the same with 3 stuck waiters | median 369 s, longest 460 s |
| a new call onto a slot parked on a stuck grant, queue empty | 16 s: an append makes no decision, so the next tick sends the grant back |

With concurrency 2 and three stuck waiters, both slots end up parked on stuck grants once the queue is empty.

The 71 s is the grace and slack (65 s for a ticking SDK, `graceRanOut`) plus the tick being aimed a second past the latest a grant can be sent back (`nextTickAtMs` `:239`). Nothing ends the cycle: a tick closes a stuck entry only when its run has ended (`endedCheckCandidates` `:451`). Taking a waiting call out of the queue when it is disposed of would remove the cause.

**F3. The shipped `LockShards` configurations stop short of this pattern.** Every commit and append takes one of `MaxSeq = 4` arrivals (`specs/LockShards.tla:402`, `:447`, `:467`). "A releases, B is granted, B claims, B releases, C is granted, C claims" with B and C queued needs seven. `ProbeShipped` confirms the chain is unreachable without the clock, and `ExtSeq7Time0` that every invariant holds once the bounds reach it. Adding `ExtSeq7Time0` to the server's suite would put the pattern in CI.

**F4. `LockTicks.tla` does not model what abandonment leans on.** It leaves the grace out by design (its header says so), wakes one call rather than one run, gives every call its own run, and has no run that is alive but never claims. Its `Abandon` action means "the run ended with its call left open", the opposite of abandonment here, which is worth renaming. This model adds those parts; its result for live waiters agrees with `LockTicks`.

**F6. A release whose event commits but whose store write does not land is not modelled, here or in the server's specs.** The store release follows the event's commit; one that does not land stays owed and is settled by the run's next lock write or its drain (`settleOwedLockReleases` `lib/data/v5/lock-released.ts:247`, called from `lib/data/v5/events.ts:2426` and `:2673`). A run that abandons a call, has that release left owed, and then sleeps, holds the slot until its lease runs out. `Release` here, and in `specs/LockLateWrite.tla`, is one atomic step. This was read from the code, not reproduced.

**F7. A live run that is over a minute late for every wake starves itself, and two such runs bounce a slot between them for ever** (`X_SlowForever`). That is the grace working as designed; each bounce costs 65 to 71 seconds and nobody else is blocked.

## What is not modelled

- The interleaving of a decision's reads and its conditioned commit, the fast admit, the waitlist cap and fencing tokens: `specs/LockShards.tla`.
- The tick chain itself (arming, `next`, the two-read race, the idle backoff): `specs/LockTicks.tla`.
- Time. `Age`, `AgeResend` and `LeaseRunsOut` say that a deadline passed, not when. The seconds in F2 come from the simulation and the constants.
- The per-write caps on fills and expiries (16 and 2), and the waiter's own retry time in the grace of an SDK that does not tick. Only the cap of one send-back per write is modelled.
- Several shards (keys above 64 slots) and calls asking for different limits.
- The split of a release into its event and its store write (F6), and a claim's store write and its event.
- Reclaim's batches (100 calls a pass, 500 ms inline). Each close is its own fair step here.
- Three or more abandoned calls per run, and concurrency above 2.
- The Local and Postgres Worlds: the model in the parent directory.

## Running

```sh
bash check.sh                                  # every configuration, a bit over an hour
bash check.sh W_StuckCycles.cfg H_SlowOnce.cfg # some of them
bash shards/reproduce.sh ~/github/vercel/workflow-server   # the LockShards probe, about 3 minutes
```

`TLA2TOOLS_JAR`, `JAVA` and `TLC_WORKERS` override the jar, the Java binary and the worker count. The fast configurations (`W_*`, `X_*`, `H_SlowOnce`, `C_ThreeRunsEndLean`, `L_SameRunEndsLean`) take about four minutes together.
