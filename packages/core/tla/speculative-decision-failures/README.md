# Faults during speculative decisions

A workflow awaits a warm-up step while a hook can select a different branch. When the warm-up resolves, the workflow chooses A or B and starts an external effect. This model tracks the effect separately from the volatile decision, each event-store POST, its acknowledgment, the durable event log, and the queue lease.

The [ordering model](../consumption-order/) checks the order in which arbitrary events are consumed. Here one hook can influence one decision, so the warm-up's mark needs only one bit to record whether its observed prefix included the hook. The hook can commit before the owner sees it.

## Guarantees checked

- With a fence, compatible readers and prefix-committing writes, cold replay selects the recorded branch. Every recorded outcome has its matching start, every start has its prerequisite, and the queue is acknowledged only after a durable terminal outcome.
- On the awaited path every effect in a settled run has a recorded start. Under a serial owner, a step that waits for its durable start and allows zero retries also performs at most one external effect. Death after the start can leave a failed step.
- A dropped queue acknowledgment after a durable outcome allows redelivery to finish without repeating the effect. Eventual acknowledgment assumes a recovering queue, finite faults and weak fairness of productive actions.
- A receiver that deduplicates independently per branch performs each branch's effect at most once. An orphaned effect from another branch can still have happened.

## Counterexamples

| Fault or changed assumption | What TLC reaches |
| --- | --- |
| Warm-up POST lost, or owner crashes before its buffered suffix is sent | A runs externally, the hook commits, and recovery records B. The final log has no start for A. |
| Warm-up commits and its response is lost | The warm-up preserves the branch. If A already ran and its own events were still buffered, recovery can run A twice. |
| An earlier POST commits and its response is lost | The owner has already performed A, but its warm-up outcome and start A are buffered behind the earlier POST. A hook and redelivery produce a log containing only B. Every POST the store received can have succeeded. |
| An ordinary step loses its outcome POST | Its durable start survives and a retry repeats the external effect, including when speculation is disabled. |
| A receiver returns cached success for the same ordinal in both branches | A's orphaned effect claims the key. B's recorded success can then correspond to an effect that only A performed. |
| An older reader ignores marks | A physically earlier hook changes the replayed branch. |
| A timed-out POST reaches storage after replacement, with fencing disabled | Both owners' requests append the same logical event. |
| A coalesced batch admits a later item of a different step after refusing its prerequisite | The later step's start is durable without the warm-up outcome it depended on. This control exercises a partial response permitted by the per-entity batch contract. |
| The queue stays unavailable | Eventual acknowledgment fails. |

## Bounds and assumptions

There is one already-published message, at most two serial deliveries, one owner failure, one hook, one optional earlier pipeline POST, and one queue outage. A previously timed-out POST can race the replacement writer and either side can lose the fence. A hook observation and a POST acknowledgment can be independently delayed. The partial-batch control relaxes the prefix assumption explicitly. The model abstracts the precise slot numbers, transport batching, VM replay, simultaneous live step owners, initial run publication, and external API error responses.

## Running TLC

Use Python 3, Java 11 or later, and the TLA+ 1.8.0 tools. Run these commands from this directory. The runner also recognizes the release JAR in the same cache as the ordering model's checker.

```sh
curl -fL https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar -o /tmp/tla2tools-1.8.0.jar
export TLA2TOOLS_JAR=/tmp/tla2tools-1.8.0.jar
python3 check.py
python3 check.py --trace WitnessOrphanAfterPriorAckLoss
```

The `TLA+ Models` workflow (`.github/workflows/tla-models.yml`) runs the whole matrix whenever a model changes.

`cases.json` lists the common checks, parameter overrides, and the expected failing property for each control. The runner checks each expected violation by name and exits unsuccessfully on an unexpected result. Set `JAVA` to choose a Java executable.
