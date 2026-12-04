---
'@workflow/world-postgres': patch
---

Keep a database outage from holding a spec 9 run's messages for the stale-lock window. A delivery that loses its connection while releasing its run's delivery lease (or hits a pre-send connection error checking for a coalesced wake) now retries with jittered backoff until the database is back, fenced on the worker holding the job lock. When Graphile Worker gives up a worker because a transient database error prevented recording a job's outcome, the queue now unlocks that worker's job for prompt redelivery instead of leaving it locked for up to 4 hours.
