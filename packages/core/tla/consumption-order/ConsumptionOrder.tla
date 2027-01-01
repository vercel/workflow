------------------------- MODULE ConsumptionOrder -------------------------
(***************************************************************************)
(* Run-ahead beside other writers, with `consumedThrough` marks.           *)
(*                                                                         *)
(* One orchestrator appends events to a run's log while other writers      *)
(* append theirs. The orchestrator hands some of its own events to the     *)
(* workflow before they commit (run-ahead). Each of those carries a mark:  *)
(* how far the orchestrator's copy of the log reached when the event was   *)
(* made. A replay consumes the committed log in `Order`, which is slot     *)
(* order except that an unmarked event precedes a marked one only when     *)
(* its slot is at or below that mark.                                      *)
(*                                                                         *)
(* Checked: what the live workflow consumed only ever grows at its end     *)
(* (`Stable`), and a replay of any committed log, after any crash, has     *)
(* consumed before each decision what the live workflow had consumed when  *)
(* it made that decision (`Fidelity`).                                     *)
(*                                                                         *)
(* See ../../src/runtime/spec9/consumption-order.ts.                       *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxOwn,      \* events the orchestrator may create
  MaxForeign,  \* events other writers may append
  MaxCrashes,  \* orchestrator crashes followed by a cold replay
  UseMarks,    \* FALSE: replay and live consume in slot order (control)
  MarkAhead,   \* TRUE: a mark may name committed events the orchestrator's
               \* copy of the log does not hold yet (control)
  MixedMarks   \* TRUE: a run-ahead event may go without a mark while marked
               \* ones are in flight (control)

VARIABLES
  log,         \* committed events, in slot order
  queue,       \* the orchestrator's events made and not yet committed
  known,       \* the orchestrator holds every committed event up to here
  consumed,    \* events the live workflow consumed, in order
  seen,        \* per decision id: what the workflow had consumed
  incarnation, \* which orchestrator is running
  nextId, ownMade, foreignMade, crashes

vars == <<log, queue, known, consumed, seen, incarnation, nextId, ownMade,
          foreignMade, crashes>>

NoMark == 0 - 1

\* kind "res" resolves something in the workflow (a step outcome, a hook
\* payload); kind "dec" is a decision the workflow made (a step creation).
Marked(e) == e.mark # NoMark

\* Whether V[i] is consumed before V[j]. An unmarked event is ordered by
\* its slot, which is its real one unless it is a speculative copy
\* (`MixedMarks`); a marked one is ordered by its mark.
Before(V, i, j) ==
  IF ~UseMarks \/ (Marked(V[i]) <=> Marked(V[j])) THEN i < j
  ELSE IF ~Marked(V[i]) THEN i <= V[j].mark
  ELSE ~(j <= V[i].mark)

Pos(V, i) == 1 + Cardinality({j \in DOMAIN V \ {i} : Before(V, j, i)})

IsTotal(V) == {Pos(V, i) : i \in DOMAIN V} = 1..Len(V)

Order(V) == [p \in 1..Len(V) |-> V[CHOOSE i \in DOMAIN V : Pos(V, i) = p]]

IsPrefix(s, t) == Len(s) <= Len(t) /\ SubSeq(t, 1, Len(s)) = s

Res(s) == SelectSeq(s, LAMBDA e : e.kind = "res")

\* The orchestrator's copy of the log: the committed events it holds, then
\* its own run-ahead events it has not seen committed, in the order made.
\* An event of its own on the awaited path joins only once it is held.
Unseen == SubSeq(log, known + 1, Len(log))
Speculative(e) == e.own /\ e.ahead /\ e.inc = incarnation
View ==
  SubSeq(log, 1, known) \o SelectSeq(Unseen, Speculative)
    \o SelectSeq(queue, Speculative)

UpToDate == consumed = Order(View)

Init ==
  /\ log = <<>> /\ queue = <<>> /\ known = 0 /\ consumed = <<>>
  /\ seen = <<>> /\ incarnation = 1 /\ nextId = 1
  /\ ownMade = 0 /\ foreignMade = 0 /\ crashes = 0

\* The orchestrator makes an event. A decision needs the workflow to have
\* consumed everything the orchestrator holds; an outcome is a step body's.
Make(kind, ahead) ==
  /\ ownMade < MaxOwn
  /\ kind = "dec" => UpToDate
  /\ \E m \in IF ~ahead THEN {NoMark}
              ELSE (IF MarkAhead THEN known..Len(log) ELSE {known})
                     \cup (IF MixedMarks THEN {NoMark} ELSE {}) :
       queue' = Append(queue, [id |-> nextId, own |-> TRUE, kind |-> kind,
                               mark |-> m, inc |-> incarnation,
                               ahead |-> ahead])
  /\ seen' = IF kind = "dec" THEN Append(seen, [id |-> nextId, at |-> consumed])
             ELSE seen
  /\ nextId' = nextId + 1 /\ ownMade' = ownMade + 1
  /\ UNCHANGED <<log, known, consumed, incarnation, foreignMade, crashes>>

\* Writes commit in the order made, at the next slot.
Commit ==
  /\ queue # <<>>
  /\ log' = Append(log, Head(queue)) /\ queue' = Tail(queue)
  /\ UNCHANGED <<known, consumed, seen, incarnation, nextId, ownMade,
                 foreignMade, crashes>>

\* Another writer appends (a hook payload).
Foreign ==
  /\ foreignMade < MaxForeign
  /\ log' = Append(log, [id |-> nextId, own |-> FALSE, kind |-> "res",
                         mark |-> NoMark, inc |-> 0, ahead |-> FALSE])
  /\ nextId' = nextId + 1 /\ foreignMade' = foreignMade + 1
  /\ UNCHANGED <<queue, known, consumed, seen, incarnation, ownMade, crashes>>

