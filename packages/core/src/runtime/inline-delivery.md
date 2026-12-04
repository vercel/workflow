# Inline orchestrator delivery from a calling route

`WORKFLOW_INLINE_DELIVERY=1` opts into executing a `start()` or `resumeHook()`
orchestrator delivery in the calling route. It is required at build time and
runtime. This is separate from inline step execution inside a queue delivery.

## Build boundary

Without the opt-in, Next.js emits no per-workflow inline entries and its loader
adds no inline-entry imports. Rebuilding after opting out removes any entries
left by an earlier build. The ordinary workflow stubs, step transform and flow
route retain their existing behavior.

Opted-in Next.js production builds emit one VM entry per workflow file and a
shared serde prelude. Only modules importing a workflow carry that entry's lazy
import. Steps come from the calling route's existing imports. Browser, Edge and
development builds do not receive inline entries. The QuickJS engine stays in
the flow route; a run requiring an unavailable engine falls back to the queue.

Nitro v3 production Node.js builds instead alias the inline-entry specifier to
the combined flow entry, including its steps and engine, only when opted in.
Other integrations retain queued delivery. Local and Postgres Worlds do not
declare queue holds, so they never load an inline entry or ask for a hold.

Build caches include the opt-in in their key. Setting `1` only at runtime cannot
add workflow code missing from a build. Setting `0` at runtime disables inline
delivery without rebuilding; a rebuild without `1` removes the extra code.

## Delivery boundary

`inlineGate()` checks the runtime opt-in before loading code. `decideInline()`
also checks it before sending, including when a handler is already registered.
The run must belong to the current deployment and, for a regional World, its
known region must equal `VERCEL_REGION`. Unknown regions fail closed.

The same orchestrator handler used by the flow route consumes the held message
under `waitUntil`. No handler runs before the queue confirms `held`. The queue
renews the hold while it runs and redelivers after a crash. A refusal, failed
load, missing step or unavailable engine leaves delivery to the queue.

The manifest's step list covers static references. Serialized step callbacks
in run input, step results and hook payloads can introduce other references.
Both engines check those references while their existing host codecs serialize
or revive them, and check direct pending step names before scheduling. A missing
registration latches a per-delivery handoff before claiming that step; it does
not become a persisted serialization or step failure. The delivery settles its
running bodies and writes, sends messages its committed writes owe, and returns
the held message to the queue. The full flow route retains ordinary missing-step
errors. This also preserves the first attempt of a step with `maxRetries: 0`.
A spec 8 turbo delivery sends an explicit continuation without `runInput`, so
the full flow route loads the persisted log and observes completed steps; see
`spec8/turbo-mode.md`.

Ordinary run creation remains concurrent with enqueueing; the held delivery
uses the existing resilient-start input path. For an atomic start Hook, the
caller publishes the candidate before admission. If it gets a hold, the handler
can deliver its confirmed `run_started` result or Hook conflict directly to
`start()` over the held delivery's context. The caller can return or throw as
soon as it receives that decision, while the delivery still owns its lease.
For queued deliveries, or when the held delivery ends or takes more than one
second to report a decision, the caller confirms with `run_created`. Both
writes replay the same admission decision for that candidate.

Admission precedes step execution on both engines. Stream arguments begin
flushing as soon as the caller has confirmed acceptance. On a held spec 9 first
delivery, Node replay preparation overlaps the admission request. It compiles
scripts and prepares the input bytes without evaluating code or reviving
values. A held send, its plain fallback, and a later re-publication after an
uncertain send use one candidate idempotency key. See `resilient-start.md`.

A start Hook factory receives the SDK-minted candidate run ID synchronously,
once, before serialization or publication. It can derive the token and Hook
metadata without replacing that run ID. Factory failures publish nothing.

Preparation during the hold round trip only warms caches. It writes no events
and starts no steps. `WORKFLOW_INLINE_SPECULATION=0` disables that preparation.

## Request boundary

One originating request can claim at most one eligible inline delivery attempt,
shared by `start()` and `resumeHook()`. The first eligible call to reach the
synchronous claim in `decideInline()` wins; `Promise.all()` array order does not
determine the winner. Ineligible calls do not claim the attempt. The claim is
made after eligibility succeeds and before sending a queue hold, and is never
refunded: a refused or throwing hold, a completed delivery or a handoff does not
let another call in that request attempt inline execution. Later calls use
ordinary queued delivery.

The claim is held in a process-global `WeakSet` keyed by the host's request
context object. The host context getter must return the same object on
successive reads, as Vercel Functions' request AsyncLocalStorage does. Missing
contexts, non-object contexts and getters that return fresh wrapper objects
fail closed to the queue.

Calls made inside a step or an orchestrator delivery, including lifecycle
callbacks, always queue. This applies to both generated flow-route deliveries
and inline deliveries, so child runs do not consume their parent's request
attempt or start another inline delivery in its invocation.

## Proposed many-to-many request attribution

The request-attempt limit and the restriction on nested inline deliveries protect
observability that associates one `workflowRunId` with a request. A follow-up
should represent a request's many-to-many relationship with runs, retaining
per-run execution spans and parent-child relationships without counting the
same invocation's usage more than once.

That model would allow lifting the parallel-call and child-run restrictions.
It must preserve the opt-in, deployment and region checks, registered steps and
engine checks, queue-hold ownership, and normal request deadlines and execution
budgets. The single-attempt contract remains in force until that attribution
model is available.

## Validation

Core tests cover an unset flag, invalid values, opt-in, runtime disabling and
hook resumes with an already registered handler. Request-scope coverage checks
concurrent and sequential starts and resumes, distinct request contexts, a
claim retained after refusal or failure, calls from steps and lifecycle
callbacks, and missing or unstable host context identity. Callback regressions
cover both specs and engines, callbacks received in input or constructed after
a hook, nested callback arguments, first-attempt preservation and full-route
failures. Builder tests check both bundlers' loader options, entry generation,
opt-out rebuilds and Nitro aliases.
The route-isolation test builds both settings and inspects traced API bundles.
World Sim opts in explicitly and races crash, lapse, refusal and hook resumes
across both specs and engines. Vercel workbenches opt in explicitly, and CI
requires actual holds and inline execution instead of accepting fallback alone.
