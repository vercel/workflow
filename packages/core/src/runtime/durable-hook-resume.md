# Durable hook resume

resumeHook() durably writes hook_received and only then publishes the workflow wake, so a resolved call can never be lost to a disposal race.

## Motivation

The previous lazy path published the serialized hook payload on the workflow
queue and left the queue consumer to create `hook_received`. If the hook was
disposed after `resumeHook()` returned but before the consumer write committed,
that write was rejected and the acknowledged queue delivery could not resume the
workflow: the caller was told the resume succeeded, and it was lost.

`resumeHook()` now resolves only after both the durable event write and the
workflow wake have succeeded, in that order.

## Design

The dispatch is strictly serial:

1. The hook is resolved by token. An unknown token throws `HookNotFoundError`.
2. The producer writes `hook_received` durably into the run's event log. A
   client-minted `resumeId` and payload digest ride the write when the backend
   supports atomic resume claims, so transport-level retries of the same write
   converge on exactly one committed event. A write refused because the hook
   was disposed or the run ended throws `HookNotFoundError`.
3. Only after the write is acknowledged does the producer publish the workflow
   wake. The wake carries no payload — the payload lives in the event log — so
   nothing rides on the queue message but the trigger. Publication is retried
   a bounded number of times.

Because the event is committed before the wake exists, a disposal or run
completion racing the queue delivery cannot erase a resume the caller was told
succeeded: the delivery replays the committed event from the log.

- `ResumedHook.resilientResume` remains on the type for source compatibility
  and is no longer set. The internal `resumeHookDurable()` entry point is
  removed; `resumeHook()` itself now provides the durable guarantee.

A resolved call proves that the event is durable and the wake was accepted.
`HookNotFoundError` proves this invocation committed no event. Any other thrown
error is ambiguous only in *dispatch*, never in durability: a wake failure
after the write leaves the event committed, and any later wake of the run
(from any source) delivers it. A fresh `resumeHook()` invocation mints a new
`resumeId`, so blindly retrying a failed call can append a second
`hook_received`, unless the caller passes the same `idempotencyKey` on every
attempt (below).

## Caller idempotency keys

`resumeHook(token, payload, { idempotencyKey })` names the resume, so separate
calls share one `resumeId` instead of minting one each:
`rk_<HMAC(k, "key")[:28]>_<HMAC(k, "payload" ‖ sha256(payload))[:28]>` (hex, 60
characters, under the 64-byte `resumeId` cap Worlds enforce), with
`k = sha256(namespace ‖ hookId ‖ key)`. Binding the hook scopes a key to one
hook, so a key reused on another hook of the same run is a separate resume
(the pre-check only lists one hook's events). The payload half covers the
payload serialized without encryption or compression, keyed by the caller's
key because `resumeId` is stored in clear: a bare hash of a small payload
could be confirmed by guessing, without the run's encryption key. That
protection is only as strong as the key is hard to guess. The stored
bytes cannot be compared across calls: `encr` draws a fresh nonce and `encp` a
fresh ephemeral key per call, and world-postgres checks a write's
`resumePayloadDigest` against the bytes it stores. So the write itself still
carries the byte digest, exactly as an unkeyed write does, and payload
identity lives in the `resumeId`.

A keyed attempt, after the hook lookup and before serializing:

1. Refuses (before writing) unless the backend deduplicates resumes: the same
   attestation as `canClaimResume`, or on the invoke path the static
   `hookResumeDedup` capability, which is what makes the executor attach the
   resumeId.
2. Lists the hook's events and looks for a `hook_received` whose `resumeId`
   has the key's prefix. Same `resumeId`: a repeat, so it re-publishes the wake
   (in case the earlier call stopped between its write and its wake) and
   resolves with `deduplicated: true`. Different payload half:
   `HookResumeConflictError`.
3. Otherwise delivers as usual. Concurrent calls with one key and one payload
   race to the same `resumeId` with different bytes; the losers are refused as
   a resumeId reuse (world-local `EntityConflictError`, world-postgres 422, the
   invoke mailbox 409), look again, and resolve as repeats.

Concurrent calls with one key and *different* payloads write different
`resumeId`s and are not detected; sequential ones are. A force-claim redirect
carries the key to the new owner's hook, where the pre-check runs again. Payloads with streams or a `Request` are refused, since their serialized
form names fresh streams on every call. Calls without a key do none of this.

## Behavior change: resumes against an ended run

The lazy path never observed the server's rejection — it published a message
and resolved, so a resume against a run that had already ended reported
success (reachable whenever the hook record outlives its run, e.g. token
retention). The durable write restores the check: **a resume against an ended
run now throws `HookNotFoundError`**, and a late webhook delivery to a
finished run answers 404 where it previously answered 202. Senders that treat
4xx as terminal will stop retrying such deliveries; that is the correct
signal, since nothing can resume an ended run.

A transient write conflict (HTTP 409, e.g. an event-slot conflict that
escaped the server's internal retry budget under contention) is no longer
re-keyed to `HookNotFoundError`. It surfaces as a retryable error, and its
rejected transaction committed nothing, so retrying the resume is safe.

## Compatibility

Nothing about the queue message changes: the wake has the same shape the
sequential path always published, so no consumer, backend, or server
coordination is needed and either side can roll back independently.

Consumers continue to accept legacy `hookInput` messages from older producers,
materializing their payload before replay. This permits rolling upgrades
without a coordinated producer and consumer deployment.

`WORKFLOW_DISABLE_LAZY_HOOK_RESUME` no longer gates anything and is ignored:
there is no lazy path left to disable.
