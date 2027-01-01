# @workflow/world-vercel

Resolved hook resumes use `/api/v4/runs/:runId/events/hook_received/resolved`.
This HTTP-only endpoint requires atomic resume deduplication, including when
the normal event transport uses WebSockets. Older servers and the dedup kill
switch reject before writing. Definite 400/404 refusals are preserved so core
can look up the token and fall back to ordinary delivery. The adapter retries
429 and explicit 503 `run-spec-version-changed` / `start-hook-run-pending`
admission refusals, using the same resume identity and bounded wait budgets.
It never re-sends after an uncertain transport failure: a lost response must not
become a safe-looking rejection after a backend rollback.

Core traces expose `workflow.hook.resume_route` (`lookup`, `resolved`, or
`resolved_fallback`) and `workflow.hook.resolved_refusal_status` on fallback.

Production workflow backend for Vercel platform deployments.

Integrates with Vercel's infrastructure for storage, queuing, and authentication. Handles workflow persistence and scaling in production environments.

Used by default for deployments on Vercel. Authentication and API endpoints are configured automatically in Vercel deployments.

## Concurrent hook registrations

Concurrent independent hook registrations use the existing single-event
requests. The Node.js runtime defers per-request history catch-up and reconciles
the committed events after all requests settle. The adapter supplies an optional
`eventCursor` in Vercel's cursor format and honors resolved hook metadata for this
path. A consecutive suffix needs no history read; missing or intervening events
retain the normal reload before continuation. No server upgrade or batch
registration endpoint is required.

The runtime applies this optimization only to hooks-only suspensions whose
registrations are all independent. Mixed suspensions, forced claims, and
same-token lifecycle operations keep the normal catch-up path without resolving
metadata for unused mutation responses. Runtime spans record
`workflow.concurrent_hooks.carried_forward` and, on fallback,
`workflow.concurrent_hooks.fallback_reason`; debug logs include the same outcome.

## Connection failures

Backend connection failures and interrupted event streams follow existing retry policies, including failures with unrecognized error codes. Repeated HTTP/2 session failures rebuild the shared events connection pool. Invalid backend URL protocols, embedded credentials, Fetch-blocked ports, and unsupported request headers fail immediately. Interrupted event writes retain their existing in-process retries; caller cancellations are excluded.

See [Backend connection failures](https://workflow-sdk.dev/docs/foundations/errors-and-retries#backend-connection-failures) for retry behavior and diagnostics.

## Events channel

Event writes go over a per-run WebSocket (the default `WORKFLOW_EVENTS_TRANSPORT`;
with `http`, only for the workflows listed in
`WORKFLOW_EVENTS_TRANSPORT_WS_OVERRIDE_WORKFLOWS`) only while that run's
channel is open. The queue handler opens it for each
delivery, so workflows need nothing extra. Code that writes a run's events
outside a delivery (a custom driver, a long-lived process) opens and releases
it itself; otherwise those writes go over HTTP:

```ts
import { createWorld, openEventsChannel } from '@workflow/world-vercel';

const world = createWorld();
const release = openEventsChannel(runId);
try {
  await world.events.create(runId, event);
} finally {
  release?.();
}
```

It returns `undefined`, and writes stay on HTTP, when the transport is
disabled or the World cannot hold a socket (a `projectConfig` World, as the
CLI uses).

## Stream writer sockets

Stream writes upgrade to a WebSocket by default; set
`WORKFLOW_STREAMS_TRANSPORT=http` to keep them on HTTP. A writer's first two
write groups go over HTTP while the socket opens in the background, and a writer
whose upgrade the server declines stays on HTTP.

Releasing a writer after its writes drain hands its socket, without closing the
shared stream, to the next writer of the same run and stream in the process,
which then writes its first group over it with no handshake. An idle socket
keeps its invocation open (`waitUntil`) and is closed after 2 seconds, or as
soon as the server drains or closes it. Reacquiring the released handle
continues over HTTP, and released writers never reconnect in the background.
The backend attributes every request on a connection to the `writerId` in the
URL it was opened with, which on a reused socket is the earlier writer's; the
client's write spans carry both (`workflow.stream.ws.writer_id`,
`workflow.stream.ws.connection_writer_id`).

Step-local `getWritable()` handles release their transport at step completion,
not between acquire/write/release cycles within the step. External
`Run#getWritable()` handles release it on the first observed unlock after pending
writes drain; subsequent writes through that same handle stay on HTTP. To retain
WebSocket transport across an external streaming burst, hold the writer lock
until the burst finishes. Call `releaseLock()` when finished contributing, not
`close()`, unless you intend to close the shared stream.

## Custom dispatcher

HTTP requests (including the queue) use shared undici dispatchers for connection pooling. Pass a custom `dispatcher` to override them, for example, to tune undici on newer Node.js runtimes:

```ts
import { Agent } from 'undici';
import { createWorld } from '@workflow/world-vercel';
import { setWorld } from '@workflow/core/runtime';

setWorld(createWorld({ dispatcher: new Agent({ connections: 16 }) }));
```

## Custom encryption key

Pass `getEncryptionKeyForRun` to override the default deployment-pinned `VERCEL_DEPLOYMENT_KEY` / `/v1/workflow/run-key` lookup with project-scoped or externally managed 32-byte AES-256 keys:

```ts
import { createWorld, deriveRunKey } from '@workflow/world-vercel';
import { setWorld } from '@workflow/core/runtime';

const projectKey = Buffer.from(process.env.WORKFLOW_PROJECT_KEY!, 'base64');

setWorld(
  createWorld({
    getEncryptionKeyForRun: async (runId) =>
      deriveRunKey(projectKey, process.env.VERCEL_PROJECT_ID!, runId),
  })
);
```

Returning `undefined` disables encryption for that run (without falling back to the default Vercel key path). Callbacks performing I/O should cache keys themselves, and every process reading or writing a run must return the same key.

## Caller user agent

Pass a `User-Agent` header to append a caller-specific product token while
preserving the world-vercel token:

```ts
import { createWorld } from '@workflow/world-vercel';

const world = createWorld({
  headers: { 'User-Agent': 'my-framework/1.2.3' },
});
```
