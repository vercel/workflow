# Consumption order: TLA+ model

`ConsumptionOrder.tla` models run-ahead beside other writers on the single-orchestrator runtime, and the order a workflow consumes a log in when run-ahead writes carry `consumedThrough` marks (`src/runtime/spec9/consumption-order.ts`). It was written to check the ordering rule itself, apart from the code that implements it.

## What is modelled

- **The log.** A sequence of committed events. Events of the orchestrator and of other writers (hook payloads) are appended in any interleaving.
- **The orchestrator.** It makes events of two kinds: a *resolution* (a step outcome) and a *decision* (a step creation, which the workflow makes only once it has consumed everything the orchestrator holds). Each is written either on the awaited path (no mark, consumed once committed and held) or ahead (a mark, and the workflow consumes it before it commits). Writes commit in the order made.
- **What the orchestrator holds.** A prefix of the committed log, extended at any time by any amount (an answer, a report, the live feed, a read), plus its own run-ahead events it has not seen committed.
- **The mark.** How far that prefix reached when the event was made.
- **The workflow.** It consumes what the orchestrator holds, in `Order`.
- **Crashes.** The orchestrator can die at any point. The next one loads the committed log and replays it from cold in `Order`.

## What is checked

- `Total`: `Order` is a total order of every log and of every copy of one.
- `Stable`: what the live workflow consumed is never reordered. The order only grows at its end for the orchestrator that writes the log.
- `Fidelity`: for every committed decision, a replay of the committed log has consumed, before that decision, the resolutions the live workflow had consumed when it made it. For a decision written ahead, exactly those. For one on the awaited path, those first; a payload that landed below it while its write was in flight follows them, as without run-ahead.

## Configurations

| Config | Model | Expected |
| --- | --- | --- |
| `Marks` | The implementation: a mark names what the orchestrator held; one crash | holds |
| `Marks_Wide` | The same with a third foreign event and no crash | holds |
| `Marks_Reduced` | `Marks` with three own events instead of four, small enough to run in CI | holds |
| `NoMarks` | Run-ahead with replay in slot order | **violated** (`Fidelity`): the hazard marks exist for |
| `MarkAhead` | A mark may name committed events the orchestrator does not hold yet | **violated** (`Fidelity`): why the mark is read from the log, not from what the writer was answered |
| `MixedMarks` | A run-ahead event may go unmarked while marked ones are in flight | **violated** (`Stable`): why a delivery marks every run-ahead write or none |
| `Cov_*` | Coverage probes: a log that is consumed out of slot order; a decision made beside a payload it did not see | violated (the model reaches each) |

## Results

TLC, `MaxOwn = 4`, `MaxForeign = 2` (`Marks_Wide`: 3), `MaxCrashes = 1` (`Marks_Wide`: 0), run exhaustively:

| Config | Result | Distinct states |
| --- | --- | ---: |
| `Marks` | holds | 30,920,676 |
| `Marks_Wide` | holds | 88,571,927 |
| `Marks_Reduced` (`MaxOwn = 3`) | holds | 1,397,877 |
| `NoMarks` | violated (`Fidelity`) | 610 |
| `MarkAhead` | violated (`Fidelity`) | 963 |
| `MixedMarks` | violated (`Stable`) | 672 |
| `Cov_NeverReordered` | violated | 379 |
| `Cov_NeverDecidesBesidePayload` | violated | 751 |

For a violated configuration the count is the states explored until the first counterexample.

Run them with `./check.sh`. `Marks` takes about ten minutes on a laptop and `Marks_Wide` considerably longer; `./check.sh NoMarks.cfg MarkAhead.cfg MixedMarks.cfg` runs the controls in seconds. The script passes a control or a coverage probe only when TLC reports the invariant it is there for as the violated one: `Fidelity` for `NoMarks` and `MarkAhead`, `Stable` for `MixedMarks`, `Agrees` for the two snapshot controls, and its own for each `Cov_` probe. These results are from TLC 1.7.4; the script downloads 1.8.0, on which `Marks_Reduced` finds the same count. A violated configuration's count changes from run to run, since the search runs on several workers.

The `TLA+ Models` workflow (`.github/workflows/tla-models.yml`) runs `Marks_Reduced`, the controls, the coverage probes, the snapshot configurations and the [failure model](../speculative-decision-failures/)'s matrix whenever a model changes. `Marks` and `Marks_Wide` are run by hand. The workflow uses TLC 1.7.4, whose release jar is fixed and so can be verified by checksum.

## Not modelled

- Slots a speculative event is predicted at, and the repair when another writer takes one. The order depends on a marked event's mark, not its slot, so the model gives speculative events no slot.
- A second orchestrator writing at the same time. The in-band fence refuses it; the model has one writer at a time.
- Which runs allow speculative decisions. The model is a run that does, where other writers append hook payloads; a background step's outcome is another writer's event in the same way and is not modelled as its own kind, and neither are waits.
- That a step's outcome names at least its own creation, and an outcome behind an event the step wrote itself going the awaited way. Events here have no relation to each other beyond their order.
- The live QuickJS interpreter. Both engines write marks and replay them; the independent snapshot check below covers a QuickJS reader whose saved heap predates a crossing mark.

## QuickJS snapshot boundary

`SnapshotBoundary.tla` models one foreign hook receipt, one marked step outcome, and an overlapping read-only delivery that captures its heap and stores it later with a log cursor. The workflow returns whether it had seen the hook when the step resolved. The reader can hold the hook in its heap while the first delivery still has a marked outcome in flight.

| Config | Model | Expected | Distinct states |
| --- | --- | --- | ---: |
| `Snapshot_SlotCursor` | The cursor is where the heap ends; a restore orders only the events after it | **violated** (`Agrees`) | 43 |
| `Snapshot_ValidateCut` | The same, and a restore replays in full when the outcome's mark reaches below the cursor | holds | 43 |
| `Snapshot_LaggingCursor` | `Snapshot_ValidateCut` with the reader's own read cursor stored, which can lie below the hook its heap holds | **violated** (`Agrees`): a mark between the two passes the restore's check | 55 |
| `Snapshot_CoverHeap` | The implementation: the heap is stored only while the log ends where the heap does, with the cursor there | holds | 55 |

A violated configuration restores the heap to 1 while a full replay of the same durable events produces 0. All four run with:

```sh
./check.sh Snapshot_SlotCursor.cfg Snapshot_ValidateCut.cfg Snapshot_LaggingCursor.cfg Snapshot_CoverHeap.cfg
```

The corresponding runtime tests use a real QuickJS snapshot save and restore at a delivery handoff, with the read cursor at the heap's end and below it. The [failure model](../speculative-decision-failures/) tracks external effects, ambiguous POST results and queue redelivery.
