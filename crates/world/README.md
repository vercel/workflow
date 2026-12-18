# Native SDK World contract

`workflow-sdk-world` shares production history validation and handoff
between [SQLite](../world-local/) and [Postgres](../world-postgres/).
It has no database dependency. The [execution engine](../core/) has no
knowledge of storage formats, keys, SQL or queues.

Implement `Reader::snapshot` over one consistent prefix. Supply `Snapshot::project`
with the run identity, both cursors and events in physical order. Normalize
dates to milliseconds and detach the raw frame named by `payload_field`.
`Reader::replay` creates a read-only verifier. Only a full prefix can be
compared to the current run status.

For serial handoff, implement `handoff::World::append`. Check the run,
deployment, eligibility and both positions of `Fence` under the backend's
write lock. Commit `Write` with its entity changes and durable wake. An
external receipt advances only the physical cursor. Reject any displacement
without retrying a single statement out of context.

`handoff::deliver` takes the World and a language `Host`. Each invocation
loads a fresh snapshot and returns a committed receipt, waiting token,
completed step ID or terminal result. The host's `execute` callback runs
between the claim and result transactions. Its correlation ID is the stable
idempotency key. On failure discard the guest and reload. A committed open
claim belongs to the original worker's recovery protocol.

For queue-driven execution implement `handoff::Delivery` on a World that
owns a message and checks its lease on every append. `handoff::deliver_job`
also confirms pending starts, registers one-shot hooks and drives serial
sleeps. It keeps one live guest through serial steps, advancing it only
with committed events.
A redelivery can retry an uninterrupted chain of inline starts stamped with
its own message ID. The queue must durably schedule a continuation before
acknowledging `Action::Yielded`.

Commit `Change::Arm` with a durable timer at the supplied deadline. A
queue message only requests a delivery. `Action::Sleeping` reports the
recorded deadline even after a restart. Re-arm an early timer before
acknowledging it. `Change::Elapsed` is an in-band transition: check the
wait identity and deadline before returning success to the driver.
