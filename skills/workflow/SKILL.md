---
name: workflow
description: Creates durable, resumable workflows using Vercel's Workflow SDK. Use when building workflows that need to survive restarts, pause for external events, retry on failure, or coordinate multi-step operations over time. Triggers on mentions of "workflow", "durable functions", "resumable", "workflow sdk", "queue", "event", "push", "subscribe", or step-based orchestration.
metadata:
  author: Vercel Inc.
  version: '2.2'
---

## *Critical*: Always use correct `workflow` documentation

Your knowledge of `workflow` is outdated. The documentation bundled in `node_modules/workflow/docs/` matches the installed version. Search it before starting any `workflow`-related task:

1. **Find docs**: `glob "node_modules/workflow/docs/**/*.mdx"`
2. **Search content**: `grep "your query" node_modules/workflow/docs/`

Documentation structure in `node_modules/workflow/docs/`:

- `getting-started/` - Framework setup (next.mdx, express.mdx, hono.mdx, etc.)
- `foundations/` - Core concepts (workflows-and-steps.mdx, idempotency.mdx, hooks.mdx, streaming.mdx, serialization.mdx, etc.)
- `cookbook/` - Patterns (batching, saga, timeouts, webhooks, child workflows, etc.)
- `advanced/` - Speculative decisions, the QuickJS runtime, dynamic workflows
- `api-reference/workflow/` - API docs (sleep.mdx, create-hook.mdx, fatal-error.mdx, etc.)
- `api-reference/workflow-api/` - Client API (start.mdx, get-run.mdx, resume-hook.mdx, etc.)
- `api-reference/workflow-runtime/` - Runtime API (get-world.mdx) and `world/` World SDK (storage.mdx, streams.mdx, queue.mdx)
- `api-reference/workflow-observability/` - Hydration and name parsing utilities
- `configuration/` - Environment variables (runtime-tuning.mdx, worlds.mdx)
- `performance.mdx` - Measured runtime overhead per release
- `ai/`: AI SDK integration docs
- `errors/` - Error code documentation
- `worlds/` - Per-World behavior and limits (vercel.mdx, local.mdx, postgres.mdx). Other pages link these as `/worlds/<name>`.

Related packages also include bundled docs:

- `@ai-sdk/workflow`: `node_modules/ai/docs/` - WorkflowAgent and AI SDK integration
- `@workflow/ai`: `node_modules/@workflow/ai/docs/` - deprecated DurableAgent APIs for existing applications
- `@workflow/core`: `node_modules/@workflow/core/docs/` - Core runtime (foundations, how-it-works)
- `@workflow/next`: `node_modules/@workflow/next/docs/` - Next.js integration

**Use the latest `workflow` release.** Runtime overhead has dropped by orders of magnitude across releases (see `performance.mdx`). If a project is on an old version and the complaint is speed, upgrading is the first fix, before any code change.

Official resources: https://workflow-sdk.dev and https://github.com/vercel/workflow

### Quick reference

```typescript
"use workflow";  // First line - makes an async function a durable workflow
"use step";      // First line - makes a function a persisted, retryable unit

// Workflow primitives
import { sleep, fetch, createHook, createWebhook, getWritable } from "workflow";
import { FatalError, RetryableError } from "workflow";
import { getWorkflowMetadata, getStepMetadata } from "workflow";

// API operations
import { start, getRun, resumeHook, resumeWebhook } from "workflow/api";
import { HookConflictError, HookNotFoundError } from "workflow/errors";

// Framework integrations
import { withWorkflow } from "workflow/next";
import { workflow } from "workflow/vite";
import { workflow } from "workflow/astro";
// Or use modules: ["workflow/nitro"] for Nitro/Nuxt

// AI agent (Workflow 5)
import { WorkflowAgent, type ModelCallStreamPart } from "@ai-sdk/workflow";
```

## How a run executes

Keep this model in mind for every design decision below.

- **The workflow function is replayed.** It runs in a sandboxed, deterministic VM and is re-run from its event log each time it resumes. `Math.random` and `Date` are fixed per run, so plain computation in a workflow function is safe and free: it records no events.
- **A step is a recorded, retryable unit.** Each step call appends events to the run's log (three when it succeeds first try), stores its serialized input and output, and is billed on Vercel. Steps have full Node.js access.
- **A step can run more than once.** It retries on error (3 retries by default), and it runs again if its invocation dies before reporting a result. Its side effects must be idempotent (see below).

