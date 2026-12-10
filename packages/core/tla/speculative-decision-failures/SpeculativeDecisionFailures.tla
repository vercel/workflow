------------------------- MODULE SpeculativeDecisionFailures --------------------------
EXTENDS Naturals, Sequences

\* cases.json selects the fault and guarantee being checked.
CONSTANTS Speculate, StrictBody, HonorMarks, UseFence, AllowPartial,
          ReceiverKey, FaultMode, RecoverQueue, EarlierPOST

Branches == {"A", "B"}
NoMark == 0 - 1
Event(k, b, m) == [kind |-> k, branch |-> b, mark |-> m]
NoEvent == Event("none", "-", NoMark)
Hook == Event("hook", "-", NoMark)
Own(history) == SelectSeq(history, LAMBDA e : e.kind # "hook")
Has(history, kind) == \E i \in DOMAIN history : history[i].kind = kind
Index(history, kind) == CHOOSE i \in DOMAIN history : history[i].kind = kind
Find(history, kind) == history[Index(history, kind)]
InitialPipeline(history) == IF EarlierPOST /\ ~Has(history, "prime") /\ ~Has(history, "warm")
                       THEN <<Event("prime", "-", NoMark)>> ELSE <<>>
Finished(history) == Has(history, "result") \/ Has(history, "failed")
Branch(switch) == IF switch THEN "B" ELSE "A"

\* Only the warm outcome decides another branch here; other records have NoMark.
\* First the pump awaits a single hook. When a warm-up step resolves it
\* chooses A unless the pump has consumed the hook, then executes that
\* external effect. For a single foreign event, one bit is an exact
\* representation of whether consumedThrough covers the hook's slot.
ReplayBranch(history) ==
  IF HonorMarks /\ Find(history, "warm").mark # NoMark THEN Branch(Find(history, "warm").mark = 1)
  ELSE Branch(Has(history, "hook") /\ Index(history, "hook") < Index(history, "warm"))

VARIABLES log,           \* committed records surviving every delivery
          queue,         \* lease on the previously published message
          gen, phase,    \* active delivery and its local control state
          observedHook,  \* hook payload already seen by this delivery
          branch, todo,  \* volatile choice and ordered unsent writes
          expected,      \* expected in-band sequence on the next POST
          wire, late,    \* current POST and one timed-out, delayed POST
          effects,       \* external counts by branch, never rolled back
          queueOutage
vars == <<log, queue, gen, phase, observedHook, branch, todo, expected, wire,
          late, effects, queueOutage>>
Empty == [status |-> "none", item |-> NoEvent, seq |-> 0]
Request(e, n) == [status |-> "sent", item |-> e, seq |-> n]

Init ==
  /\ log = <<>> /\ queue = "ready" /\ gen = 0 /\ phase = "idle" /\ branch = "-"
  /\ todo = <<>> /\ expected = 0 /\ wire = Empty /\ late = Empty
  /\ observedHook = FALSE
  /\ effects = [b \in Branches |-> 0] /\ queueOutage = "unused"

\* Deliveries read durable storage from cold. An ordinary started body
\* without an outcome can be retried. A no-retries step consumes its durable
\* attempt and fails instead. An already terminal run is acknowledged.
Reload ==
  /\ expected' = Len(Own(log))
  /\ phase' = CASE Finished(log) -> "terminal"
              [] Has(log, "start") -> IF StrictBody THEN "fail" ELSE "effect"
              [] Has(log, "warm") -> "decide"
              [] OTHER -> "warm"
  /\ branch' = IF Has(log, "start") THEN Find(log, "start").branch
             ELSE IF Has(log, "warm") THEN ReplayBranch(log) ELSE "-"
  /\ todo' = InitialPipeline(log)
  /\ observedHook' = Has(log, "hook")

Deliver ==
  /\ queue = "ready" /\ phase = "idle" /\ gen < 2
  /\ gen' = gen + 1 /\ queue' = "leased"
  /\ Reload
  /\ UNCHANGED <<log, wire, late, effects, queueOutage>>

Foreign ==
  /\ ~Has(log, "hook") /\ ~Finished(log)
  /\ log' = Append(log, Hook)
  /\ UNCHANGED <<observedHook, queue, gen, phase, branch, todo, expected, wire, late, effects, queueOutage>>

ObserveHook ==
  /\ queue = "leased" /\ Has(log, "hook") /\ ~observedHook
  /\ observedHook' = TRUE
  /\ UNCHANGED <<log, queue, gen, phase, branch, todo, expected, wire, late, effects, queueOutage>>

\* Observation at the warm outcome is explicit. A hook that arrives later
\* can take a lower physical slot than W without changing the decision.
WarmMark == IF ~Speculate THEN NoMark ELSE IF observedHook THEN 1 ELSE 0
MakeWarm ==
  /\ phase = "warm"
  /\ branch' = Branch(observedHook)
  /\ todo' = Append(todo, Event("warm", "-", WarmMark))
  /\ phase' = IF Speculate THEN "decide" ELSE "awaitWarm"
  /\ UNCHANGED <<observedHook, log, queue, gen, expected, wire, late, effects, queueOutage>>

MakeStart ==
  /\ phase = "decide" /\ branch \in Branches
  /\ todo' = Append(todo, Event("start", branch, NoMark))
  /\ phase' = IF Speculate /\ ~StrictBody THEN "effect" ELSE "awaitStart"
  /\ UNCHANGED <<observedHook, log, queue, gen, branch, expected, wire, late, effects, queueOutage>>

\* This change happens in an external system and survives the owner's death.
\* The outcome still has to travel through a distinct event-store POST.
Effect ==
  /\ phase = "effect" /\ branch \in Branches
  /\ effects' = IF ReceiverKey = "ordinal" /\ (effects["A"] + effects["B"]) > 0 THEN effects
               ELSE [effects EXCEPT ![branch] = IF ReceiverKey = "branch" THEN 1 ELSE @ + 1]
  /\ todo' = Append(todo, Event("result", branch, NoMark))
  /\ phase' = "awaitResult"
  /\ UNCHANGED <<observedHook, log, queue, gen, branch, expected, wire, late, queueOutage>>

FailStrict ==
  /\ phase = "fail" /\ todo' = Append(todo, Event("failed", branch, NoMark))
  /\ phase' = "awaitResult"
  /\ UNCHANGED <<observedHook, log, queue, gen, branch, expected, wire, late, effects, queueOutage>>

SendPOST ==
  /\ wire = Empty /\ todo # <<>>
  /\ wire' = Request(Head(todo), expected) /\ todo' = Tail(todo)
  /\ UNCHANGED <<observedHook, log, queue, gen, phase, branch, expected, late, effects, queueOutage>>

Admits(req) == ~UseFence \/ req.seq = Len(Own(log))
StorePOST ==
  /\ wire.status = "sent" /\ Admits(wire)
  /\ log' = Append(log, wire.item) /\ wire' = [wire EXCEPT !.status = "accepted"]
  /\ UNCHANGED <<observedHook, queue, gen, phase, branch, todo, expected, late, effects, queueOutage>>

RecvPOSTAck ==
  /\ wire.status = "accepted"
  /\ wire' = Empty /\ expected' = expected + 1
  /\ phase' = CASE phase = "awaitWarm" /\ wire.item.kind = "warm" -> "decide"
              [] phase = "awaitStart" /\ wire.item.kind = "start" -> "effect"
              [] phase = "awaitResult" /\ wire.item.kind \in {"result", "failed"} -> "terminal"
              [] OTHER -> phase
  /\ branch' = IF phase = "awaitWarm" /\ wire.item.kind = "warm" THEN ReplayBranch(log) ELSE branch
  /\ UNCHANGED <<observedHook, log, queue, gen, todo, late, effects, queueOutage>>

\* Failure consumes the attempt; the durable queue lease is retried. An
\* outstanding packet may still land after a replacement loaded the log.
Reset(packet) ==
  /\ phase' = "idle" /\ queue' = "ready" /\ todo' = <<>> /\ wire' = Empty
  /\ late' = packet /\ branch' = "-" /\ expected' = 0
  /\ observedHook' = FALSE
  /\ UNCHANGED <<log, gen, effects, queueOutage>>
Permit(name) == FaultMode = "all" \/ FaultMode = name
MayInterrupt == queue = "leased" /\ gen < 2
OutageDropsPOST == Permit("drop") /\ MayInterrupt /\ wire.status = "sent" /\ Reset(Empty)
LosePOSTAck == Permit("reply") /\ MayInterrupt /\ wire.status = "accepted" /\ Reset(Empty)
CrashOwner == Permit("crash") /\ MayInterrupt /\ wire = Empty /\ phase # "terminal" /\ Reset(Empty)
TimeoutPendingPOST == Permit("late") /\ MayInterrupt /\ wire.status = "sent" /\ Reset(wire)

ResolveLatePOST ==
  /\ late.status = "sent"
  /\ log' = IF Admits(late) THEN Append(log, late.item) ELSE log
  /\ late' = Empty
  /\ UNCHANGED <<observedHook, queue, gen, phase, branch, todo, expected, wire, effects, queueOutage>>

\* The competing/late POST advanced seqInBand. The active writer loses the
\* fence before it can append and reloads from durable storage. No third
\* queue failure is needed to model an in-place fence restart here.
FenceReload ==
  /\ wire.status = "sent" /\ ~Admits(wire)
  /\ wire' = Empty
  /\ Reload
  /\ UNCHANGED <<log, queue, gen, late, effects, queueOutage>>

QueueAck == /\ phase = "terminal" /\ queue = "leased" /\ queue' = "acked" /\ phase' = "idle"
            /\ UNCHANGED <<observedHook, log, gen, branch, todo, expected, wire, late, effects, queueOutage>>
LoseQueueAck == Permit("queueAck") /\ MayInterrupt /\ phase = "terminal" /\ Reset(Empty)
QueueDown == /\ queue = "ready" /\ queueOutage = "unused" /\ queue' = "down"
             /\ queueOutage' = "down" /\ UNCHANGED <<observedHook, log, gen, phase, branch, todo, expected, wire, late, effects>>
QueueUp == /\ RecoverQueue /\ queue = "down" /\ queue' = "ready" /\ queueOutage' = "recovered"
           /\ UNCHANGED <<observedHook, log, gen, phase, branch, todo, expected, wire, late, effects>>

\* Sensitivity control for a non-prefix *coalesced* batch answer: warm
\* belongs to an earlier step than start. If a legal per-item error can
\* refuse warm but admit start, per-entity ordering does not forbid this.
PartialAcrossSteps ==
  /\ AllowPartial /\ wire = Empty /\ Len(todo) >= 2
  /\ todo[1].kind = "warm" /\ todo[2].kind = "start"
  /\ expected = Len(Own(log)) /\ gen = 1
  /\ log' = Append(log, todo[2])
  /\ phase' = "idle" /\ queue' = "ready" /\ todo' = <<>> /\ branch' = "-" /\ expected' = 0
  /\ observedHook' = FALSE
  /\ UNCHANGED <<gen, wire, late, effects, queueOutage>>

Progress == Deliver \/ MakeWarm \/ MakeStart \/ Effect \/ FailStrict \/ SendPOST
            \/ StorePOST \/ RecvPOSTAck \/ ResolveLatePOST \/ FenceReload \/ QueueAck \/ QueueUp
Next == Progress \/ Foreign \/ ObserveHook \/ OutageDropsPOST \/ LosePOSTAck \/ TimeoutPendingPOST
        \/ CrashOwner \/ LoseQueueAck \/ QueueDown \/ PartialAcrossSteps
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

OneKind == \A i, j \in DOMAIN log : log[i].kind = log[j].kind => i = j
CausalLog == \A i \in DOMAIN log :
  /\ (log[i].kind = "start" => \E j \in 1..(i - 1) : log[j].kind = "warm")
  /\ (log[i].kind \in {"result", "failed"} => \E j \in 1..(i - 1) :
                           log[j].kind = "start" /\ log[j].branch = log[i].branch)
ReplayAgrees == (Has(log, "warm") /\ Has(log, "start")) =>
                  Find(log, "start").branch = ReplayBranch(log)
AckMeansTerminal == queue = "acked" => Finished(log)
ResultHasEffect == Has(log, "result") => effects[Find(log, "result").branch] > 0
NoOrphanAtTerminal == Finished(log) => \A b \in Branches :
       effects[b] > 0 => \E i \in DOMAIN log : log[i].kind = "start" /\ log[i].branch = b
AtMostOnceEffect == \A b \in Branches : effects[b] <= 1
EventuallyAcked == <>(queue = "acked")
=============================================================================
