------------------------- MODULE SnapshotBoundary -------------------------
EXTENDS Naturals, Sequences
CONSTANTS ValidateCut, CursorLags, CoverHeap
VARIABLES log, mark, read, fed, cursor, heapSawHook, result
vars == <<log, mark, read, fed, cursor, heapSawHook, result>>
None == 0 - 1
Has(s, e) == e \in {s[i] : i \in DOMAIN s}
Slot(s, e) == CHOOSE i \in DOMAIN s : s[i] = e

\* H is an unmarked foreign hook. S is the final inline step's marked
\* outcome. Two different deliveries of one run can observe different
\* prefixes. Only one ever writes S; the snapshot reader takes no fence.
Init == /\ log = <<>> /\ mark = None /\ read = None /\ fed = None
        /\ cursor = None /\ heapSawHook = FALSE /\ result = None

ReceiveHook == /\ ~Has(log, "H") /\ log' = Append(log, "H")
               /\ UNCHANGED <<mark, read, fed, cursor, heapSawHook, result>>
MakeOutcome == /\ mark = None
               /\ mark' \in 0..Len(log)
               /\ UNCHANGED <<log, read, fed, cursor, heapSawHook, result>>
CommitOutcome == /\ mark # None /\ ~Has(log, "S")
                 /\ log' = Append(log, "S")
                 /\ UNCHANGED <<mark, read, fed, cursor, heapSawHook, result>>
\* The reader captures its heap, which holds the whole log (`fed`). Its read
\* cursor is where it last listed the log to, and lags the heap when
\* CursorLags: the reader was handed the hook without listing it.
Capture == /\ fed = None /\ ~Has(log, "S")
           /\ fed' = Len(log) /\ heapSawHook' = Has(log, "H")
           /\ read' \in (IF CursorLags THEN 0..Len(log) ELSE {Len(log)})
           /\ UNCHANGED <<log, mark, cursor, result>>
\* The heap is stored later, with a cursor. Without CoverHeap that is the
\* read cursor. With it, the heap is stored only while the log still ends
\* where the heap does, with the cursor there.
Save == /\ fed # None /\ cursor = None
        /\ IF CoverHeap THEN Len(log) = fed /\ cursor' = fed
           ELSE cursor' = read
        /\ UNCHANGED <<log, mark, read, fed, heapSawHook, result>>

\* Consumption order for this two-event log or a suffix, with absolute
\* slot numbers. A marked S can precede H even when H is earlier on disk.
Order(s, offset) ==
  IF s = <<"H", "S">> /\ mark < offset + 1 THEN <<"S", "H">> ELSE s

\* The workflow returns the hook flag when S resolves.
Run(s, initiallySawHook) ==
  IF initiallySawHook THEN 1
  ELSE IF Has(s, "H") THEN IF Slot(s, "H") < Slot(s, "S") THEN 1 ELSE 0
  ELSE 0
Cold == Run(Order(log, 0), FALSE)

Restore == /\ cursor # None /\ Has(log, "S") /\ result = None
           /\ result' = IF ValidateCut /\ mark < cursor THEN Cold
                        ELSE Run(Order(SubSeq(log, cursor + 1, Len(log)), cursor),
                                 heapSawHook)
           /\ UNCHANGED <<log, mark, read, fed, cursor, heapSawHook>>
Next == ReceiveHook \/ MakeOutcome \/ CommitOutcome \/ Capture \/ Save \/ Restore
Spec == Init /\ [][Next]_vars
Agrees == result = None \/ result = Cold
=============================================================================
