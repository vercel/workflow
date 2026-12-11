---
'@workflow/world': minor
---

Add spec version 11 with the lock events and the `locks` World capability for `experimental_lock()`. Add the `lockTicks` capability, `World.locks.tick()` and the lock tick queue (`getLockTickQueueName()`, `LockTickPayloadSchema`), so a World can wake waiting calls from one recurring tick per lock queue. A lock's lease is from 1 minute to 1 day (`MIN_LOCK_LEASE_MS`, `MAX_LOCK_LEASE_MS`), 1 hour by default.
