--------------------------- MODULE LockDisposable ---------------------------
(***************************************************************************)
(* The disposable call of experimental_lock() (LockCall), composed with    *)
(* one lock key of a World, across several runs.                           *)
(*                                                                         *)
(* Client side (src/workflow/lock.ts createLock, and the same code in the  *)
(* QuickJS guest, src/runtime/quickjs-runtime.ts WORKFLOW_LOCK): each call *)
(* keeps `seen = {slot, rejected, abandoned}`. Disposing the call while it *)
(* still waits sets `abandoned`; when its lock_acquired later reaches      *)
(* workflow code, the settle callback releases the slot at once and never  *)
(* adds it to the held-lease set (heldLockLeases / __lockLeases).          *)
(*                                                                         *)
(* World side (packages/world/src/locks.ts): a FIFO queue, a grant to the  *)
(* head, a claim that turns the grant into a hold, a lease on the hold, a  *)
(* grace on the grant after which it goes back to the END of the queue,    *)
(* and a reclaim of every open call when its run ends. Housekeeping is     *)
(* lazy: it happens only inside a write on the key.                        *)
(*                                                                         *)
(* Host side (src/runtime/spec9/delivery.ts, suspension-handler.ts): a     *)
(* suspended run does nothing for a waiting call until a delivery asks the *)
(* World for its slot (acquireLock). A delivery is started by the wake of  *)
(* the write that handed the slot over, which can be lost, or by the       *)
(* waiting call's own retry timer (its backstop). The delivery that claims *)
(* feeds the lock_acquired to workflow code, in log order, and writes the  *)
(* lock_released the workflow queues, before it suspends.                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Runs,        \* the runs (model values)
  Two,         \* runs that may make two calls on the key
  One,         \* runs that may make one call (the rest make none)
  Abandoners,  \* runs whose workflow may dispose of a call while it waits
  Enders,      \* runs that may end (complete, fail, be cancelled) at any time
  Conc,        \* the key's concurrency (every call asks for the same)
  WaitCap,     \* waitlist size: a call that finds this many waiting is refused
  MaxGrace,    \* how many grants may outlive their grace in a behaviour (0: any number)
  MaxExpiry,   \* how many leases may be run out and not yet settled at once
  StaleCap,    \* cap of the `stale` counter (0: not counted)
  \* Environment switches.
  Backstop,    \* a waiting call's retry timer starts a delivery that asks
  LoseWakes,   \* a handoff's wake may be lost
  \* Implementation switches; every one is TRUE in the code of the PR.
  AbandonBranch,       \* the settle callback releases an abandoned call's slot
  DecideAtSettle,      \* abandoned is read when the grant reaches workflow
                       \* code, not when the claim is logged
  SettleBeforeSuspend, \* a delivery suspends only once every logged event
                       \* reached workflow code (scheduleWhenIdle)
  Eager,               \* the state-space reduction described at `Busy`
  \* Further switches. The plain model is Small = {}, GraceAtOnce = 1, Never = {}, Hang = {}.
  Small,       \* runs whose calls ask for concurrency 1 on the key (the rest ask for Conc)
  GraceAtOnce, \* how many grants may be past their grace at once
  Never,       \* runs that are alive but whose deliveries never come (deployment gone, replay over its time limit, redelivery exhausted)
  Hang         \* runs whose deliveries ask, then never feed or write a release (a delivery that dies after writing lock_acquired, never redelivered)

N(r) == IF r \in Two THEN 2 ELSE IF r \in One THEN 1 ELSE 0
CallsR(r) == {<<r, i>> : i \in 1..N(r)}
Calls == UNION {CallsR(r) : r \in Runs}
Run(c) == c[1]
Idx(c) == c[2]
NoRun == "none"
NoCall == <<NoRun, 0>>
ConcOf(c) == IF Run(c) \in Small THEN 1 ELSE Conc

VARIABLES
  \* --- the World's state of the key (LockKeyState and the closed calls)
  wst,      \* call -> none | queued | granted | held | released | expired | reclaimed
  queue,    \* the queued calls, head first
  expd,     \* calls whose lease has run out by the clock
  graced,   \* granted calls whose grace has run out by the clock
  ngrace,   \* grants that have outlived their grace so far
  \* --- the runs and their deliveries
  ended,    \* runs that have ended
  toAsk,    \* waiting calls a wake's delivery asks for (kept only without
            \*   Backstop: with it, a waiting call can always be asked for)
  feed,     \* run -> the end of its event log that has not reached workflow
            \*   code yet: <<type, call index>>, oldest first
  relw,     \* calls whose lock_released is in the log
  \* --- the workflow VM (createLock)
  cs,       \* call -> new | wait | held | rel | done | rej
  aband,    \* calls with seen.abandoned
  disp,     \* history: calls the workflow disposed of (the call or its slot), whatever the code then did
  leases,   \* heldLockLeases, of every run
  lostBy,   \* held calls whose lease made a protected call throw LockLostError
  \* --- history
  dec,      \* call -> what the live run decided on its grant: - | aband | held
  stale,    \* call -> grants to other runs' abandoned calls while it queued
  last      \* the run that took the last step (the reduction; "none" without)

vars == <<wst, queue, expd, graced, ngrace, ended, toAsk, feed, relw,
          cs, aband, disp, leases, lostBy, dec, stale, last>>

Open == {"queued", "granted", "held"}
Closed == {"released", "expired", "reclaimed"}
Used(w) == Cardinality({c \in Calls : w[c] \in {"held", "granted"}})
Min(a, b) == IF a < b THEN a ELSE b
Live(r) == r \notin ended

\* The log itself is not kept, only what the model reads of it. A call of a
\* live run has a lock_acquired in the log exactly when the World made it a
\* holder; it is an open wait (openWaits: a lock_created with no
\* lock_acquired or lock_failed) exactly while the World has it queued or
\* granted.
Acquired(c) == wst[c] \in {"held", "released", "expired"}
OpenWaitsIn(w, r) == {c \in CallsR(r) : w[c] \in {"queued", "granted"}}

\* Whether the run's feed can go on. With SettleBeforeSuspend it always
\* can: the delivery that logged the events feeds them before it suspends.
\* Without (a counterfactual), the delivery may suspend first, and the feed
\* goes on only in a later delivery: here, one a waiting call brings.
CanFeed(r) == SettleBeforeSuspend \/ OpenWaitsIn(wst, r) # {}

(***************************************************************************)
(* The reduction (Eager). Feeding the log to workflow code (Deliver) and   *)
(* disposing (Dispose) read and write only the run's own VM, so they       *)
(* commute with every step of another run and with the clock. Any          *)
(* behaviour can therefore be reordered, without changing the state it     *)
(* ends in, so that these two follow the run's own previous step at once.  *)
(* With Eager, only that order is explored: they are enabled only while    *)
(* the run took the last step (`last`), and no other run and no clock      *)
(* moves while a run has events its workflow has not seen. The order of a  *)
(* run's own steps is not restricted. Without Eager every interleaving is  *)
(* explored.                                                               *)
(***************************************************************************)
Busy == {r \in Runs : Live(r) /\ feed[r] # <<>> /\ CanFeed(r)}
Quiet == ~Eager \/ Busy = {}
Free(r) == ~Eager \/ Busy \subseteq {r}
Mine(r) == ~Eager \/ last = r
By(r) == last' = IF Eager THEN r ELSE NoRun

(***************************************************************************)
(* Housekeeping, as every write on the key does first (locks.ts housekeep):*)
(* close holders whose lease ran out; send a grant whose grace ran out to  *)
(* the end of the queue, if anyone waits and it is not the call claiming;  *)
(* hand free slots to the heads. `newly` are the handoffs.                 *)
(***************************************************************************)
RECURSIVE SeqOf(_)
SeqOf(S) == IF S = {} THEN <<>> ELSE LET x == CHOOSE y \in S : TRUE IN <<x>> \o SeqOf(S \ {x})
\* Hand free slots to the heads in order; the first head that does not fit
\* under its own concurrency stops the line (locks.ts housekeep, last loop).
RECURSIVE Hand(_, _, _)
Hand(w, q, n) ==
  IF q = <<>> \/ Used(w) >= ConcOf(Head(q)) THEN [w |-> w, q |-> q, newly |-> n]
  ELSE Hand([w EXCEPT ![Head(q)] = "granted"], Tail(q), n \cup {Head(q)})
HK(w, q, g, claiming) ==
  LET w1 == [c \in Calls |-> IF w[c] = "held" /\ c \in expd THEN "expired" ELSE w[c]]
      lapsed == {c \in g : w1[c] = "granted" /\ c # claiming}
      \* every lapsed grant goes back, as the loop in housekeep() does
      back == IF q # <<>> THEN lapsed ELSE {}
      w2 == [c \in Calls |-> IF c \in back THEN "queued" ELSE w1[c]]
  IN Hand(w2, q \o SeqOf(back), {})

\* What a write leaves of the clock's flags and of the `stale` counter: a
\* call that waits after the write (it waited before, or its own grant went
\* back to the end of the queue in this write) counts the write's handoffs
\* to other runs' abandoned calls.
StaleAfter(w, newly, c) ==
  IF StaleCap > 0 /\ wst[c] \in {"queued", "granted"} /\ w[c] = "queued"
  THEN Min(StaleCap, stale[c] + Cardinality(
         {d \in newly : d \in aband /\ Run(d) # Run(c)}))
  ELSE stale[c]
AfterWrite(w, newly) ==
  /\ graced' = {c \in graced : w[c] = "granted" /\ c \notin newly}
  /\ stale' = [c \in Calls |-> StaleAfter(w, newly, c)]

(***************************************************************************)
(* The wakes of a write's handoffs (publishLockHandoffWakes): one per      *)
(* other run, each of which may be lost. A wake starts a delivery of the   *)
(* run, which asks for every waiting call of the run (dueWaits with        *)
(* lockDue). A handoff to the writing run is not published: its delivery   *)
(* asks for it at once (ownLockHandoffs). `w` is the World after the       *)
(* write, `ask` what is left to ask of before it.                          *)
(***************************************************************************)
Notify(w, newly, writer, ask) ==
  IF Backstop THEN toAsk' = {}
  ELSE LET targets == {Run(c) : c \in newly} \ {writer}
       IN \E W \in (IF LoseWakes THEN SUBSET targets ELSE {targets}) :
            toAsk' = ask \cup {c \in newly : Run(c) = writer}
                         \cup UNION {OpenWaitsIn(w, r) : r \in W}

Append1(r, e) == feed' = [feed EXCEPT ![r] = Append(@, e)]

\* Counterfactual only (~DecideAtSettle): the decision is taken when the
\* lock_acquired is logged.
DecAtLog(c, acquired) ==
  IF ~DecideAtSettle /\ acquired
  THEN dec' = [dec EXCEPT ![c] = IF c \in aband /\ AbandonBranch THEN "aband" ELSE "held"]
  ELSE UNCHANGED dec

-----------------------------------------------------------------------------
Init ==
  /\ wst = [c \in Calls |-> "none"]
  /\ queue = <<>>
  /\ expd = {}
  /\ graced = {}
  /\ ngrace = 0
  /\ ended = {}
  /\ toAsk = {}
  /\ feed = [r \in Runs |-> <<>>]
  /\ relw = {}
  /\ cs = [c \in Calls |-> "new"]
  /\ aband = {}
  /\ disp = {}
  /\ leases = {}
  /\ lostBy = {}
  /\ dec = [c \in Calls |-> "-"]
  /\ stale = [c \in Calls |-> 0]
  /\ last = NoRun

(***************************************************************************)
(* Workflow code. It runs inside a delivery of the run; a run's own timers *)
(* (a sleep ending) start one at any time, so these are always possible,   *)
(* and never required: a run parked on a hook for ever takes none.         *)
(***************************************************************************)

\* experimental_lock(), and the lock_created the suspension writes for it
\* (decideLockAcquire, a new call): held at once, queued, or refused with a
\* full waitlist. One step: between the call and its write the World knows
\* nothing of it, and a dispose in between is the same as one right after.
\* A call is never refused by the World's clock: the lease rule reads the
\* workflow's own clock, which moves only with the events fed to it, so a
\* run whose held slot has run out for the World may still call. The
\* refusal the workflow can see is ProtectedOp.
Call(r) ==
  LET i == Cardinality({d \in CallsR(r) : cs[d] # "new"}) + 1
      c == <<r, i>>
      h == HK(wst, queue, graced, NoCall)
      now == h.q = <<>> /\ Used(h.w) < ConcOf(c)
      full == ~now /\ Len(h.q) >= WaitCap
      w == IF now THEN [h.w EXCEPT ![c] = "held"]
           ELSE IF full THEN h.w ELSE [h.w EXCEPT ![c] = "queued"]
  IN
  /\ Live(r) /\ Free(r)
  /\ i <= N(r)
  /\ wst' = w
  /\ queue' = IF now \/ full THEN h.q ELSE Append(h.q, c)
  /\ Append1(r, <<IF now THEN "A" ELSE IF full THEN "F" ELSE "C", i>>)
  /\ cs' = [cs EXCEPT ![c] = "wait"]
  /\ AfterWrite(w, h.newly)
  /\ Notify(w, h.newly, r, toAsk)
  /\ DecAtLog(c, now)
  /\ By(r)
  /\ UNCHANGED <<expd, ngrace, ended, relw, aband, disp, leases, lostBy>>

\* The lease rule (lock-lease.ts lockLeaseLost): a step, sleep, hook or lock
\* call made while a slot in the held set has an expired lease throws.
ProtectedOp(r) ==
  /\ Live(r) /\ Free(r)
  /\ LET lost == leases \cap expd \cap CallsR(r)
     IN /\ lost # {}
        /\ ~(lost \subseteq lostBy)
        /\ lostBy' = lostBy \cup lost
  /\ By(r)
  /\ UNCHANGED <<wst, queue, expd, graced, ngrace, ended, toAsk, feed, relw, cs,
                 aband, disp, leases, dec, stale>>

\* Disposing the call (LockCall[Symbol.asyncDispose]), or the slot: held ->
\* release; still waiting (seen.slot undefined, whatever the log holds) ->
\* abandoned. After a rejection it does nothing. `disp` records that the
\* workflow disposed, whatever the code then did, so a dispose the code
\* ignored shows (DisposeTakesEffect). A second dispose is no step.
Dispose(c) ==
  LET r == Run(c) IN
  /\ Live(r) /\ Mine(r)
  \* What the workflow does: it disposes of a call it made, once (history).
  /\ cs[c] # "new" /\ c \notin disp
  /\ cs[c] = "wait" => r \in Abandoners
  /\ disp' = disp \cup {c}
  \* What the code does with it.
  /\ CASE cs[c] = "held" ->
            /\ cs' = [cs EXCEPT ![c] = "rel"]
            /\ leases' = leases \ {c}
            /\ UNCHANGED aband
       [] cs[c] = "wait" ->
            /\ aband' = aband \cup {c}
            /\ UNCHANGED <<cs, leases>>
       [] OTHER -> UNCHANGED <<cs, leases, aband>>
  /\ UNCHANGED <<wst, queue, expd, graced, ngrace, ended, toAsk, feed, relw,
                 lostBy, dec, stale, last>>

\* The next logged event reaches workflow code (the events consumer, and
\* settleInOrder for the lock's own events).
Deliver(r) ==
  /\ Live(r) /\ Mine(r) /\ r \notin Never \cup Hang
  /\ feed[r] # <<>> /\ CanFeed(r)
  /\ LET e == Head(feed[r])
         c == <<r, e[2]>>
         ab == IF DecideAtSettle THEN c \in aband /\ AbandonBranch
                                 ELSE dec[c] = "aband"
     IN /\ feed' = [feed EXCEPT ![r] = Tail(@)]
        /\ CASE e[1] = "A" ->
                  /\ cs' = [cs EXCEPT ![c] = IF ab THEN "rel" ELSE "held"]
                  /\ leases' = IF ab THEN leases ELSE leases \cup {c}
                  /\ dec' = [dec EXCEPT ![c] = IF ab THEN "aband" ELSE "held"]
             [] e[1] = "F" ->
                  /\ cs' = [cs EXCEPT ![c] = "rej"]
                  /\ UNCHANGED <<leases, dec>>
             [] e[1] = "R" ->
                  /\ cs' = [cs EXCEPT ![c] = "done"]
                  /\ UNCHANGED <<leases, dec>>
             [] OTHER -> UNCHANGED <<cs, leases, dec>>
  /\ UNCHANGED <<wst, queue, expd, graced, ngrace, ended, toAsk, relw,
                 aband, disp, lostBy, stale, last>>

(***************************************************************************)
(* The delivery's writes.                                                  *)
(***************************************************************************)

\* A delivery asks for a waiting call's slot (acquireLock): the World
\* commits lock_acquired if the call has a grant, else answers too early.
\* The delivery is the one a handoff's wake started (toAsk), or the one the
\* call's retry timer starts (Backstop). Either way the ask is a write on
\* the key, so it does the key's housekeeping.
Ask(c) ==
  LET r == Run(c)
      h == HK(wst, queue, graced, c)
      claim == h.w[c] = "granted"
      w == IF claim THEN [h.w EXCEPT ![c] = "held"] ELSE h.w
  IN
  /\ Live(r) /\ Free(r) /\ r \notin Never
  /\ wst[c] \in {"queued", "granted"}
  /\ Backstop \/ c \in toAsk
  \* An ask the World answers "too early" without changing anything on the
  \* key is no step (so it cannot stand in for progress under fairness).
  /\ w # wst \/ c \in toAsk
  /\ wst' = w
  /\ queue' = h.q
  /\ IF claim THEN Append1(r, <<"A", Idx(c)>>) ELSE UNCHANGED feed
  /\ AfterWrite(w, h.newly \ {c})
  /\ Notify(w, h.newly \ {c}, r, toAsk \ {c})
  /\ DecAtLog(c, claim)
  /\ By(r)
  /\ UNCHANGED <<expd, ngrace, ended, relw, cs, aband, disp, leases, lostBy>>

\* The suspension writes a queued lock_released (decideLockRelease).
WriteRelease(c) ==
  LET r == Run(c)
      w0 == IF wst[c] = "held"
            THEN [wst EXCEPT ![c] = IF c \in expd THEN "expired" ELSE "released"]
            ELSE wst
      h == HK(w0, queue, graced, NoCall)
  IN
  /\ Live(r) /\ Free(r) /\ r \notin Never \cup Hang
  /\ cs[c] = "rel"
  /\ c \notin relw
  /\ relw' = relw \cup {c}
  /\ wst' = h.w
  /\ queue' = h.q
  /\ Append1(r, <<"R", Idx(c)>>)
  /\ AfterWrite(h.w, h.newly)
  /\ Notify(h.w, h.newly, r, toAsk)
  /\ By(r)
  \* Its lease is nobody's concern any more (c left the held set at Dispose).
  /\ expd' = expd \ {c}
  /\ UNCHANGED <<ngrace, ended, cs, aband, disp, leases, lostBy, dec>>

(***************************************************************************)
(* The run ends (completes, fails or is cancelled), at any time: the World *)
(* reclaims its open calls in the same write (decideLockClose). A run with *)
(* no open call on the key writes nothing on it.                           *)
(***************************************************************************)
RunEnd(r) ==
  LET mine == CallsR(r)
      w0 == [c \in Calls |-> IF c \in mine /\ wst[c] \in Open THEN "reclaimed" ELSE wst[c]]
      q0 == SelectSeq(queue, LAMBDA c : Run(c) # r)
      h == IF w0 = wst THEN [w |-> wst, q |-> queue, newly |-> {}]
           ELSE HK(w0, q0, graced, NoCall)
  IN
  /\ r \in Enders /\ Live(r) /\ Free(r)
  /\ ended' = ended \cup {r}
  /\ wst' = h.w
  /\ queue' = h.q
  /\ graced' = {c \in graced : h.w[c] = "granted" /\ c \notin h.newly}
  /\ Notify(h.w, h.newly, r, toAsk \ mine)
  \* The run's own state no longer matters: it is forgotten, which keeps the
  \* state space small. Its lostBy stays (a LockLostError is why it failed).
  /\ leases' = leases \ mine
  /\ aband' = aband \ mine
  /\ disp' = disp \ mine
  /\ relw' = relw \ mine
  /\ expd' = expd \ mine
  /\ feed' = [feed EXCEPT ![r] = <<>>]
  /\ cs' = [c \in Calls |-> IF c \in mine THEN "new" ELSE cs[c]]
  /\ dec' = [c \in Calls |-> IF c \in mine THEN "-" ELSE dec[c]]
  /\ stale' = [c \in Calls |-> IF c \in mine THEN 0 ELSE StaleAfter(h.w, h.newly, c)]
  /\ last' = NoRun
  /\ UNCHANGED <<ngrace, lostBy>>

(***************************************************************************)
(* The clock. The World acts on either only inside a later write.          *)
(***************************************************************************)
LeaseExpire(c) ==
  /\ wst[c] = "held" /\ c \notin expd /\ Quiet
  /\ Cardinality(expd) < MaxExpiry
  /\ expd' = expd \cup {c}
  /\ last' = NoRun
  /\ UNCHANGED <<wst, queue, graced, ngrace, ended, toAsk, feed, relw,
                 cs, aband, disp, leases, lostBy, dec, stale>>

GraceLapse(c) ==
  /\ wst[c] = "granted" /\ c \notin graced /\ Cardinality(graced) < GraceAtOnce /\ Quiet
  \* MaxGrace = 0: any number of grants may outlive their grace in a behaviour.
  /\ MaxGrace = 0 \/ ngrace < MaxGrace
  /\ graced' = graced \cup {c}
  /\ ngrace' = IF MaxGrace = 0 THEN ngrace ELSE ngrace + 1
  /\ last' = NoRun
  /\ UNCHANGED <<wst, queue, expd, ended, toAsk, feed, relw,
                 cs, aband, disp, leases, lostBy, dec, stale>>

Next ==
  \/ \E r \in Runs : Call(r) \/ ProtectedOp(r) \/ Deliver(r) \/ RunEnd(r)
  \/ \E c \in Calls : Dispose(c) \/ Ask(c) \/ WriteRelease(c)
                      \/ LeaseExpire(c) \/ GraceLapse(c)

(***************************************************************************)
(* Fairness. A run's deliveries keep going: its feed, its asks and its     *)
(* release writes are one fair action per run. That is enough for each of  *)
(* them only with Eager and with MaxGrace > 0: an ask that changes nothing *)
(* is no step, and with a bounded number of lapsed grants the asks that    *)
(* change the World are finitely many between two other steps of the run.  *)
(* Spec_WF and Spec_Claim below are fair one action at a time. The         *)
(* clock of leases is fair too. What workflow code does (Call, Dispose),   *)
(* when a run ends, whether a wake is lost and whether a grant outlives    *)
(* its grace are free.                                                     *)
(***************************************************************************)
RunStep(r) == Deliver(r) \/ \E c \in CallsR(r) : Ask(c) \/ WriteRelease(c)
Fair ==
  /\ \A r \in Runs : WF_vars(RunStep(r))
  /\ WF_vars(\E c \in Calls : LeaseExpire(c))

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ Fair

Sym == Permutations(Runs)
SymOne == Permutations(One)

-----------------------------------------------------------------------------
(***************************************************************************)
(* Safety.                                                                 *)
(***************************************************************************)
TypeOK ==
  /\ wst \in [Calls -> {"none", "queued", "granted", "held", "released", "expired", "reclaimed"}]
  /\ cs \in [Calls -> {"new", "wait", "held", "rel", "done", "rej"}]
  /\ ended \subseteq Runs
  /\ aband \subseteq Calls /\ leases \subseteq Calls /\ toAsk \subseteq Calls
  /\ \A r \in Runs : Len(feed[r]) <= 3 * N(r)

\* The queue is exactly the queued calls, each once.
QueueOK ==
  /\ \A c \in Calls : wst[c] = "queued" <=> \E k \in 1..Len(queue) : queue[k] = c
  /\ \A j, k \in 1..Len(queue) : queue[j] = queue[k] => j = k

\* At most `Conc` calls hold or are owed a slot.
AtMostConc == Used(wst) <= Conc

\* A free slot is never left beside a waiter by a write.
NoFreeSlotBesideWaiter == queue # <<>> => Used(wst) >= ConcOf(Head(queue))

\* An abandoned call's slot is never in the held-lease set.
AbandonedNeverLeased == aband \cap leases = {}

\* An abandoned call never makes the run throw LockLostError.
AbandonedNeverLost == aband \cap lostBy = {}

\* Once an abandoned call's grant reached workflow code, its release is
\* queued or written: nothing more is needed from the workflow.
AbandonedReleasedOnSight ==
  \A c \in aband : (Live(Run(c)) /\ dec[c] # "-") => cs[c] \in {"rel", "done"}

\* A release the run is about to write is never refused as not held: the
\* World still holds the slot for the call, or its lease ran out.
ReleaseNeverRefused ==
  \A c \in Calls :
    (Live(Run(c)) /\ cs[c] = "rel" /\ c \notin relw) => wst[c] \in {"held", "expired"}

\* The World and the run agree on who holds.
Agreement ==
  \A c \in Calls : Live(Run(c)) =>
    /\ c \in leases => cs[c] = "held"
    /\ cs[c] = "held" => wst[c] \in {"held", "expired"}
    /\ cs[c] \in {"held", "rel", "done"} => Acquired(c)
    /\ wst[c] = "released" <=> (c \in relw /\ wst[c] # "expired")
    /\ c \in relw => cs[c] \in {"rel", "done"}
    /\ c \in toAsk => wst[c] \in {"queued", "granted"}

\* Replay determinism. A cold replay of the log runs the same workflow code
\* over the same events in the same order, so it disposes of the call at the
\* same point of its consumption. `aband` holds exactly the calls the
\* workflow disposed of before their lock_acquired reached it (Dispose), so
\* a replay meets the lock_acquired of those, and only those, already
\* abandoned. What the live run decided on the grant must be the same.
ReplayDec(c) == IF AbandonBranch /\ c \in aband THEN "aband" ELSE "held"
ReplayDeterminism ==
  \A c \in Calls : dec[c] # "-" => dec[c] = ReplayDec(c)

\* How many grants to other runs' abandoned calls a waiter sat behind: at
\* most one per call of another run that may abandon (given at most one
\* grant outliving its grace; see the README for more).
StaleBound ==
  \A c \in Calls :
    stale[c] <= Cardinality({d \in Calls : Run(d) \in Abandoners \ {Run(c)}})

(***************************************************************************)
(* Liveness.                                                               *)
(***************************************************************************)
\* Every waiting call, abandoned or not, gets and claims a slot, or ends.
WaiterServed ==
  \A c \in Calls : (wst[c] \in {"queued", "granted"}) ~> (wst[c] \notin {"queued", "granted"})

\* A live waiter that is not abandoned comes to hold its slot in the
\* workflow (or its run ends, or the workflow abandons it).
LiveWaiterHolds ==
  \A c \in Calls : (wst[c] = "queued" /\ c \notin aband)
     ~> (cs[c] \in {"held", "rel", "done"} \/ ~Live(Run(c)) \/ c \in aband)

\* An abandoned call leaves the World: released, expired or reclaimed.
AbandonedLeaves ==
  \A c \in Calls : (c \in aband /\ wst[c] \in Open) ~> (wst[c] \in Closed)

\* An abandoned call's lock_acquired is followed by its lock_released, or
\* by the end of the run.
AbandonedAcquiredThenReleased ==
  \A c \in Calls : (c \in aband /\ Acquired(c)) ~> (c \in relw \/ ~Live(Run(c)))

\* No slot stays granted and unclaimed for ever.
NoIdleGrant == \A c \in Calls : (wst[c] = "granted") ~> (wst[c] # "granted")

(***************************************************************************)
(* The five properties above as one. A behaviour makes finitely many calls *)
(* and a call that left the queue, or the World, never comes back, so they *)
(* hold exactly when from some point on no call is queued or granted, and  *)
(* every abandoned call of a live run has left the World with its          *)
(* lock_acquired, if it got one, followed by its lock_released. TLC checks *)
(* this form far faster (one tableau instead of one per call and property).*)
(***************************************************************************)
Settled ==
  \A c \in Calls :
    /\ wst[c] \notin {"queued", "granted"}
    /\ c \in aband => /\ wst[c] \notin Open
                      /\ Acquired(c) => c \in relw
Settles == <>[]Settled

(***************************************************************************)
(* Coverage probes: each is violated, which shows the model reaches it.    *)
(***************************************************************************)
\* An abandoned call is granted, claimed and released.
Cov_NeverAbandonedReleased == aband \cap relw = {}
\* A call is disposed of between its claim being logged and its reaching
\* workflow code (an action property: no step abandons an acquired call).
Cov_NeverAbandonedAfterClaim ==
  [][\A c \in Calls : (c \in aband' /\ c \notin aband) => ~Acquired(c)]_vars
\* An abandoned call's lease runs out before its release is written: the
\* release says so, and nothing throws.
Cov_NeverAbandonedExpired == \A c \in aband : ~(c \in relw /\ wst[c] = "expired")
\* A held (not abandoned) slot's lease makes the run throw.
Cov_NeverLockLost == lostBy = {}
\* A waiter sits behind two round trips of another run's abandoned calls.
Cov_NeverBehindTwoStale == \A c \in Calls : stale[c] < 2
\* A call is refused with a full waitlist, then disposed of: nothing happens.
Cov_NeverRejected == \A c \in Calls : cs[c] # "rej"

-----------------------------------------------------------------------------
(***************************************************************************)
(* More properties, fairness one action at a time, and a run that is dead. *)
(***************************************************************************)
\* --- safety: what the mutation tests of the README needed
\* Every dispose takes effect: the call is abandoned, or its release is
\* queued or written, or it was refused. (Kills: a dispose ignored once the
\* claim is logged; a dispose of a held call that queues no release.)
DisposeTakesEffect ==
  \A c \in disp : Live(Run(c)) => (c \in aband \/ cs[c] \in {"rel", "done", "rej"})
\* The held-lease set is exactly the slots the workflow holds. (Kills: the
\* abandoned branch clearing or skipping other slots' leases.)
HeldIsLeased == \A c \in Calls : Live(Run(c)) => (cs[c] = "held" <=> c \in leases)
\* A release the workflow saw complete was written. (Kills, in safety: a
\* release considered done that was never queued.)
DoneIsWritten == \A c \in Calls : (Live(Run(c)) /\ cs[c] = "done") => c \in relw
\* A lock_released is written at most once per call (the code's `released ??=`).
CountR(f, c) == Cardinality({k \in 1..Len(f[Run(c)]) : f[Run(c)][k] = <<"R", Idx(c)>>})
ReleaseWrittenOnce == [][\A c \in relw : CountR(feed', c) <= CountR(feed, c)]_vars
\* Reclaim is atomic with the end of the run.
EndedHasNothingOpen == \A c \in Calls : Run(c) \in ended => wst[c] \notin Open

\* --- fairness, one action at a time (the shipped `Fair` bundles a run's
\* feed, asks and release writes into one action, which is only adequate
\* with Eager and a bounded number of lapsed grants)
AskR(r) == \E c \in CallsR(r) : Ask(c)
RelR(r) == \E c \in CallsR(r) : WriteRelease(c)
Claim(c) == Ask(c) /\ wst'[c] = "held"
LeaseF == WF_vars(\E c \in Calls : LeaseExpire(c))
GraceF == WF_vars(\E c \in Calls : GraceLapse(c))
PerAction == \A r \in Runs : WF_vars(Deliver(r)) /\ WF_vars(AskR(r)) /\ WF_vars(RelR(r))
\* Weak fairness only: enough while MaxGrace bounds the lapsed grants.
Spec_WF     == Spec /\ LeaseF /\ PerAction
\* The grace is a clock too.
Spec_WFg    == Spec_WF /\ GraceF
\* A run granted a slot again and again claims it in the end: the real
\* assumption behind "a live run comes within its grace" once grants may
\* lapse without bound.
Spec_Claim  == Spec_WF /\ \A c \in Calls : SF_vars(Claim(c))
Spec_Claimg == Spec_Claim /\ GraceF
\* Fairness weakened one action at a time (controls: each names what stalls).
Spec_NoLease   == Spec /\ PerAction
Spec_NoDeliver == Spec /\ LeaseF /\ \A r \in Runs : WF_vars(AskR(r)) /\ WF_vars(RelR(r))
Spec_NoAsk     == Spec /\ LeaseF /\ \A r \in Runs : WF_vars(Deliver(r)) /\ WF_vars(RelR(r))
Spec_NoRel     == Spec /\ LeaseF /\ \A r \in Runs : WF_vars(Deliver(r)) /\ WF_vars(AskR(r))

\* --- liveness
\* A call the workflow disposed of leaves the World, whatever state it was in.
DisposedLeaves ==
  \A c \in Calls : (c \in disp /\ wst[c] \in Open) ~> (wst[c] \in Closed)
SettledD ==
  \A c \in Calls :
    /\ wst[c] \notin {"queued", "granted"}
    /\ c \in disp \cup aband => (wst[c] \notin Open /\ (Acquired(c) => c \in relw))
SettlesD == <>[]SettledD
\* With a run that never comes, or hangs: the others are still served.
DeadRuns == Never \cup Hang
OthersServed ==
  \A c \in Calls : Run(c) \notin DeadRuns =>
     ((wst[c] \in {"queued", "granted"}) ~> (wst[c] \notin {"queued", "granted"}))
OthersSettled ==
  \A c \in Calls : Run(c) \notin DeadRuns =>
    /\ wst[c] \notin {"queued", "granted"}
    /\ c \in disp \cup aband => (wst[c] \notin Open /\ (Acquired(c) => c \in relw))
OthersSettle == <>[]OthersSettled
\* What is NOT promised: a dead run's own abandoned call never leaves the queue.
DeadAbandonedLeaves ==
  \A c \in Calls : Run(c) \in DeadRuns => ((c \in aband /\ wst[c] \in Open) ~> (wst[c] \in Closed))

\* --- coverage probes (each expected violated)
Cov_NeverAbandGrantedWhileHolding ==
  \A c \in aband : wst[c] \in {"granted", "held"} =>
     ~\E d \in CallsR(Run(c)) \ {c} : wst[d] = "held" /\ d \in leases
Cov_NeverTwoAbandAdjacent ==
  \A j \in 1..(Len(queue) - 1) :
     ~(queue[j] \in aband /\ queue[j+1] \in aband /\ Run(queue[j]) = Run(queue[j+1]))
Cov_NeverAbandExpiredBeforeRelease == \A c \in aband : ~(wst[c] = "expired" /\ c \notin relw /\ cs[c] = "rel")
Cov_NeverAbandRequeued == [][\A c \in aband : ~(wst[c] = "granted" /\ wst'[c] = "queued")]_vars
Cov_NeverAbandReclaimedGranted == [][\A c \in aband : ~(wst[c] = "granted" /\ wst'[c] = "reclaimed")]_vars
Cov_NeverOwnHandoffToAband == [][\A c \in aband : ~(wst[c] = "queued" /\ wst'[c] = "granted" /\ last' = Run(c))]_vars
Cov_NeverTwoLapsedAtOnce == Cardinality(graced) < 2
\* Mixed concurrency: an abandoned head that does not fit stops a waiter that would.
Cov_NeverBlockedBehindAbandHead ==
  ~(queue # <<>> /\ Head(queue) \in aband /\ Used(wst) >= ConcOf(Head(queue))
    /\ \E j \in 2..Len(queue) : queue[j] \notin aband /\ Used(wst) < ConcOf(queue[j]))

=============================================================================
