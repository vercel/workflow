---------------------------- MODULE LockAbandon ----------------------------
(***************************************************************************)
(* Review model for vercel/workflow#6109 (a waiting `experimental_lock()`  *)
(* call can be disposed of: "abandoned").  It models workflow-server's     *)
(* lock store at 90337d1 and belongs in workflow-server/specs eventually.  *)
(*                                                                         *)
(* Progress of one lock shard's waiters when some waiters are unwanted.    *)
(* It takes each store decision as one atomic step, as `LockTicks.tla`     *)
(* does (safety of the interleaved reads/commits is `LockShards.tla`'s),   *)
(* and adds what `LockTicks.tla` leaves out and abandonment leans on:      *)
(*                                                                         *)
(*  - the grace: an unclaimed grant past its grace is sent to the BACK of  *)
(*    the queue by a decision's housekeeping, only while someone waits,    *)
(*    at most one per write, never the claimer's own (`housekeep`,         *)
(*    `graceRanOut`, MAX_GRACE_RECLAIMS_PER_WRITE in lock-store.ts);       *)
(*  - runs that own several calls on the key, woken once per run           *)
(*    (`publishLockHandoffWakes`: "One wake per run"), each delivery       *)
(*    asking the store about every open call of the run (`lockDue`,        *)
(*    `acquireLock` in spec9/delivery.ts), each ask its own decision;      *)
(*  - abandonment: a flag the server never sees. An abandoned call is      *)
(*    claimed like any other and released by its run right after          *)
(*    (`Release` is the same write as a wanted call's; the SDK just makes  *)
(*    it at once);                                                         *)
(*  - a run that never comes (`GoStuck`: its deployment is gone, it is     *)
(*    paused, every wake to it is lost): wakes to it replay nothing, it    *)
(*    never claims, never releases, and it has NOT ended, so reclaim and   *)
(*    the tick's ended-run close never touch its calls;                    *)
(*  - a run that ends (`End`), then reclaim closing each of its calls in   *)
(*    its own step (`Reclaim`), a claim already in flight landing between  *)
(*    (`Claim` of an ended run's call).                                    *)
(*                                                                         *)
(* Time is abstracted as in LockTicks: `Age` says a grant's grace ran out, *)
(* `AgeResend` that it is old enough to re-send, `LeaseRunsOut` that a     *)
(* lease ran out; weak fairness says they happen, not when.  A LIVE run    *)
(* can be slower than the grace only MaxSlow times in all (otherwise a     *)
(* run that is over a minute late for every wake forever starves itself,   *)
(* which is the grace working as designed).                                *)
(*                                                                         *)
(* A tick (`Tick`) is taken while some LIVE run has a call queued or       *)
(* granted: `LockTicks.tla` checks that such a chain stays alive.  A stuck *)
(* run's own deployment is assumed not to tick (it may be gone).           *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
    Calls,       \* the lock calls: pairs <<run, n>>
    Cap,         \* the shard's slots
    MayAbandon,  \* calls the workflow may dispose of while they wait
    MayStick,    \* runs that may stop coming without ending
    MayEnd,      \* runs that may end (reclaim then closes their calls)
    Grace,       \* housekeeping sends stale grants back (the shipped store)
    Ticks,       \* lock ticks run while a live run waits
    Resend,      \* answering writes re-send old grants' wakes
    EndWakes,    \* whether a reclaim close wakes whom it grants: subset of BOOLEAN
    MaxLosses,   \* wakes lost, in all
    MaxSlow,     \* times a live run's grant may pass its grace, in all (-1: no bound)
    MaxCycles    \* bound of the send-back counter (0: not counted)

RunOf(c) == c[1]
Runs == {RunOf(c) : c \in Calls}
NoCall == <<"none", 0>>

\* Scenarios (a cfg substitutes one for Calls).
ThreeRuns == {<<"A", 1>>, <<"B", 1>>, <<"C", 1>>}
FourRuns == {<<"A", 1>>, <<"B", 1>>, <<"C", 1>>, <<"D", 1>>}
RetryLoop == {<<"A", 1>>, <<"B", 1>>, <<"B", 2>>, <<"B", 3>>, <<"C", 1>>}
RetryLoop2 == {<<"A", 1>>, <<"B", 1>>, <<"B", 2>>, <<"C", 1>>}
SameRun == {<<"B", 1>>, <<"B", 2>>, <<"C", 1>>}
AbB2 == {<<"B", 2>>}
AbB1 == {<<"B", 1>>}
AbB12 == {<<"B", 1>>, <<"B", 2>>}
AbAllB == {c \in Calls : RunOf(c) = "B"}

VARIABLES
    st,         \* each call: idle, queued, granted, held, done
    queue,      \* the waiters, in order
    woken,      \* a wake for the RUN is in flight
    ask,        \* a claim (`lock_acquired`) for the call is in flight
    old,        \* its grant is old enough to re-send
    stale,      \* its grant's grace has run out
    expired,    \* a holder's lease has run out
    runst,      \* each run: live, stuck, ended
    abandoned,  \* the workflow disposed of the call while it waited
    losses, slow, cycles

vars == <<st, queue, woken, ask, old, stale, expired, runst, abandoned,
          losses, slow, cycles>>

Init ==
    /\ st = [c \in Calls |-> "idle"]
    /\ queue = <<>>
    /\ woken = [r \in Runs |-> FALSE]
    /\ ask = [c \in Calls |-> FALSE]
    /\ old = [c \in Calls |-> FALSE]
    /\ stale = [c \in Calls |-> FALSE]
    /\ expired = [c \in Calls |-> FALSE]
    /\ runst = [r \in Runs |-> "live"]
    /\ abandoned = [c \in Calls |-> FALSE]
    /\ losses = 0
    /\ slow = 0
    /\ cycles = 0

-----------------------------------------------------------------------------
\* A decision over S = [st, queue, woken, old, stale].

Now == [st |-> st, queue |-> queue, woken |-> woken, old |-> old,
        stale |-> stale]

Taken(S) == {c \in Calls : S.st[c] \in {"granted", "held"}}

RECURSIVE FillFrom(_, _)
FillFrom(S, wake) ==
    IF S.queue = <<>> \/ Cardinality(Taken(S)) >= Cap THEN S
    ELSE LET h == Head(S.queue) IN
         FillFrom([S EXCEPT !.st[h] = "granted", !.queue = Tail(S.queue),
                            !.woken[RunOf(h)] = (wake \/ @),
                            !.old[h] = FALSE, !.stale[h] = FALSE], wake)

Expire(S) ==
    [S EXCEPT !.st = [c \in Calls |-> IF S.st[c] = "held" /\ expired[c]
                                      THEN "done" ELSE S.st[c]]]

\* The stale grant a decision sends back: one when someone waits and there
\* is one that is not the claimer's own (`self`), else none.
Picks(S, self) ==
    LET E == Expire(S)
        cand == {c \in Calls : E.st[c] = "granted" /\ E.stale[c] /\ c # self}
    IN IF Grace /\ E.queue # <<>> /\ cand # {} THEN cand ELSE {NoCall}

SendBack(S, c) ==
    [S EXCEPT !.st[c] = "queued", !.queue = Append(S.queue, c),
              !.stale[c] = FALSE, !.old[c] = FALSE]

Housekeep(S, wake, pick) ==
    LET E == Expire(S)
        G == IF pick = NoCall THEN E ELSE SendBack(E, pick)
    IN FillFrom(G, wake)

Resent(S) ==
    IF ~Resend THEN S
    ELSE [S EXCEPT !.woken = [r \in Runs |->
                     S.woken[r] \/ \E c \in Calls : RunOf(c) = r
                                       /\ S.st[c] = "granted" /\ S.old[c]],
                   !.old = [c \in Calls |->
                     IF S.st[c] = "granted" THEN FALSE ELSE S.old[c]]]

Apply(S, pick) ==
    /\ st' = S.st
    /\ queue' = S.queue
    /\ woken' = S.woken
    /\ old' = S.old
    /\ stale' = S.stale
    /\ cycles' = IF pick # NoCall /\ cycles < MaxCycles THEN cycles + 1
                 ELSE cycles

-----------------------------------------------------------------------------

\* @step a live run makes a new call: held at once, or appended (no decision)
Arrive(c) ==
    /\ st[c] = "idle"
    /\ runst[RunOf(c)] = "live"
    /\ LET S == IF queue = <<>> /\ Cardinality(Taken(Now)) < Cap
                THEN [Now EXCEPT !.st[c] = "held"]
                ELSE [Now EXCEPT !.st[c] = "queued", !.queue = Append(queue, c)]
       IN Apply(Resent(S), NoCall)
    /\ UNCHANGED <<ask, expired, runst, abandoned, losses, slow>>

\* @step the workflow disposes of a call that still waits (nothing is written)
Abandon(c) ==
    /\ c \in MayAbandon
    /\ ~abandoned[c]
    /\ st[c] \in {"queued", "granted"}
    /\ runst[RunOf(c)] = "live"
    /\ abandoned' = [abandoned EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<st, queue, woken, ask, old, stale, expired, runst, losses,
                   slow, cycles>>

\* @step a wake reaches its run: a live one asks about every open call of its
Deliver(r) ==
    /\ woken[r]
    /\ woken' = [woken EXCEPT ![r] = FALSE]
    /\ ask' = IF runst[r] = "live"
              THEN [c \in Calls |-> ask[c] \/ (RunOf(c) = r
                                     /\ st[c] \in {"queued", "granted"})]
              ELSE ask
    /\ UNCHANGED <<st, queue, old, stale, expired, runst, abandoned, losses,
                   slow, cycles>>

\* @step a wake is lost
LoseWake(r) ==
    /\ woken[r]
    /\ losses < MaxLosses
    /\ woken' = [woken EXCEPT ![r] = FALSE]
    /\ losses' = losses + 1
    /\ UNCHANGED <<st, queue, ask, old, stale, expired, runst, abandoned,
                   slow, cycles>>

\* @step a claim lands on the store: housekeeping (never its own grant sent
\* back), then granted -> held; still queued is a 425; over is answered.
\* It lands whatever became of the run since it was sent.
Claim(c) ==
    /\ ask[c]
    /\ ask' = [ask EXCEPT ![c] = FALSE]
    /\ IF st[c] \notin {"queued", "granted"}
       THEN UNCHANGED <<st, queue, woken, old, stale, cycles>>
       ELSE \E pick \in Picks(Now, c) :
              LET H == Housekeep(Now, TRUE, pick)
                  R == Resent(IF H.st[c] = "granted"
                              THEN [H EXCEPT !.st[c] = "held"] ELSE H)
              IN Apply(R, pick)
    /\ UNCHANGED <<expired, runst, abandoned, losses, slow>>

\* @step a live run gives a held slot back: a wanted call when its section
\* ends, an abandoned one at once. The same write.
Release(c) ==
    /\ st[c] = "held"
    /\ runst[RunOf(c)] = "live"
    /\ \E pick \in Picks([Now EXCEPT !.st[c] = "done"], NoCall) :
         Apply(Resent(Housekeep([Now EXCEPT !.st[c] = "done"], TRUE, pick)),
               pick)
    /\ UNCHANGED <<ask, expired, runst, abandoned, losses, slow>>

\* @step a holder's lease runs out
LeaseRunsOut(c) ==
    /\ st[c] = "held"
    /\ ~expired[c]
    /\ expired' = [expired EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<st, queue, woken, ask, old, stale, runst, abandoned,
                   losses, slow, cycles>>

\* @step an unclaimed grant's grace runs out
Age(c) ==
    /\ st[c] = "granted"
    /\ ~stale[c]
    /\ \/ runst[RunOf(c)] # "live" /\ UNCHANGED slow
       \/ /\ runst[RunOf(c)] = "live"
          /\ (MaxSlow < 0 \/ slow < MaxSlow)
          /\ slow' = IF MaxSlow < 0 THEN slow ELSE slow + 1
    /\ stale' = [stale EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<st, queue, woken, ask, old, expired, runst, abandoned,
                   losses, cycles>>

\* @step an unclaimed grant grows old enough to re-send
AgeResend(c) ==
    /\ st[c] = "granted"
    /\ ~old[c]
    /\ old' = [old EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<st, queue, woken, ask, stale, expired, runst, abandoned,
                   losses, slow, cycles>>

\* @step a lock tick: one housekeeping decision, while a live run waits
Tick ==
    /\ Ticks
    /\ \E c \in Calls : st[c] \in {"queued", "granted"}
                        /\ runst[RunOf(c)] = "live"
    /\ \E pick \in Picks(Now, NoCall) :
         Apply(Resent(Housekeep(Now, TRUE, pick)), pick)
    /\ UNCHANGED <<ask, expired, runst, abandoned, losses, slow>>

\* @step a run stops coming, without ending
GoStuck(r) ==
    /\ r \in MayStick
    /\ runst[r] = "live"
    /\ runst' = [runst EXCEPT ![r] = "stuck"]
    /\ UNCHANGED <<st, queue, woken, ask, old, stale, expired, abandoned,
                   losses, slow, cycles>>

\* @step a run ends
End(r) ==
    /\ r \in MayEnd
    /\ runst[r] # "ended"
    /\ runst' = [runst EXCEPT ![r] = "ended"]
    /\ UNCHANGED <<st, queue, woken, ask, old, stale, expired, abandoned,
                   losses, slow, cycles>>

\* @step reclaim closes one open call of a run that ended
Reclaim(c) ==
    /\ runst[RunOf(c)] = "ended"
    /\ st[c] \in {"queued", "granted", "held"}
    /\ LET S == [Now EXCEPT !.st[c] = "done",
                            !.queue = SelectSeq(queue, LAMBDA x : x # c)]
       IN \E pick \in Picks(S, NoCall), wake \in EndWakes :
            Apply(Housekeep(S, wake, pick), pick)
    /\ UNCHANGED <<ask, expired, runst, abandoned, losses, slow>>

Next ==
    \/ \E c \in Calls : Arrive(c) \/ Abandon(c) \/ Claim(c) \/ Release(c)
                        \/ LeaseRunsOut(c) \/ Age(c) \/ AgeResend(c)
                        \/ Reclaim(c)
    \/ \E r \in Runs : Deliver(r) \/ LoseWake(r) \/ GoStuck(r) \/ End(r)
    \/ Tick

Fairness ==
    /\ \A c \in Calls : /\ WF_vars(Claim(c))
                        /\ WF_vars(Release(c))
                        /\ WF_vars(LeaseRunsOut(c))
                        /\ WF_vars(Age(c))
                        /\ WF_vars(AgeResend(c))
                        /\ WF_vars(Reclaim(c))
    /\ \A r \in Runs : WF_vars(Deliver(r))
    /\ WF_vars(Tick)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Properties

Admission == Cardinality(Taken(Now)) <= Cap

QueueMatches ==
    /\ \A c \in Calls : st[c] = "queued" <=> \E i \in 1..Len(queue) : queue[i] = c
    /\ \A i, j \in 1..Len(queue) : i # j => queue[i] # queue[j]

LiveRun(c) == runst[RunOf(c)] = "live"

\* Every call of a live run that waits is eventually served or over (or its
\* run stops being live).  Wanted and abandoned calls alike.
WaiterServed ==
    \A c \in Calls :
        (st[c] \in {"queued", "granted"} /\ LiveRun(c))
            ~> (st[c] \in {"held", "done"} \/ ~LiveRun(c))

\* An abandoned call of a live run does not linger: it ends (claimed and
\* released, or reclaimed).
AbandonedDrains ==
    \A c \in Calls :
        (abandoned[c] /\ LiveRun(c)) ~> (st[c] = "done" \/ ~LiveRun(c))

\* A run that ended leaves nothing on the shard.
EndedLeavesNothing ==
    \A c \in Calls :
        (runst[RunOf(c)] = "ended") ~> (st[c] \in {"idle", "done"})

\* No slot stays out of use for good while a live run waits: slots taken by
\* live runs' grants and unexpired holds are in use; anything else (a stuck
\* run's grant, an expired hold) is not.
InUse == {c \in Calls : LiveRun(c) /\ (st[c] = "granted"
                                       \/ (st[c] = "held" /\ ~expired[c]))}
LiveWaiter == \E c \in Calls : st[c] = "queued" /\ LiveRun(c)
NoSlotLostForGood ==
    (LiveWaiter /\ Cardinality(InUse) < Cap)
        ~> (~LiveWaiter \/ Cardinality(InUse) >= Cap)

\* Witness hunting (each is expected to be VIOLATED; the trace is the witness).
NeverCycles == cycles < MaxCycles
Unbounded == -1
A == <<"A", 1>>
B == <<"B", 1>>
C == <<"C", 1>>
\* (c): A released, the abandoned B was claimed and released by its live
\* run, and that release handed the slot to C and woke it.
NoHappyPath == ~(st[A] = "done" /\ st[B] = "done" /\ abandoned[B]
                 /\ st[C] = "granted" /\ woken["C"]
                 /\ runst["B"] = "live")
=============================================================================