## Designing steps

A step is a durability boundary, not a function boundary. Ask "if the process died right after this line, what must not be done again?" and put a step boundary there.

**Make something a step when it:**
- Has a side effect or talks to the outside world (HTTP, database, email, payment, LLM call)
- Needs Node.js APIs or npm packages the sandbox lacks
- Is expensive enough that you would not want to redo it on a retry of something else
- Needs its own retry policy

**Do not make something a step when it:**
- Is pure computation on data you already have: parsing, mapping, filtering, formatting, branching. Do it in the workflow function, which is deterministic and records nothing.
- Is part of one logical operation. Paging through an API, or a write and the read that confirms it, belong in one step.
- Runs once per item of a large list. Bundle items into one step per chunk (see [Run size & concurrency](#run-size--concurrency-know-when-to-split)).

```typescript
// Too fine: four steps, twelve events, three of them for pure computation
async function fetchOrder(id: string) { "use step"; return db.orders.get(id); }
async function computeTotal(order: Order) { "use step"; return sum(order.lines); }
async function formatReceipt(order: Order, total: number) { "use step"; return render(order, total); }
async function emailReceipt(email: string, body: string) { "use step"; await mailer.send(email, body); }

// Right-sized: two steps, one per external system; computation stays in the workflow
import { getStepMetadata } from "workflow";

async function loadOrder(id: string) {
  "use step";
  return db.orders.get(id);
}

async function sendReceipt(email: string, body: string) {
  "use step";
  const { stepId } = getStepMetadata();
  await mailer.send(email, body, { idempotencyKey: `${stepId}:receipt` });
}

export async function receiptWorkflow(id: string) {
  "use workflow";
  const order = await loadOrder(id);
  const body = render(order, sum(order.lines)); // pure, no step needed
  await sendReceipt(order.email, body);
}
```

**Pass IDs, not large payloads.** Every step stores its input and output. A large object passed through many steps is stored once per step. For state that grows across steps, such as an agent's conversation history, pass a **deeply frozen** value (for example from immer's `produce`): Workflow then stores a reference or a diff instead of the whole value each time. See `foundations/serialization.mdx` ("Frozen values").

## Idempotency

Steps run at least once, so every side effect needs a way to deduplicate.

**Inside a step**, use the step's `stepId` as the idempotency key. It is stable across retries of that step and unique per step:

```typescript
import { getStepMetadata } from "workflow";

async function chargeCustomer(customerId: string, amount: number) {
  "use step";
  const { stepId } = getStepMetadata();
  return stripe.charges.create(
    { amount, currency: "usd", customer: customerId },
    { idempotencyKey: `${stepId}:charge` },
  );
}
```

Add what the step does to the key (`${stepId}:charge`, not `stepId` alone). With speculative decisions on, a step that ran but was never recorded can share its `stepId` with the different step the run records in its place, and a service that deduplicates on `stepId` alone would answer the second with the first one's result.

If the external system has no idempotency key, check for the effect before performing it (look the record up by a key you derive from `stepId` or the domain), or record what was done in the same transaction as the effect.

**For duplicate requests**, start the run with a deterministic hook token. Exactly one run owns the token; a duplicate `start()` throws `HookConflictError` with the owner's run ID and never runs. The token is released when the run ends, so set `minRetention` to keep refusing duplicates that arrive after a run finished (a client retrying a completed checkout):

```typescript
import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";

export async function POST(request: Request) {
  const { orderId } = await request.json();
  try {
    const run = await start(processOrder, [orderId], {
      hook: { token: `order:${orderId}`, minRetention: "30 days" },
    });
    return Response.json({ runId: run.runId });
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
    return Response.json({ runId: error.conflictingRunId, duplicate: true });
  }
}
```

See `foundations/idempotency.mdx` for routing a duplicate's payload to the owning run and for token retention.

**What it costs.** `start()` with `hook` is slightly slower than `start()` without it. Claiming the token as part of creating the run takes more operations and stricter consistency guarantees, which is what makes the start idempotent; a plain `start()` needs fewer guarantees and is very fast. Keep using `hook` wherever a duplicate run would do harm (payments, orders, anything a client or webhook may retry). Leave it off the starts where time to `start()` is being optimized and looser idempotency guarantees are acceptable, for example when a duplicate run is harmless or the steps already deduplicate their own side effects.

Compensation and rollback steps (sagas) also retry, so they need the same treatment. The runtime may start an inline step's body before its start is recorded (on a run's first delivery and while running ahead), and `WORKFLOW_OPTIMISTIC_BACKGROUND_START=1` does the same for queued steps: one more reason step bodies must be idempotent.