\* An answer, a report, the live feed or a read brings committed events.
Learn ==
  /\ known < Len(log)
  /\ \E k \in (known + 1)..Len(log) : known' = k
  /\ UNCHANGED <<log, queue, consumed, seen, incarnation, nextId, ownMade,
                 foreignMade, crashes>>

\* The workflow consumes what the orchestrator holds, in `Order`.
Pass ==
  /\ ~UpToDate /\ IsPrefix(consumed, Order(View))
  /\ consumed' = Order(View)
  /\ UNCHANGED <<log, queue, known, seen, incarnation, nextId, ownMade,
                 foreignMade, crashes>>

\* The orchestrator dies. The next one loads the log and replays from cold.
Crash ==
  /\ crashes < MaxCrashes
  /\ queue' = <<>> /\ known' = Len(log) /\ consumed' = Order(log)
  /\ incarnation' = incarnation + 1 /\ crashes' = crashes + 1
  /\ UNCHANGED <<log, seen, nextId, ownMade, foreignMade>>

Next ==
  \/ \E kind \in {"res", "dec"}, ahead \in BOOLEAN : Make(kind, ahead)
  \/ Commit \/ Foreign \/ Learn \/ Pass \/ Crash

Spec == Init /\ [][Next]_vars

\* `Order` is a total order of every log and of every copy of one.
Total == IsTotal(log) /\ IsTotal(View)

\* What the workflow consumed is never reordered: the order only grows at
\* its end for the orchestrator that writes the log.
Stable == IsPrefix(consumed, Order(View))

SeenOf(id) == (CHOOSE s \in {seen[i] : i \in DOMAIN seen} : s.id = id).at

\* A replay of the committed log, at any moment: before each committed
\* decision it has consumed the resolutions the live workflow had consumed
\* when it made that decision. For a decision written ahead, exactly those.
\* For one written on the awaited path, those first: a payload that landed
\* below it while its write was in flight follows them, as without
\* run-ahead.
Fidelity ==
  LET O == Order(log) IN
  \A p \in DOMAIN O :
    (O[p].own /\ O[p].kind = "dec") =>
      LET before == Res(SubSeq(O, 1, p - 1))
          live == Res(SeenOf(O[p].id))
      IN IF O[p].ahead THEN before = live ELSE IsPrefix(live, before)

\* Coverage: violated when the model reaches the case.
Cov_NeverReordered == \A i \in DOMAIN log : Order(log)[i] = log[i]
Cov_NeverDecidesBesidePayload ==
  ~\E i, j \in DOMAIN log :
     i < j /\ ~log[i].own /\ log[j].own /\ log[j].kind = "dec"
       /\ Marked(log[j]) /\ log[j].mark < i
=============================================================================