## Making workflows fast

In order of impact:

1. **Upgrade.** Compare the installed version against `performance.mdx`. Older releases add far more overhead between steps than current ones.
2. **Keep the hot path inline.** An invocation runs a few new steps inline in parallel (`WORKFLOW_MAX_INLINE_STEPS`) and queues the rest; a queued step pays a queue round trip before it starts. Sequential steps, or narrow parallel groups, stay inline. Wide fan-outs are for throughput, not latency.
3. **Turn on speculative decisions** (next section). Without it, the runtime runs ahead of its event writes only while nothing else can change what the workflow does next; an awaited hook, an `AbortController`, a step running in another invocation or a `sleep()` about to end makes every step wait for its writes. Agent sessions and anything that listens on a hook for its whole life hit that on every step.
4. **Avoid `maxRetries = 0` on hot-path steps.** Such a step waits for its start to be recorded before its body runs, which adds a round trip each time (some agent libraries set it on model calls). Use it only where a retry would be harmful.
5. **Pass `hook` to `start()` only where the start must be idempotent.** It is the right tool for duplicate requests, but it makes `start()` slightly slower (see [Idempotency](#idempotency)). Where time to `start()` matters and a duplicate run is tolerable, start without it.
6. **Replace polling loops with hooks** (see [below](#replace-polling-loops-with-hooks)).
7. **Use QuickJS for long runs**, and keep the log small (see [Run size & concurrency](#run-size--concurrency-know-when-to-split)).
8. **Measure.** `npx workflow inspect run <run_id> --json` and the observability dashboard show where the time went: in step bodies (your code) or between steps (the runtime).

## Turn on speculative decisions

Enable speculative decisions for new workflows unless one of the cases below applies. The docs recommend it for most workflows; it is off by default only because of those cases. With it on, a step starts as soon as the previous one returns, even while the workflow awaits a hook, holds an `AbortController`, or has a background step or sleep pending, and its events are written in the background.

```typescript
// One run
await start(sessionWorkflow, [sessionId], { allowSpeculativeDecisions: true });
```

Or set `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=1` in the environment that calls `start()` to turn it on for every run the app starts. The choice is stamped on the run when it starts. Read `advanced/speculative-decisions.mdx` in the bundled docs before enabling it; if that file is missing, the installed `workflow` is too old, so upgrade first.

The gain is largest on the Vercel World, which takes several steps' events in one request. On the Local and Postgres Worlds it is small, because each event is still its own write.

**What it costs.** If an invocation starts a step and then loses that step's events (its process is killed, a write response is lost, or the World stays unreachable), and an outside event (a hook payload, a sleep ending, a background step finishing) is recorded before the retry, the retry can choose a different step. The step that ran has had its side effects but appears nowhere in the run's history. Two overlapping invocations of one run can do the same with no failure at all.

**Keep it off, or protect the affected steps, when:**

- **The workflow picks between side effects based on an outside event**, and a side effect missing from the run's history is unacceptable (payments, refunds, irreversible writes, anything that must be audited from the run). Either leave the option off for that workflow, or set `maxRetries = 0` on those steps: such a step waits until its start is recorded, so it can't run unrecorded (and is never retried).
- **External calls deduplicate on `stepId` alone.** Add what the step does to the key, as in [Idempotency](#idempotency).
- **A loop must stop the moment a hook payload arrives.** The workflow sees the payload only after the steps it already started, so up to `WORKFLOW_RUN_AHEAD_DEPTH` more steps run than with the option off. Lower that depth for such workflows, or keep the option off.
- **A step on QuickJS ends only when the workflow aborts it** (a stream or tool call with no timeout of its own). On QuickJS a running step can miss an abort raised on a payload that arrives while earlier writes are in flight, and runs until the function's maximum duration. Give the step its own timeout, or run that workflow on the default engine.
- **Runs are started and executed by different processes and you rely on `WORKFLOW_VM=quickjs`.** An opted-in run keeps the engine chosen where `start()` is called. Set `WORKFLOW_VM=quickjs` there too, or pass `runtime: "quickjs"` to `start()`, or the run executes on the default engine and loses snapshotting.
- **Several SDK versions take runs from one queue** (for example a rolling deploy on the Postgres World). Older versions replay an opted-in run's log in the wrong order. Upgrade every process first, then turn the option on, as the docs' "Upgrading and rolling back" section describes. On Vercel a run stays on its deployment, so this doesn't apply.

`WORKFLOW_OPTIMISTIC_INLINE_START=0` makes every step wait for its start to be recorded. It removes the first risk app-wide but gives up most of the speed gain, so prefer `maxRetries = 0` on the few steps that need it.

## Replace polling loops with hooks

Treat every polling loop as a design smell to investigate before writing it. That includes any loop that checks external state and then calls `sleep()`: "wait until the job is done", "wait until the record exists", "check again in 30s". Each iteration costs a step and its events, is billed on Vercel, and adds up to a full sleep interval of latency after the state actually changes. A hook costs nothing while it waits and resumes the workflow as soon as the event happens.

Before writing a loop, find out who can notify the workflow:

| Who changes the state | Use |
|---|---|
| A run this workflow started | `await childRun.returnValue`, which suspends on a system hook without polling |
| Your own code: another route, workflow, job or database trigger | `createHook({ token })` in the workflow, with a deterministic token, and `resumeHook(token, payload)` in the code that makes the change |
| A third-party service that supports callbacks | `createWebhook()`, with `webhook.url` passed to the service when you submit the work |
| A service that can't call back | A capped polling loop: a check step plus `sleep()`, a maximum attempt count, and a `Promise.race` against `sleep()` for an overall deadline |

Read the "Polling with delays" section of `errors/timeout-in-workflow.mdx` in the bundled docs ([online](https://workflow-sdk.dev/docs/errors/timeout-in-workflow#polling-with-delays)) before writing any polling loop. It shows the capped loop, and `cookbook/common-patterns/webhooks.mdx` and `cookbook/common-patterns/timeouts.mdx` show the alternatives. If you keep a loop, say in a code comment why a hook can't work there.

## Run size & concurrency: know when to split

Two things to size, and both are capped. Do NOT treat any number you remember as authoritative — the current values are published under [Workflow run limits](https://vercel.com/docs/workflows/pricing#workflow-run-limits), which is the only source to quote.

**Events per run.** A run's event log is capped, and the run fails with `MAX_EVENTS_EXCEEDED` past the ceiling. Events are not steps: a step that succeeds on the first try records three (`step_created`, `step_started`, `step_completed`), a retry records one or two more, and hooks, sleeps, and webhooks each record their own. Split into child workflows well before the ceiling — the pricing page recommends that past **a few thousand events**, because replay slows down long before the run fails. On the Local World, `npx workflow inspect run <run_id> --usage` shows which steps and hooks drive a run's events. The `--usage` flag requires `workflow` 5.7.2 or later ([Usage](https://workflow-sdk.dev/docs/observability/usage)). Read `references/usage.md` when asked about a run's usage.

**For long-running workflows, set `WORKFLOW_VM=quickjs`.** Agents, chat sessions, loops over hooks or sleeps, and anything with many steps should run on the QuickJS engine. Snapshotting is on by default on the Vercel World: a resume restores the VM from a snapshot and replays only the events recorded since, so replay cost stays flat as the log grows, and the run is exempt from the default per-run event limit on the Vercel and Local Worlds. Set it in the environment that starts runs (on Vercel, the project's env vars); only runs started after the change use it. On the Local and Postgres Worlds, also set `WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED=1` on the workflow handler: those Worlds have no run encryption keys, and unencrypted runs are not snapshotted without it. Workflow code runs unchanged unless the workflow function itself uses an `Intl.*` constructor, a `toLocaleString()`-style method with a locale, `crypto.subtle`, or `WebAssembly`; move those calls into a step, as you would any non-deterministic work. See `advanced/quickjs-runtime.mdx` for how it works and how to tune it; `configuration/runtime-tuning.mdx` (`WORKFLOW_VM`, `WORKFLOW_SNAPSHOT_THRESHOLD`) lists the settings. Child workflows are still the right split when units of work are independent and deserve their own history and failure boundary.

**Concurrency.** A wide fan-out is throttled rather than rejected: event creation is rate-limited per run per second, so a flat `Promise.all` over a few thousand items spends much of its time backing off. Batch or bundle instead — process the list in chunks, or handle several items per step, so fewer and larger units run concurrently. Spawning one child run per item does not by itself narrow the fan-out; it bounds each child's log and isolates failures, which is worth doing for those reasons, but it is not a substitute for chunking.

Apart from running on QuickJS, you cannot raise any of these yourself — `WORKFLOW_MAX_EVENTS_OVERRIDE` only clamps *down*, and on the Vercel World the ceilings are service-owned — but Vercel raises the per-run event limit on request, so a genuinely large run is a support question as well as a design one.

```typescript
const BATCH = 100;

async function processItem(item: string) {
  "use step";
  return item.toUpperCase();
}

// One step per item, all in flight at once, all in one log
export async function processAll(items: string[]) {
  "use workflow";
  await Promise.all(items.map((item) => processItem(item)));
}

// Chunked, so only BATCH steps are in flight at a time
export async function processBatched(items: string[]) {
  "use workflow";
  for (let i = 0; i < items.length; i += BATCH) {
    await Promise.allSettled(items.slice(i, i + BATCH).map((item) => processItem(item)));
  }
}

// Bundled, so one step covers many items and the log stays short
async function processChunk(chunk: string[]) {
  "use step";
  return chunk.map((item) => item.toUpperCase());
}

export async function processBundled(items: string[]) {
  "use workflow";
  for (let i = 0; i < items.length; i += BATCH) {
    await processChunk(items.slice(i, i + BATCH));
  }
}
```

`processAll` is the shape to avoid at scale. `processBatched` bounds concurrency but still records events for every item. `processBundled` bounds both, because one step covers `BATCH` items — that is the only one of the three whose event count shrinks as `BATCH` grows.

## Workflow sandbox limitations

Workflow functions run in a sandboxed VM. When logic must live in the workflow function rather than a step:

| Limitation | Workaround |
|------------|------------|
| No `fetch()` | Make the request (and AI SDK calls) in a step function |
| No `setTimeout`/`setInterval` | Use `sleep("5s")` from `"workflow"` |
| No Node.js modules (fs, crypto, etc.) | Move to a step function |

## Starting workflows & child workflows

Use `start()` to launch workflows from API routes. In Workflow 5, `start()` can also be called directly from a workflow function to spawn a child run; it is step-backed and records a deterministic boundary in the parent's event log.

```typescript
import { start } from "workflow/api";

// From an API route
export async function POST() {
  const run = await start(myWorkflow, [arg1, arg2]);
  return Response.json({ runId: run.runId });
}

// From inside a workflow: a child run
export async function parentWorkflow() {
  "use workflow";
  const childRun = await start(childWorkflow, ["some data"]);
  return await childRun.returnValue; // suspends until the child finishes
}
```

`start()` returns after creating the child run and doesn't wait for it to complete. Use `await childRun.returnValue` when the parent should wait for the child: the parent suspends on a system hook the child resumes when it finishes, so it does not poll and holds no worker while waiting. Don't hand-roll a completion hook for this. Other `Run` property accesses and method calls inside a workflow are steps.

## Hooks: pause & resume with external events

Hooks let workflows wait for external data. Use `createHook()` inside a workflow and `resumeHook()` from API routes. Deterministic tokens are for `createHook()` + `resumeHook()` (server-side) only. `createWebhook()` always generates random tokens, so do not pass a `token` option to `createWebhook()`.

```typescript
import { createHook } from "workflow";

export async function approvalWorkflow(docId: string) {
  "use workflow";
  const hook = createHook<{ approved: boolean }>({ token: `approval:${docId}` });
  const result = await hook; // the workflow suspends here
  return result.approved;
}

// Hooks are AsyncIterable: receive many events
export async function chatWorkflow(channelId: string) {
  "use workflow";
  const hook = createHook<{ text: string; done?: boolean }>({ token: `chat-${channelId}` });
  for await (const event of hook) {
    await processMessage(event.text);
    if (event.done) break;
  }
}
```

```typescript
import { resumeHook } from "workflow/api";

export async function POST(req: Request) {
  const { token, data } = await req.json();
  await resumeHook(token, data); // delivers the next value to the hook
  return new Response("ok");
}
```

## Error handling

| Error type | Use when | Behavior |
|------------|----------|----------|
| `FatalError` | Permanent failure (bad input, auth denied, 4xx) | Fails the step without retrying; the run fails unless the workflow catches it |
| `RetryableError` | Transient failure (rate limit, timeout) | Retries, after `retryAfter` if given |
| Any other error | Unknown failure | Retries up to the step's `maxRetries` (default 3) |
| `Promise.allSettled` | Parallel steps with mixed criticality | Continues even if some steps fail |

```typescript
import { FatalError, RetryableError } from "workflow";

async function callApi(url: string) {
  "use step";
  const res = await fetch(url);
  if (res.status === 429) throw new RetryableError("Rate limited", { retryAfter: "5m" });
  if (res.status >= 400 && res.status < 500) throw new FatalError(`Client error: ${res.status}`);
  if (!res.ok) throw new Error(`Server error: ${res.status}`); // 5xx: retried
  return res.json();
}
callApi.maxRetries = 5; // per-step retry policy
```

## Streaming

Use `getWritable()` to stream data out of a run. It can be called in workflow and step contexts, but only a step can write to it: get it in the workflow and pass it to a step, or call `getWritable()` inside the step.

```typescript
import { getWritable } from "workflow";

async function writeData(chunk: string) {
  "use step";
  const writer = getWritable().getWriter();
  try {
    await writer.write(chunk);
  } finally {
    writer.releaseLock();
  }
}
```

Clients read it with `run.getReadable()` (or `getRun(runId).getReadable({ startIndex })` to resume). For separate log, debug and result channels, read `references/streaming.md`.

## WorkflowAgent: AI agents in Workflow 5

Use AI SDK's `WorkflowAgent` for durable agents on Workflow 5. It replaces the deprecated `DurableAgent` API from `@workflow/ai` and checkpoints model calls and step-backed tools.

```typescript
import { WorkflowAgent, type ModelCallStreamPart } from "@ai-sdk/workflow";
import { isStepCount, tool } from "ai";
import { getWritable } from "workflow";
import { z } from "zod";

async function lookupData({ query }: { query: string }) {
  "use step";
  // Step functions have full Node.js access
  return `Results for "${query}"`;
}

export async function myAgentWorkflow(userMessage: string) {
  "use workflow";

  const agent = new WorkflowAgent({
    model: "spacexai/grok-4.6",
    instructions: "You are a helpful assistant.",
    tools: {
      lookupData: tool({
        description: "Search for information",
        inputSchema: z.object({ query: z.string() }),
        execute: lookupData,
      }),
    },
  });

  const result = await agent.stream({
    messages: [{ role: "user", content: userMessage }],
    writable: getWritable<ModelCallStreamPart>(),
    stopWhen: isStepCount(10),
  });

  return result.messages;
}
```

**Key points:**
- A plain `"provider/model"` string routes through Vercel AI Gateway; `spacexai/grok-4.6` is the default model in Workflow examples
- `getWritable<ModelCallStreamPart>()` streams durable model-call output; convert it with `createModelCallToUIChunkTransform()` in an HTTP route
- Tool `execute` functions that need Node.js/npm access should use `"use step"`
- Tool `execute` functions that use workflow primitives (`sleep()`, `createHook()`) should **NOT** use `"use step"` because they run at the workflow level
- `stopWhen` limits the number of model calls; the default is to stop when the model stops calling tools
- Multi-turn: pass `result.messages` plus new user messages to subsequent `agent.stream()` calls

**For more details, check the WorkflowAgent docs in the installed AI SDK package or at https://ai-sdk.dev/v7/docs/agents/workflow-agent.**

## Serialization

All data passed to and from workflows and steps must be serializable.

- **Supported:** string, number, boolean, null, undefined, bigint, plain objects, arrays, Date, RegExp, URL, URLSearchParams, Map, Set, Headers, ArrayBuffer, typed arrays, Request, Response, ReadableStream, WritableStream.
- **Not supported:** functions, Symbols, WeakMap/WeakSet. Pass data, not callbacks.
- **Class instances** work when the class implements the `@workflow/serde` protocol. Read `references/serialization.md` before writing one.

## Reference files

Load these only when the task needs them:

| File | Read when |
|------|-----------|
| `references/testing.md` | Writing unit or integration tests (`@workflow/vitest`, `waitForHook`, `waitForSleep`) |
| `references/debugging.md` | Inspecting, cancelling or linking to runs with the `workflow` CLI |
| `references/usage.md` | Asked why a run used so many events, how much it stored, or what it cost |
| `references/streaming.md` | Multiple namespaced streams, or resuming long streams |
| `references/serialization.md` | Passing class instances across the workflow/step boundary |
| `references/observability.md` | Building dashboards or scripts on `getWorld()` (runs, steps, events, hydration) |
