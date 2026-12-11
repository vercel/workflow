import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  FatalError,
  HookConflictError,
  HookNotFoundError,
  RetryableError,
  RunExpiredError,
  WorkflowRunCancelledError,
  WorkflowRunFailedError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import { createWorkflowUrl } from '@workflow/utils';
import {
  isLockEventType,
  isRateEventType,
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  mintedSpecVersion,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  startHookId,
  type World,
} from '@workflow/world';
import {
  afterAll,
  assert,
  beforeAll,
  describe,
  expect,
  type TestContext,
  TestRunner,
  type test as vitestTest,
} from 'vitest';
import { fetchWithTrustedSources } from '../../../scripts/trusted-sources-headers.mjs';
import type { Run } from '../src/runtime';
import {
  getHookByToken,
  getRun,
  getWorld,
  healthCheck,
  resumeHook,
} from '../src/runtime';
import {
  announceTestStart,
  assertUnsupportedTestsExist,
  cliCancel,
  cliHealthJson,
  cliInspectJson,
  cliInspectJsonUntil,
  createPerTestState,
  dumpTrackedRunDiagnostics,
  fetchManifest,
  getCollectedRunIds,
  getWorkflowMetadata,
  hasNestedStepStackFrames,
  hasStepSourceMaps,
  hasWorkflowSourceMaps,
  isJsApp,
  isLocalDeployment,
  noteTestSettled,
  noteTestStarted,
  startAtTargetSpecVersion as rawStart,
  readUntil,
  requireFixture,
  requireSupported,
  runInTestState,
  setupWorld,
  startTracked,
  summarizeLoad,
  trackRun,
  warmDeployment,
  writeDiagnosticsSidecar,
  writeInfraSidecar,
} from './utils';

const deploymentUrl = process.env.DEPLOYMENT_URL;
if (!deploymentUrl) {
  throw new Error('`DEPLOYMENT_URL` environment variable is not set');
}

const DISTRIBUTED_CLOCK_TOLERANCE_MS = 1_000;
const EVENT_POLL_PAGE_SIZE = 100;
/**
 * What a purged payload looks like in `workflow inspect --json`.
 *
 * The server replaces expired payloads with a devalue stub that hydrates to
 * `{ expiredAt: "<ISO>" }`; the CLI recognizes it with core's `isExpiredStub`
 * and swaps in its `ExpiredDataRef` placeholder, whose `toJSON()` is this
 * string. Asserting on it therefore exercises the same matcher the CLI and
 * the web UI use, one layer up — the World returns payloads as raw devalue
 * bytes, so there is nothing to run the predicate against down there.
 */
const EXPIRED_DATA_JSON = '<data expired>';

function expectElapsedAtLeast(
  actualMs: number,
  expectedMs: number,
  toleranceMs = DISTRIBUTED_CLOCK_TOLERANCE_MS
) {
  // Vercel e2e compares timestamps from different invocations and services.
  // Allow clock skew while still catching immediate or default-delay resumes.
  expect(actualMs).toBeGreaterThanOrEqual(
    Math.max(0, expectedMs - toleranceMs)
  );
}

/**
 * Tracked wrapper around start() that automatically registers runs
 * for diagnostics on test failure and observability metadata collection,
 * and replaces runs the queue never picks up (see startTracked in utils).
 */
async function start<T>(
  ...args: Parameters<typeof rawStart<T>>
): Promise<Run<T>> {
  return startTracked<T>(...args);
}

function getE2EMetadataPath() {
  const appName = process.env.APP_NAME || 'unknown';
  // Detect if this is a Vercel deployment
  const isVercel = !!process.env.WORKFLOW_VERCEL_ENV;
  const backend = isVercel ? 'vercel' : 'local';
  return path.resolve(process.cwd(), `e2e-metadata-${appName}-${backend}.json`);
}

function writeE2EMetadata() {
  // Only write metadata for Vercel tests
  if (!process.env.WORKFLOW_VERCEL_ENV) return;

  const metadata = {
    runIds: getCollectedRunIds(),
    vercel: {
      projectSlug: process.env.WORKFLOW_VERCEL_PROJECT_SLUG,
      environment: process.env.WORKFLOW_VERCEL_ENV,
      teamSlug: 'vercel-labs',
    },
  };

  fs.writeFileSync(getE2EMetadataPath(), JSON.stringify(metadata, null, 2));
}

/**
 * Shorthand for looking up workflow metadata from workflows/99_e2e.ts.
 * Usage: `const run = await start(await e2e('addTenWorkflow'), [123]);`
 *
 * Doubles as the conformance gate: an app that ships an `e2e-conformance.json`
 * declaring which fixtures it implements skips the tests whose fixture it does
 * not. Because every such test already names its fixture here, the gate needs no
 * per-test annotation. No-op for the JS workbench apps, which ship no
 * declaration.
 */
const e2e = (fn: string) => {
  requireFixture(fn);
  return getWorkflowMetadata(deploymentUrl, 'workflows/99_e2e.ts', fn);
};

/**
 * Marks a test (or a whole describe) whose subject is the JavaScript
 * implementation rather than the workflow protocol: JS value and class semantics
 * (`this`, `.call()`, `WORKFLOW_SERIALIZE`, throwing a non-Error), the JS
 * toolchain (source maps, `import.meta.url`, tsconfig path aliases), and
 * JS-shaped platform APIs (`AbortSignal`), and the JS workflow-ID scheme
 * (`workflow//./{path}//{fn}`). Reimplementing these in another language would
 * mean testing something else, so a non-JS app skips them instead of carrying
 * them as gaps.
 *
 * A handful of markers are weaker than that: the webhook route and app-provided
 * API routes are protocol-level and *ought* to travel, but no other SDK serves
 * them yet, so there is nothing to conform to. Those sites say so, and should
 * move back to plain `test` as soon as a second implementation lands.
 *
 * Every test not marked here is in scope for cross-language conformance, and is
 * gated only by `e2e-conformance.json`. No-op for the JS workbench apps.
 */
/**
 * Every test in this suite runs through this handler wrapper, which owns the
 * per-test harness plumbing the sequential suites do in a `beforeEach`
 * (announce heartbeat, conformance gates, failure diagnostics).
 *
 * The suite runs concurrently, and vitest's `getCurrentTest()` is a plain
 * module variable that is wrong after any `await`, so nothing per-test can
 * live in module globals. The wrapper binds a per-test state (name, tracked
 * runs, the test's own `skip`) via AsyncLocalStorage *around the handler
 * call itself* — a direct call stack, so the store provably reaches the test
 * body — and `trackRun`/`recordInfraEvent`/`requireFixture` read it
 * ambiently with no call-site changes. (A `test.extend` auto fixture cannot
 * do this: vitest resolves fixtures in a separate async context, so a store
 * bound around `use()` never reaches the test body.) Failure diagnostics
 * dump from the bound state, so a failing test reports its own runs, not a
 * concurrent sibling's.
 */
const wrapE2EHandler =
  (handler: (ctx: TestContext) => unknown) => (ctx: TestContext) => {
    const state = createPerTestState(ctx.task.name, ctx.skip);
    announceTestStart(ctx.task.name);
    ctx.onTestFailed(
      (result) => dumpTrackedRunDiagnostics(state, result.errors?.[0]?.message),
      30_000 // Allow 30s for diagnostics fetching (default hookTimeout is 10s)
    );
    return runInTestState(state, async () => {
      // Second conformance gate — inside the bound state so the skip
      // targets this test.
      requireSupported(ctx.task.name);
      // Timed for the per-lane load summary (see summarizeLoad): under
      // concurrency the interesting number is not pass/fail but how far
      // per-test latency moved and whether CLI children dominate it.
      const startedAt = Date.now();
      noteTestStarted();
      try {
        return await handler(ctx);
      } finally {
        noteTestSettled(ctx.task.name, Date.now() - startedAt);
      }
    });
  };

/**
 * Drop-in `test` that wraps every handler with {@link wrapE2EHandler} and
 * then hands the call to the enclosing suite's own collector — exactly what
 * vitest’s top-level `test` does (`TestRunner.getCurrentSuite().test.fn.call(this, …)`).
 *
 * Delegating rather than calling `TestRunner.getCurrentSuite().task()` directly
 * is load-bearing: the suite collector is where suite options are merged into
 * each test (`Object.assign({}, suiteOptions, options)`), which is how
 * `describe.concurrent` reaches its tests. Calling `task()` directly skips
 * that merge, and the suite silently runs sequentially — caught in CI as
 * lanes matching the serial baseline minute-for-minute.
 *
 * Built on `TestRunner.createTaskCollector`, so the whole chainable surface (`.skip`,
 * `.only`, `.each`, `.runIf`, `.sequential`, …) keeps working.
 */
const test = TestRunner.createTaskCollector(function (
  this: Record<string, unknown>,
  name: string,
  optionsOrFn?: unknown,
  optionsOrTest?: unknown
) {
  let options: unknown = {};
  let handler: (ctx: TestContext) => unknown = () => {};
  if (typeof optionsOrTest === 'object' && optionsOrTest !== null) {
    options = optionsOrTest;
    handler = optionsOrFn as typeof handler;
  } else if (typeof optionsOrTest === 'number') {
    options = { timeout: optionsOrTest };
    handler = optionsOrFn as typeof handler;
  } else if (typeof optionsOrFn === 'object' && optionsOrFn !== null) {
    options = optionsOrFn;
    handler = optionsOrTest as typeof handler;
  } else if (typeof optionsOrFn === 'function') {
    handler = optionsOrFn as typeof handler;
  }

  TestRunner.getCurrentSuite().test.fn.call(
    this,
    name,
    options,
    wrapE2EHandler(handler)
  );
}) as typeof vitestTest;

const testJsOnly = isJsApp() ? test : test.skip;
const describeJsOnly = isJsApp() ? describe : describe.skip;

const workflowWebhookUrl = (token: string) =>
  createWorkflowUrl(deploymentUrl, { type: 'webhook', token });

type WorkflowEvent = Awaited<
  ReturnType<World['events']['list']>
>['data'][number];

function countUnseenMatchingEvents(
  events: WorkflowEvent[],
  predicate: (event: WorkflowEvent) => boolean,
  seenMatchingEventIds: Set<string>
) {
  let count = 0;
  for (const event of events) {
    if (!predicate(event)) continue;
    if (seenMatchingEventIds.has(event.eventId)) continue;
    seenMatchingEventIds.add(event.eventId);
    count++;
  }
  return count;
}

/**
 * Polls `getHookByToken(token)` until it resolves or the timeout is hit.
 * Replaces fixed `setTimeout(N)` waits in hook tests, which are flaky on
 * slower runtimes (notably the snapshot runtime on Vercel where each
 * workflow round-trip is several seconds longer than replay) and
 * unnecessarily slow on faster runtimes. Throws the most recent
 * underlying error on timeout for diagnostics.
 */
async function waitForHook(
  token: string,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    runId?: string;
    excludeHookId?: string;
  } = {}
): Promise<Awaited<ReturnType<typeof getHookByToken>>> {
  const {
    timeoutMs = 30_000,
    intervalMs = 250,
    runId,
    excludeHookId,
  } = options;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = new Error(
    `waitForHook(${token}) timed out before any attempt`
  );
  while (Date.now() < deadline) {
    try {
      const hook = await getHookByToken(token);
      // If a runId was provided, ensure we found the hook belonging to
      // the expected run — important for token-reuse tests where an
      // older run may still be associated with the same token in
      // eventually-consistent backends until cleanup catches up.
      if (runId && hook.runId !== runId) {
        lastError = new Error(
          `waitForHook(${token}) saw runId=${hook.runId}, expected ${runId}`
        );
      } else if (excludeHookId && hook.hookId === excludeHookId) {
        // Same-run token-reuse tests wait for the NEXT hook on the token;
        // keep polling while the lookup still resolves to the prior hook.
        lastError = new Error(
          `waitForHook(${token}) still sees hookId=${hook.hookId}`
        );
      } else {
        return hook;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function waitForRunEvents(
  runId: string,
  predicate: (event: WorkflowEvent) => boolean,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    minCount?: number;
    description?: string;
  } = {}
): Promise<void> {
  const {
    timeoutMs = 15_000,
    intervalMs = 250,
    minCount = 1,
    description = 'matching event',
  } = options;
  const world = await getWorld();
  const deadline = Date.now() + timeoutMs;
  let matchCount = 0;
  const seenMatchingEventIds = new Set<string>();
  let cursor: string | undefined;

  while (Date.now() < deadline) {
    const page = await world.events.list({
      runId,
      resolveData: 'none',
      pagination: {
        limit: EVENT_POLL_PAGE_SIZE,
        sortOrder: 'asc',
        cursor,
      },
    });
    matchCount += countUnseenMatchingEvents(
      page.data,
      predicate,
      seenMatchingEventIds
    );
    if (matchCount >= minCount) {
      return;
    }
    const advancedCursor = page.cursor !== null && page.cursor !== cursor;
    cursor = page.cursor ?? cursor;
    if (page.hasMore && advancedCursor) {
      continue;
    }
    await sleep(intervalMs);
  }

  throw new Error(
    `Timed out waiting for ${minCount} ${description} for run ${runId}; saw ${matchCount}`
  );
}

/**
 * Triggers a workflow via HTTP POST. Used only for Pages Router tests
 * that specifically need to validate the HTTP trigger endpoint.
 */
async function startWorkflowViaHttp(
  workflow: string | { workflowFile: string; workflowFn: string },
  args: any[],
  endpoint: string
): Promise<Run<any>> {
  const url = new URL(endpoint, deploymentUrl);
  const workflowFn =
    typeof workflow === 'string' ? workflow : workflow.workflowFn;
  const workflowFile =
    typeof workflow === 'string'
      ? 'workflows/99_e2e.ts'
      : workflow.workflowFile;

  url.searchParams.set('workflowFile', workflowFile);
  url.searchParams.set('workflowFn', workflowFn);

  if (args.length > 0) {
    url.searchParams.set('args', args.map(String).join(','));
  }

  const res = await fetchWithTrustedSources(url, { method: 'POST' });
  if (!res.ok) {
    throw new Error(
      `Failed to trigger workflow: ${res.url} ${
        res.status
      }: ${await res.text()}`
    );
  }
  const result = await res.json();
  const run = getRun(result.runId);
  trackRun(run, { workflowFile, workflowFn });

  return run;
}

// Concurrent: ~128 serial tests were the dominant wall-clock cost per matrix
// entry (~22 of 24 minutes on the Vercel lanes). The known blockers are
// fixed: per-test attribution is concurrency-safe (see the e2eTracking
// fixture), abort-fetch tests are hermetic, the fibonacci tree fits the
// scheduler, and source-map assertions are positive-only. A test that
// genuinely cannot share a deployment can opt out with `test.sequential`.
/** Every row of a cursor-paginated listing, across pages. */
async function allPages<T>(
  list: (
    cursor: string | undefined
  ) => Promise<{ data: T[]; cursor: string | null; hasMore: boolean }>
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await list(cursor);
    rows.push(...page.data);
    if (!page.cursor || !page.hasMore) break;
    cursor = page.cursor;
  }
  return rows;
}

/**
 * Every event of a run, across pages. Pass `resolveData: 'none'` when only
 * event metadata (type, ids, timestamps) is read, e.g. inside a poll.
 */
async function allEvents(
  runId: string,
  { resolveData }: { resolveData?: 'none' | 'all' } = {}
) {
  const world = await getWorld();
  return allPages((cursor) =>
    world.events.list({
      runId,
      resolveData,
      pagination: { limit: 100, cursor },
    })
  );
}

type StepStateFromEvents = {
  stepId: string;
  stepName: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
};

/**
 * Every step of a run with its state, derived from the run's event log rather
 * than read from `world.steps.list()`.
 *
 * The event log is the source of truth for a step's state. A World's step
 * listing is a view over it that is allowed to trail it: on a spec 9 run
 * world-vercel's `steps.list` "can lag the log (a step written moments ago
 * can be missing or behind)" (see "Steps on world-vercel" in
 * packages/core/src/runtime/spec9/README.md), with no bound on how long. CI
 * saw a finished run whose log held every step's terminal event while the
 * listing still showed a step `running`, `pending` or missing 30 s later, so
 * assertions about which steps ran and how they ended read the log.
 *
 * State follows the replay rules: a step's first terminal event
 * (`step_completed` / `step_failed`) settles it and every later event for the
 * same step is inert. The name comes from the first event that carries one
 * (`step_created`, or a spec 9 inline step's creation-bearing `step_started`).
 * Event metadata only (`resolveData: 'none'`), which keeps `stepName`.
 */
async function stepsFromEvents(runId: string): Promise<StepStateFromEvents[]> {
  const world = await getWorld();
  const events = await allPages((cursor) =>
    world.events.list({
      runId,
      resolveData: 'none',
      pagination: { limit: 100, cursor, sortOrder: 'asc' },
    })
  );
  const steps = new Map<string, StepStateFromEvents>();
  for (const event of events) {
    if (!event.eventType.startsWith('step_')) continue;
    const stepId = (event as { correlationId?: string }).correlationId;
    if (!stepId) continue;
    let step = steps.get(stepId);
    if (!step) {
      step = { stepId, stepName: '', status: 'pending' };
      steps.set(stepId, step);
    }
    const stepName = (event as { eventData?: { stepName?: unknown } }).eventData
      ?.stepName;
    if (!step.stepName && typeof stepName === 'string') {
      step.stepName = stepName;
    }
    if (step.status === 'completed' || step.status === 'failed') continue;
    switch (event.eventType) {
      case 'step_started':
        step.status = 'running';
        break;
      case 'step_retrying':
        step.status = 'pending';
        break;
      case 'step_completed':
        step.status = 'completed';
        break;
      case 'step_failed':
        step.status = 'failed';
        break;
    }
  }
  return [...steps.values()];
}

const LOCK_SKIP =
  'this lane does not create spec 11 runs, which experimental_lock() needs';

/**
 * Whether the runs this lane creates can call `experimental_lock()`: the
 * runner's World mints spec 11 only when it declares the in-band fence, rate
 * limits and locks, and `WORKFLOW_SPEC_VERSION` allows it.
 */
async function runsSupportLocks(): Promise<boolean> {
  const world = await getWorld();
  return (
    (world.specVersion ?? 0) >= SPEC_VERSION_LOCKS &&
    world.capabilities?.locks === true
  );
}

/** A lock key no other test, lane or CI run uses (see `rateLimitKey`). */
function lockKey(label: string): string {
  return `e2e:lock:${label}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}

/** A run's lock events, in log order. */
async function lockEventsOf(runId: string) {
  return (await allEvents(runId)).filter((event) =>
    isLockEventType(event.eventType)
  );
}

/** At most `limit` of the `[from, to]` intervals overlap at any instant. */
function expectAtMostOverlapping(
  intervals: { from: number; to: number }[],
  limit: number
) {
  const edges = intervals
    .flatMap(({ from, to }) => [
      { at: from, delta: 1 },
      { at: to, delta: -1 },
    ])
    // At one instant, a release counts before a hold.
    .sort((a, b) => a.at - b.at || a.delta - b.delta);
  let open = 0;
  for (const edge of edges) {
    open += edge.delta;
    expect(open).toBeLessThanOrEqual(limit);
  }
}

const RATE_LIMIT_SKIP =
  'this lane does not create spec 10 runs, which experimental_rateLimit() needs';

/**
 * Whether the runs this lane creates can call `experimental_rateLimit()`:
 * the runner's World stamps them, and it mints spec 10 only when it declares
 * the in-band fence and rate limits and `WORKFLOW_SPEC_VERSION` allows it.
 */
async function runsSupportRateLimits(): Promise<boolean> {
  const world = await getWorld();
  return (
    (world.specVersion ?? 0) >= SPEC_VERSION_RATE_LIMITS &&
    world.capabilities?.rateLimits === true
  );
}

/**
 * A rate limit key no other test, lane or CI run uses. A key's rate is
 * shared by every run of the project and environment, and the Vercel lanes
 * of concurrent CI runs share both.
 */
function rateLimitKey(label: string): string {
  return `e2e:${label}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}

type RateLimitCallFromEvents = {
  correlationId: string;
  key: string | undefined;
  /** How the call settled, or `pending` while it waits for its slot. */
  outcome: 'acquired' | 'failed' | 'pending';
  /** Whether the call held a `rate_created`, so the run slept for its slot. */
  waited: boolean;
  /** The first reservation, before any late-wake re-reservation. */
  initialSlotMs: number;
  /** The slot the World gave (or, for a failed call, would have given). */
  slotMs: number;
  reason: string | undefined;
};

/**
 * A run's `experimental_rateLimit()` calls, in the order the run made them,
 * read from its event log: one call is one `rate_<ulid>` correlation id.
 */
async function rateLimitCallsOf(
  runId: string
): Promise<RateLimitCallFromEvents[]> {
  const calls = new Map<string, RateLimitCallFromEvents>();
  for (const event of await allEvents(runId)) {
    if (!isRateEventType(event.eventType) || !event.correlationId) continue;
    const data = (event as { eventData?: Record<string, unknown> }).eventData;
    const call = calls.get(event.correlationId) ?? {
      correlationId: event.correlationId,
      key: undefined,
      outcome: 'pending' as const,
      waited: false,
      initialSlotMs: Number.NaN,
      slotMs: Number.NaN,
      reason: undefined,
    };
    calls.set(event.correlationId, call);
    if (typeof data?.key === 'string') call.key = data.key;
    if (data?.acquireAt !== undefined) {
      call.slotMs = new Date(data.acquireAt as string | Date).getTime();
      if (Number.isNaN(call.initialSlotMs)) call.initialSlotMs = call.slotMs;
    }
    if (event.eventType === 'rate_created') call.waited = true;
    if (event.eventType === 'rate_acquired') call.outcome = 'acquired';
    if (event.eventType === 'rate_failed') {
      call.outcome = 'failed';
      call.reason = data?.reason as string | undefined;
    }
  }
  // Correlation ids are `rate_<ulid>` from the run's deterministic ULID
  // generator, so they sort in call order whatever order the events landed.
  return [...calls.values()].sort((a, b) =>
    a.correlationId < b.correlationId ? -1 : 1
  );
}

/** Slots on one key, in any order, are at least `intervalMs` apart. */
function expectSlotsSpaced(slots: number[], intervalMs: number) {
  const sorted = [...slots].sort((a, b) => a - b);
  for (const slot of sorted) expect(slot).not.toBeNaN();
  for (let i = 1; i < sorted.length; i++) {
    expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(intervalMs);
  }
}

/** Every step of a run, from the World's step listing. */
async function allSteps(runId: string) {
  const world = await getWorld();
  return allPages((cursor) =>
    world.steps.list({
      runId,
      resolveData: 'none',
      pagination: { limit: 100, cursor },
    })
  );
}

/**
 * The steps a test asserts on: the World's step listing, except on lanes
 * that run at spec 9 or later (what the runner's World mints: spec 10 is the
 * default on a World with the in-band fence and rate limits), where the listing on world-vercel can lag the
 * event log (see `stepsFromEvents`) and the steps are read from the log
 * instead. The spec 8 lanes keep checking that the listing reaches every
 * step's final state.
 */
async function stepsOf(runId: string): Promise<StepStateFromEvents[]> {
  return (await getWorld()).specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ? stepsFromEvents(runId)
    : allSteps(runId).then((steps) =>
        steps.map(({ stepId, stepName, status }) => ({
          stepId,
          stepName,
          status: status as StepStateFromEvents['status'],
        }))
      );
}

/** The `hook_created` events of a parent's child-run completion hook. */
function completionHooks(
  events: Awaited<ReturnType<typeof allEvents>>,
  parentRunId: string
) {
  const token = `wkf_child_run_completion:${parentRunId}`;
  return events.filter(
    (e) =>
      e.eventType === 'hook_created' &&
      (e.eventData as { token?: string } | undefined)?.token === token
  );
}

describe.concurrent('e2e', () => {
  // Configure the World for the test runner process so that start() and
  // run.returnValue can communicate with the same backend as the workbench app.
  // Also warm the target before the first test starts a run: a fresh Vercel
  // deployment picks up runs long after it answers HTTP, and a local dev
  // server pays its first flow-route compile on the first delivery. Either
  // cold window otherwise surfaces as pickup-stall infra events on the
  // suite's first tests (see warmDeployment). rawStart, not start — probes
  // manage their own stalls without tripping the per-test watchdog.
  beforeAll(async () => {
    setupWorld(deploymentUrl);
    await warmDeployment(async () =>
      rawStart(
        await getWorkflowMetadata(
          deploymentUrl,
          'workflows/99_e2e.ts',
          'addTenWorkflow'
        ),
        [1]
      )
    );
  }, 150_000);

  // Write E2E metadata and diagnostics files
  afterAll(() => {
    // First, so the numbers reach the log even if a later assertion in this
    // hook throws.
    process.stdout.write(summarizeLoad());
    writeE2EMetadata();
    writeDiagnosticsSidecar();
    writeInfraSidecar();
    // Last, so a stale exemption is reported without costing the diagnostics.
    assertUnsupportedTestsExist();
  });

  // JS-only: asserts the JS workflow-ID scheme (`workflow//./{path}//{fn}`) and
  // reaches for `98_duplicate_case.ts`, which exists to prove the compiler
  // dedupes two files declaring the same function name. Neither travels: Python
  // IDs are `workflow//{module}//{qualname}` and there is no compiler.
  testJsOnly.each([
    {
      workflowFile: 'workflows/99_e2e.ts',
      workflowFn: 'addTenWorkflow',
    },
    {
      workflowFile: 'workflows/98_duplicate_case.ts',
      workflowFn: 'addTenWorkflow',
    },
  ])('addTenWorkflow', { timeout: 60_000 }, async (workflow) => {
    const run = await start(
      await getWorkflowMetadata(
        deploymentUrl,
        workflow.workflowFile,
        workflow.workflowFn
      ),
      [123]
    );

    const returnValue = await run.returnValue;
    expect(returnValue).toBe(133);

    const { json } = await cliInspectJson(`runs ${run.runId} --withData`);
    expect(json).toMatchObject({
      runId: run.runId,
      workflowName: expect.any(String),
      status: 'completed',
      input: [123],
      output: 133,
    });
    // Workflow ID format: workflow//./{path-without-extension}//{functionName}
    // Different workbenches have different directory structures:
    // - workflows/ (standard)
    // - src/workflows/ (some frameworks)
    // - example/workflows/ (example app)
    const fileWithoutExt = workflow.workflowFile.replace(/\.tsx?$/, '');
    expect(json.workflowName).toMatch(
      new RegExp(
        `^workflow//\\./(?:src/|example/)?${fileWithoutExt}//${workflow.workflowFn}$`
      )
    );
  });

  // `deploymentId: 'latest'` only resolves to a different deployment in
  // worlds with atomic, immutable deployments (Vercel). In local dev and
  // Postgres worlds there is nothing to resolve between, so it has no effect:
  // the SDK logs a warning and targets the current deployment instead of
  // failing. This guards that no-op, so a workflow that opts into
  // `deploymentId: 'latest'` on Vercel still runs in local/Postgres dev. The
  // warning itself is asserted in start.test.ts. Skipped on Vercel, where
  // 'latest' actually hits the resolve API.
  test.skipIf(!!process.env.WORKFLOW_VERCEL_ENV)(
    "deploymentId: 'latest' is a no-op in non-Vercel worlds",
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('addTenWorkflow'), [123], {
        deploymentId: 'latest',
      });

      const returnValue = await run.returnValue;
      expect(returnValue).toBe(133);

      const { json } = await cliInspectJson(`runs ${run.runId} --withData`);
      expect(json).toMatchObject({
        runId: run.runId,
        status: 'completed',
        input: [123],
        output: 133,
      });
    }
  );

  // New runs are spec 11 on a World with the in-band fence, rate limits and
  // locks (local, Postgres, Vercel), spec 10 on one with the fence and rate
  // limits but no locks, spec 9 on one with only the fence, and spec 8
  // on one without. The spec 8 lanes pin
  // `WORKFLOW_SPEC_VERSION=8` on their deployment and on this runner (a
  // cross-deployment start stamps the lower of the two). Fails loudly when
  // the default or the setting stops reaching this runner, which would
  // otherwise leave a lane silently testing another spec version.
  testJsOnly(
    'stamps the spec version the lane runs at',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('addTenWorkflow'), [123]);
      expect(await run.returnValue).toBe(133);
      const world = await getWorld();
      const row = await world.runs.get(run.runId);
      expect(row.specVersion).toBe(
        mintedSpecVersion(process.env, {
          inBandFence: world.capabilities?.inBandFence === true,
          rateLimits: world.capabilities?.rateLimits === true,
          locks: world.capabilities?.locks === true,
        })
      );
    }
  );

  // Test that "use step" / "use workflow" functions inside dot-prefixed
  // directories like `.well-known/agent/` are discovered and executed correctly.
  // Only runs on Next.js workbenches where the test file is placed.
  const isNextApp = process.env.APP_NAME?.includes('nextjs');
  test.skipIf(!isNextApp)(
    'wellKnownAgentWorkflow (.well-known/agent)',
    { timeout: 60_000 },
    async () => {
      const run = await start(
        await getWorkflowMetadata(
          deploymentUrl,
          'app/.well-known/agent/v1/steps.ts',
          'wellKnownAgentWorkflow'
        ),
        [5]
      );

      const returnValue = await run.returnValue;
      // wellKnownAgentStep(5) => 5 * 2 = 10, then workflow adds 1 => 11
      expect(returnValue).toBe(11);
    }
  );

  const isNext = process.env.APP_NAME?.includes('nextjs');
  const isLocal = deploymentUrl.includes('localhost');
  // only works with framework that transpiles react and
  // doesn't work on Vercel due to eval hack so react isn't
  // bundled in function
  const shouldSkipReactRenderTest = !(isNext && isLocal);

  test.skipIf(shouldSkipReactRenderTest)(
    'should work with react rendering in step',
    async () => {
      const run = await start(
        await getWorkflowMetadata(
          deploymentUrl,
          'workflows/8_react_render.tsx',
          'reactWorkflow'
        ),
        []
      );

      const returnValue = await run.returnValue;
      expect(returnValue).toBe('<div>hello world <!-- -->2</div>');
    }
  );

  test('promiseAllWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('promiseAllWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toBe('ABC');
  });

  test('promiseRaceWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('promiseRaceWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toBe('B');
  });

  // A `using` block whose disposer throws while the block is already
  // throwing reaches the `catch` as a SuppressedError carrying both errors.
  // swc 1.15.46 to 1.16.29 lowered `using` with a helper that threw a
  // ReferenceError there instead (swc-project/swc#12531).
  test('usingDisposalErrorWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('usingDisposalErrorWorkflow'), []);
    const suppressedError = {
      name: 'SuppressedError',
      error: 'dispose failed',
      suppressed: 'body failed',
    };
    expect(await run.returnValue).toEqual({
      inWorkflow: suppressedError,
      inStep: suppressedError,
    });
  });

  test('promiseAnyWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('promiseAnyWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toBe('B');
  });

  // Interleaves VM-retention modes: retained boundaries (primitive step
  // args), demoted boundaries (object args), sleeps, a step-vs-sleep race,
  // and a hook resolved in parallel with a step. Asserts the exact composite
  // result so a dropped/duplicated/misordered boundary fails loudly.
  test('retainedInterleavingWorkflow', { timeout: 90_000 }, async () => {
    const token = Math.random().toString(36).slice(2);
    const run = await start(await e2e('retainedInterleavingWorkflow'), [token]);

    const hook = await waitForHook(token, { runId: run.runId });
    await resumeHook(hook, { delta: 5 });

    const returnValue = await run.returnValue;
    expect(returnValue).toEqual({
      a: 3,
      b: 3,
      c: 13,
      d: 23,
      e: 13,
      f: 24,
      winner: 'step',
      g: 137,
      h: 142,
    });
  });

  test.skipIf(!isNext)(
    'importedStepOnlyWorkflow',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('importedStepOnlyWorkflow'), []);
      const returnValue = await run.returnValue;
      expect(returnValue).toBe('imported-step-only-ok');
    }
  );

  test('readableStreamWorkflow', { timeout: 120_000 }, async () => {
    const run = await start(await e2e('readableStreamWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toBeInstanceOf(ReadableStream);

    const expected = '0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n';
    const decoder = new TextDecoder();
    let contents = '';
    // Read chunks until we have all expected content or hit a timeout.
    // On Vercel, the stream close event can be delayed even after all
    // chunks are delivered, so we stop once we have the expected data
    // rather than waiting for the stream to end.
    const reader = returnValue.getReader();
    const readDeadline = Date.now() + 60_000;
    try {
      while (Date.now() < readDeadline) {
        const { done, value } = await Promise.race([
          reader.read(),
          sleep(30_000).then(() => ({ done: true, value: undefined })),
        ]);
        if (value) {
          contents += decoder.decode(value, { stream: true });
        }
        if (done || contents.length >= expected.length) break;
      }
    } finally {
      reader.releaseLock();
    }
    expect(contents).toBe(expected);
  });

  test('hookWorkflow', { timeout: 60_000 }, async () => {
    const token = Math.random().toString(36).slice(2);
    const customData = Math.random().toString(36).slice(2);

    const run = await start(await e2e('hookWorkflow'), [token, customData]);

    // Wait until the hook is registered using a polling-based retry loop;
    // this is faster than a fixed sleep on quick runtimes and tolerant of
    // slow ones like the snapshot runtime on Vercel.
    let hook = await waitForHook(token, { runId: run.runId });
    expect(hook.runId).toBe(run.runId);
    await resumeHook(hook, {
      message: 'one',
      customData: ((await hook.metadata) as any)?.customData,
    });

    // Invalid token test
    await expect(getHookByToken('invalid')).rejects.toThrow(/not found/i);

    // Resume with second payload
    hook = await getHookByToken(token);
    expect(hook.runId).toBe(run.runId);
    await resumeHook(hook, {
      message: 'two',
      customData: ((await hook.metadata) as any)?.customData,
    });

    // Resume with third (final) payload
    hook = await getHookByToken(token);
    expect(hook.runId).toBe(run.runId);
    await resumeHook(hook, {
      message: 'three',
      done: true,
      customData: ((await hook.metadata) as any)?.customData,
    });

    const returnValue = await run.returnValue;
    expect(returnValue).toBeInstanceOf(Array);
    expect(returnValue.length).toBe(3);
    expect(returnValue[0].message).toBe('one');
    expect(returnValue[0].customData).toBe(customData);
    expect(returnValue[0].done).toBeUndefined();
    expect(returnValue[1].message).toBe('two');
    expect(returnValue[1].customData).toBe(customData);
    expect(returnValue[1].done).toBeUndefined();
    expect(returnValue[2].message).toBe('three');
    expect(returnValue[2].customData).toBe(customData);
    expect(returnValue[2].done).toBe(true);
  });

  test(
    'hookWorkflow is not resumable via public webhook endpoint',
    { timeout: 60_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      const run = await start(await e2e('hookWorkflow'), [token, customData]);

      // Wait until the hook is registered, then verify via server-side API.
      const hook = await waitForHook(token, { runId: run.runId });
      expect(hook.runId).toBe(run.runId);

      // Attempt to resume via the public webhook endpoint — should get 404
      const res = await fetchWithTrustedSources(workflowWebhookUrl(token), {
        method: 'POST',
        body: JSON.stringify({ message: 'should-be-rejected' }),
      });
      expect(res.status).toBe(404);

      // Now resume via server-side resumeHook() — should work
      await resumeHook(hook, {
        message: 'via-server',
        customData: ((await hook.metadata) as any)?.customData,
        done: true,
      });

      const returnValue = await run.returnValue;
      expect(returnValue).toHaveLength(1);
      expect(returnValue[0].message).toBe('via-server');
    }
  );

  test('webhookWorkflow', { timeout: 120_000 }, async () => {
    const run = await start(await e2e('webhookWorkflow'), []);

    // Poll until all 3 webhooks are registered.
    // On Vercel, webhook registration can be slow due to cold starts and
    // queue processing latency, so we allow up to 60s.
    const world = await getWorld();
    const hooks = await (async () => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const { data } = await world.hooks.list({ runId: run.runId });
        if (data.length > 3) {
          const tokens = data.map((h) => h.token).join(', ');
          throw new Error(
            `Expected 3 webhooks for run ${run.runId}, but found ${data.length}. Tokens: [${tokens}]`
          );
        }
        if (data.length === 3) return data;
        await sleep(1_000);
      }
      throw new Error(
        `Timed out waiting for 3 webhooks to be registered for run ${run.runId}`
      );
    })();

    // Hooks are returned in creation order; extract tokens
    const [token, token2, token3] = hooks.map((h) => h.token);

    // Webhook with default response
    const res = await fetchWithTrustedSources(workflowWebhookUrl(token), {
      method: 'POST',
      body: JSON.stringify({ message: 'one' }),
    });
    expect(res.status).toBe(202);
    const body = await res.text();
    expect(body).toBe('');

    // Webhook with static response
    const res2 = await fetchWithTrustedSources(workflowWebhookUrl(token2), {
      method: 'POST',
      body: JSON.stringify({ message: 'two' }),
    });
    expect(res2.status).toBe(402);
    const body2 = await res2.text();
    expect(body2).toBe('Hello from static response!');

    // Webhook with manual response
    const res3 = await fetchWithTrustedSources(workflowWebhookUrl(token3), {
      method: 'POST',
      body: JSON.stringify({ message: 'three' }),
    });
    expect(res3.status).toBe(200);
    const body3 = await res3.text();
    expect(body3).toBe('Hello from webhook!');

    const returnValue = await run.returnValue;
    expect(returnValue).toHaveLength(3);
    expect(returnValue[0].url).toBe(workflowWebhookUrl(token));
    expect(returnValue[0].method).toBe('POST');
    expect(returnValue[0].body).toBe('{"message":"one"}');

    expect(returnValue[1].url).toBe(workflowWebhookUrl(token2));
    expect(returnValue[1].method).toBe('POST');
    expect(returnValue[1].body).toBe('{"message":"two"}');

    expect(returnValue[2].url).toBe(workflowWebhookUrl(token3));
    expect(returnValue[2].method).toBe('POST');
    expect(returnValue[2].body).toBe('{"message":"three"}');
  });

  test(
    'parallelStepsThenWebhookWorkflow - no hook_conflict from same-tick replay race',
    { timeout: 180_000 },
    async () => {
      // Regression test for https://github.com/vercel/workflow/issues/1665
      // and https://github.com/vercel/workflow/issues/2283.
      //
      // The workflow runs N sequential iterations of
      //   await Promise.all([stepA, stepB]);
      //   using webhook = createWebhook();
      //   await webhook;
      // (Paolo's minimal repro). Each iteration is an independent
      // chance for the two `step_completed` events to land in the
      // same suspension-flush tick, which would cause the workflow
      // body to be re-walked twice and both walks to submit
      // `hook_created` with the same deterministic
      // `(correlationId, token)`.
      //
      // Before the world-side idempotency fix, the world accepted the
      // first `hook_created` and wrote a `hook_conflict` event for
      // the second — even though both events carried the same
      // `(runId, hookId, token)`. On replay the hook's awaitable saw
      // the `hook_conflict` and rejected with `HookConflictError`,
      // failing the run.
      //
      // With the fix, the duplicate is rejected with
      // `EntityConflictError` (which the suspension handler at
      // suspension-handler.ts:142 swallows as a benign concurrent-
      // replay outcome), no `hook_conflict` event is written, and
      // the webhook resolves normally.
      //
      // Note: the race is timing-sensitive — a single workflow body
      // does not reproduce it on every run, especially on fast local
      // dev. The unit tests in `world-local` and `world-postgres`
      // cover the same `(runId, hookId)` idempotency invariant
      // deterministically. This test exists as a higher-level
      // regression net: the assertions (no `hook_conflict` event in
      // the log, no `HookConflictError`-failed run) are correct
      // whether the race fires or not, and will catch any future
      // regression that reintroduces the self-conflict on a run that
      // does hit the race.
      const ITERATIONS = 10;
      const run = await start(await e2e('parallelStepsThenWebhookWorkflow'), [
        ITERATIONS,
      ]);

      const world = await getWorld();

      // The workflow processes iterations sequentially, one webhook
      // at a time. After each iteration's webhook is registered, fire
      // it to unblock the next iteration. Track which tokens we've
      // already served so we only POST once per webhook.
      const servedTokens = new Set<string>();
      const deadline = Date.now() + 150_000;
      while (Date.now() < deadline) {
        // Is the run done?
        const runRow = await world.runs.get(run.runId);
        if (runRow.status !== 'pending' && runRow.status !== 'running') break;

        const { data: hooks } = await world.hooks.list({ runId: run.runId });
        const unservedHook = hooks.find((h) => !servedTokens.has(h.token));
        if (!unservedHook) {
          await sleep(100);
          continue;
        }

        const res = await fetchWithTrustedSources(
          workflowWebhookUrl(unservedHook.token),
          { method: 'POST', body: `body-${unservedHook.token}` }
        );
        expect(res.status).toBe(202);
        servedTokens.add(unservedHook.token);
      }

      // Workflow should complete cleanly with no HookConflictError.
      const result = (await run.returnValue) as string[];
      expect(result).toHaveLength(ITERATIONS);
      // Every webhook the workflow created should have been served.
      expect(servedTokens.size).toBe(ITERATIONS);
      for (const token of result) {
        expect(servedTokens.has(token)).toBe(true);
      }

      // Inspect the event log: there must be no hook_conflict event,
      // even if the replay race triggered duplicate `hook_created`
      // submissions to the world. Paginate to cover all events — the
      // default page limit is 20 and an N-iteration run can produce
      // many hundreds of events.
      const allEvents: Array<{ eventType: string }> = [];
      let cursor: string | undefined;
      while (true) {
        const page = await world.events.list({
          runId: run.runId,
          pagination: { limit: 100, cursor },
        });
        allEvents.push(...page.data);
        if (!page.cursor) break;
        cursor = page.cursor;
      }
      const hookConflictEvents = allEvents.filter(
        (e) => e.eventType === 'hook_conflict'
      );
      const hookCreatedEvents = allEvents.filter(
        (e) => e.eventType === 'hook_created'
      );
      expect(hookConflictEvents).toEqual([]);
      // There should be exactly ITERATIONS hook_created events in the log.
      expect(hookCreatedEvents).toHaveLength(ITERATIONS);

      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('completed');
    }
  );

  // JS-only for now: the webhook route is part of the app's HTTP surface, and an
  // app that serves no webhook route at all would pass this by accident. Move it
  // out of js-only once another language serves the route.
  testJsOnly(
    'webhook route with invalid token',
    { timeout: 60_000 },
    async () => {
      const res = await fetchWithTrustedSources(workflowWebhookUrl('invalid'), {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).toBe('');
    }
  );

  test('sleepingWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('sleepingWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue.startTime).toBeLessThan(returnValue.endTime);
    expectElapsedAtLeast(returnValue.endTime - returnValue.startTime, 10_000);
  });

  test('parallelSleepWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('parallelSleepWorkflow'), []);
    const returnValue = await run.returnValue;
    // 10 parallel sleep('1s') should complete in ~1s, not 10x (sequential).
    // On Vercel, cold starts and queue round-trips add latency, so we use a
    // generous upper bound. The key assertion is parallel < sequential (10s+).
    const elapsed = returnValue.endTime - returnValue.startTime;
    expectElapsedAtLeast(elapsed, 1_000, 500);
    // Sequential would be ~10s+ per sleep. Allow up to 20s for parallel on
    // Vercel with cold start overhead, but fail if it looks sequential (>25s).
    expect(elapsed).toBeLessThan(25_000);
  });

  test('sleepWinsRaceWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('sleepWinsRaceWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue.winner).toBe('sleep');
  });

  test('stepWinsRaceWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('stepWinsRaceWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue.winner).toBe('step');
  });

  // ---------------------------------------------------------------------
  // experimental_rateLimit()
  //
  // Needs a spec 10 run, which a World that declares the in-band fence and
  // rate limits (Vercel, Local, Postgres) creates by default. The spec 8
  // lanes, and Worlds without rate limits, skip these and run the one test
  // below them that pins what a call does there instead.
  //
  // The assertions read each call's slot from the run's own events
  // (`acquireAt`, set by the World) rather than timing the run from outside:
  // the World's slots are the contract, and they do not move with cold
  // starts or queue latency. Wall-clock checks only ever assert a lower
  // bound (no call got past before its slot), never an upper one.

  test(
    'experimental_rateLimit: calls on one key in a run are spaced period / limit apart',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const intervalMs = 4_000;
      const key = rateLimitKey('sequential');
      const run = await start(await e2e('rateLimitSequentialWorkflow'), [
        key,
        3,
        { limit: 1, periodMs: intervalMs },
      ]);
      const { startedAt, passedAt } = await run.returnValue;
      expect(passedAt).toHaveLength(3);

      const calls = await rateLimitCallsOf(run.runId);
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.key).toBe(key);
        expect(call.outcome).toBe('acquired');
      }
      const slots = calls.map((call) => call.slotMs);
      expectSlotsSpaced(slots, intervalMs);
      // No call went ahead before its slot.
      slots.forEach((slot, i) => {
        expectElapsedAtLeast(passedAt[i] - slot, 0);
      });
      // Three calls at one per 4s take at least two intervals.
      expectElapsedAtLeast(passedAt[2] - startedAt, 2 * intervalMs);
    }
  );

  test(
    'experimental_rateLimit: calls made at once in a run each get their own slot',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const intervalMs = 4_000;
      const key = rateLimitKey('parallel');
      const run = await start(await e2e('rateLimitParallelWorkflow'), [
        key,
        3,
        { limit: 1, periodMs: intervalMs },
      ]);
      const { startedAt, passedAt } = await run.returnValue;
      expect(passedAt).toHaveLength(3);

      const calls = await rateLimitCallsOf(run.runId);
      expect(calls).toHaveLength(3);
      expect(calls.map((call) => call.outcome)).toEqual([
        'acquired',
        'acquired',
        'acquired',
      ]);
      // The key was idle, so one call's slot was now and the World committed
      // its `rate_acquired` in place of the request. The other two were
      // given later slots and the run slept until each.
      expect(calls.filter((call) => call.waited)).toHaveLength(2);
      expectSlotsSpaced(
        calls.map((call) => call.slotMs),
        intervalMs
      );
      expectElapsedAtLeast(Math.max(...passedAt) - startedAt, 2 * intervalMs);
    }
  );

  test(
    'experimental_rateLimit: runs calling one key share its rate',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const intervalMs = 3_000;
      const key = rateLimitKey('shared');
      const workflow = await e2e('rateLimitSequentialWorkflow');
      const runs = await Promise.all(
        Array.from({ length: 4 }, () =>
          start(workflow, [key, 1, { limit: 1, periodMs: intervalMs }])
        )
      );
      const results = await Promise.all(runs.map((run) => run.returnValue));
      const calls = (
        await Promise.all(runs.map((run) => rateLimitCallsOf(run.runId)))
      ).flat();
      expect(calls).toHaveLength(4);
      for (const call of calls) {
        expect(call.key).toBe(key);
        expect(call.outcome).toBe('acquired');
      }
      // Four runs, one call each: were the rate per run, every slot would be
      // "now". Shared, the four slots are an interval apart whatever order
      // the World received the calls in.
      expectSlotsSpaced(
        calls.map((call) => call.slotMs),
        intervalMs
      );
      const firstStart = Math.min(...results.map((r) => r.startedAt));
      const lastPass = Math.max(...results.map((r) => r.passedAt[0]));
      expectElapsedAtLeast(lastPass - firstStart, 3 * intervalMs);
    }
  );

  test(
    'experimental_rateLimit: burst lets an idle key admit that many calls at once',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const intervalMs = 6_000;
      const key = rateLimitKey('burst');
      const run = await start(await e2e('rateLimitParallelWorkflow'), [
        key,
        4,
        { limit: 1, periodMs: intervalMs, burst: 3 },
      ]);
      const { startedAt, passedAt } = await run.returnValue;
      expect(passedAt).toHaveLength(4);

      const calls = await rateLimitCallsOf(run.runId);
      expect(calls).toHaveLength(4);
      for (const call of calls) expect(call.outcome).toBe('acquired');
      // Three go at once on the idle key; the fourth waits for the first
      // refill, one interval after the burst.
      const waited = calls.filter((call) => call.waited);
      expect(waited).toHaveLength(1);
      const burstSlots = calls
        .filter((call) => !call.waited)
        .map((call) => call.slotMs);
      expect(waited[0].slotMs - Math.min(...burstSlots)).toBeGreaterThanOrEqual(
        intervalMs
      );
      // Check the initial reservation: a late wake may reserve it again.
      expect(waited[0].initialSlotMs - Math.max(...burstSlots)).toBeLessThan(
        2 * intervalMs
      );
      expectElapsedAtLeast(Math.max(...passedAt) - startedAt, intervalMs);
    }
  );

  test(
    'experimental_rateLimit: a call past its maxWait rejects with RateLimitMaxWaitError and reserves nothing',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const intervalMs = 10_000;
      const key = rateLimitKey('max-wait');
      const run = await start(await e2e('rateLimitMaxWaitWorkflow'), [
        key,
        { limit: 1, periodMs: intervalMs },
        1_000,
      ]);
      const { firstPassedAt, rejected, thirdPassedAt } = await run.returnValue;
      expect(rejected).toEqual({
        isRateLimitMaxWaitError: true,
        name: 'RateLimitMaxWaitError',
        key,
      });

      const calls = await rateLimitCallsOf(run.runId);
      expect(calls.map((call) => call.outcome)).toEqual([
        'acquired',
        'failed',
        'acquired',
      ]);
      const [first, refused, third] = calls;
      // The World committed `rate_failed` in place of the request: the call
      // never held a `rate_created`.
      expect(refused.waited).toBe(false);
      expect(refused.reason).toBe('max_wait');
      // The slot the refused call would have had is the third call's: had
      // the refusal reserved it, the third would be a further interval out.
      expect(third.slotMs - first.slotMs).toBeGreaterThanOrEqual(intervalMs);
      expect(third.initialSlotMs - first.slotMs).toBeLessThan(2 * intervalMs);
      expectElapsedAtLeast(thirdPassedAt - firstPassedAt, 0);
      expectElapsedAtLeast(thirdPassedAt - third.slotMs, 0);
    }
  );

  test(
    'experimental_rateLimit: an uncaught RateLimitMaxWaitError fails the run',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportRateLimits())) return ctx.skip(RATE_LIMIT_SKIP);
      const key = rateLimitKey('max-wait-uncaught');
      const run = await start(await e2e('rateLimitMaxWaitUncaughtWorkflow'), [
        key,
        { limit: 1, periodMs: 60_000 },
        1_000,
      ]);
      const error = await run.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunFailedError.is(error)).toBe(true);
      assert(WorkflowRunFailedError.is(error));
      assert(error.cause instanceof Error);
      expect(error.cause.name).toBe('RateLimitMaxWaitError');
      expect(error.cause.message).toContain(
        `Rate limit "${key}" has no slot within the call's maxWait`
      );

      const calls = await rateLimitCallsOf(run.runId);
      expect(calls.map((call) => call.outcome)).toEqual(['acquired', 'failed']);
    }
  );

  // The other half of the gate above: on a lane whose runs are below the
  // single orchestrator (the spec 8 lanes, and Worlds without the in-band
  // fence), a call fails the run and says which version it needs.
  test(
    'experimental_rateLimit: fails a run created below spec 10',
    { timeout: 60_000 },
    async (ctx) => {
      if ((await getWorld()).specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR) {
        return ctx.skip('this lane creates single-orchestrator runs');
      }
      const run = await start(await e2e('rateLimitSequentialWorkflow'), [
        rateLimitKey('below-spec-10'),
        1,
        { limit: 1, periodMs: 1_000 },
      ]);
      const error = await run.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunFailedError.is(error)).toBe(true);
      assert(WorkflowRunFailedError.is(error));
      expect(String((error.cause as Error | undefined)?.message)).toContain(
        `experimental_rateLimit() needs a run at spec version ${SPEC_VERSION_RATE_LIMITS} or later`
      );
      // Nothing was recorded for the call.
      expect(await rateLimitCallsOf(run.runId)).toEqual([]);
    }
  );

  // ---------------------------------------------------------------------
  // experimental_lock()
  //
  // Needs a spec 11 run, which a World that declares the in-band fence, rate
  // limits and locks (Vercel, Local, Postgres) creates by default. The other
  // lanes skip these and run the one test below them that pins what a call
  // does there instead. Holds are timed from steps inside them, so two
  // holds on a key never overlap if the lock holds, whatever the latency.

  test(
    'experimental_lock: holds a free key at once and gives it back',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const key = lockKey('free');
      const run = await start(await e2e('lockHoldWorkflow'), [key, 0]);
      const result = await run.returnValue;
      expect(result.fencingToken).toBeGreaterThan(0);
      expect(result.released).toEqual({ released: true, leaseExpired: false });
      expect(result.leaseExpiresAt).toBeGreaterThan(result.heldAt);
      const events = await lockEventsOf(run.runId);
      // Held at once: the World committed `lock_acquired` in place of the
      // request, so there is no `lock_created`.
      expect(events.map((event) => event.eventType)).toEqual([
        'lock_acquired',
        'lock_released',
      ]);
    }
  );

  test(
    'experimental_lock: runs on one key hold it one at a time, in increasing token order',
    { timeout: 180_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const key = lockKey('mutex');
      const workflow = await e2e('lockHoldWorkflow');
      const runs = await Promise.all(
        Array.from({ length: 3 }, () => start(workflow, [key, 2_000]))
      );
      const results = await Promise.all(runs.map((run) => run.returnValue));
      expectAtMostOverlapping(
        results.map((r) => ({ from: r.heldAt, to: r.releasingAt })),
        1
      );
      // Each later holder got a higher token, and held soon after the one
      // before it released: the release's handoff woke it, well before
      // its backstop timer would have.
      const byHold = [...results].sort((a, b) => a.heldAt - b.heldAt);
      for (let i = 1; i < byHold.length; i++) {
        expect(byHold[i].fencingToken).toBeGreaterThan(
          byHold[i - 1].fencingToken
        );
        expect(byHold[i].heldAt - byHold[i - 1].releasingAt).toBeLessThan(
          LOCK_NEAR_HEAD_BACKSTOP_MS / 2
        );
      }
      // At least two of the three had to wait, and claimed after a wake.
      const waited = (
        await Promise.all(runs.map((run) => lockEventsOf(run.runId)))
      ).filter((events) => events.some((e) => e.eventType === 'lock_created'));
      expect(waited.length).toBeGreaterThanOrEqual(2);
    }
  );

  test(
    'experimental_lock: a key admits up to its concurrency at once',
    { timeout: 180_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const key = lockKey('pool');
      const workflow = await e2e('lockHoldWorkflow');
      const runs = await Promise.all(
        Array.from({ length: 4 }, () => start(workflow, [key, 2_000, 2]))
      );
      const results = await Promise.all(runs.map((run) => run.returnValue));
      expectAtMostOverlapping(
        results.map((r) => ({ from: r.heldAt, to: r.releasingAt })),
        2
      );
      for (const result of results) {
        expect(result.released.released).toBe(true);
      }
    }
  );

  test(
    'experimental_lock: the async disposer gives the slot back once',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const run = await start(await e2e('lockDisposeWorkflow'), [
        lockKey('dispose'),
      ]);
      const { again } = await run.returnValue;
      expect(again).toEqual({ released: true, leaseExpired: false });
      const released = (await lockEventsOf(run.runId)).filter(
        (event) => event.eventType === 'lock_released'
      );
      expect(released).toHaveLength(1);
    }
  );

  // The form the docs lead with. Checks that the workflow compiler and the
  // workbench's TypeScript settings accept `await using` in a workflow, and
  // that the block's end releases the slot before the code after it runs.
  test(
    'experimental_lock: await using gives the slot back at the end of its block',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const run = await start(await e2e('lockAwaitUsingWorkflow'), [
        lockKey('await-using'),
      ]);
      const { fencingToken, nextFencingToken } = await run.returnValue;
      expect(nextFencingToken).toBeGreaterThan(fencingToken);
      // Released before the second call, which then held at once: no
      // `lock_created`.
      expect(
        (await lockEventsOf(run.runId)).map((event) => event.eventType)
      ).toEqual([
        'lock_acquired',
        'lock_released',
        'lock_acquired',
        'lock_released',
      ]);
    }
  );

  test(
    'experimental_lock: a second call in the same run waits for the first',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const run = await start(await e2e('lockTwoInTurnWorkflow'), [
        lockKey('in-turn'),
      ]);
      const [first, second] = await run.returnValue;
      expect(second).toBeGreaterThan(first);
      const types = (await lockEventsOf(run.runId)).map((e) => e.eventType);
      expect(types.filter((type) => type === 'lock_created')).toHaveLength(1);
      expect(types.filter((type) => type === 'lock_released')).toHaveLength(2);
    }
  );

  test(
    'experimental_lock: a slot a run never released is reclaimed when it ends',
    { timeout: 120_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const key = lockKey('reclaim');
      const keeper = await start(await e2e('lockKeepWorkflow'), [key]);
      await keeper.returnValue;
      // Without reclaim, this would wait for the keeper's 1 hour lease.
      const next = await start(await e2e('lockHoldWorkflow'), [key, 0]);
      const result = await next.returnValue;
      expect(result.released.released).toBe(true);
      expect(
        (await lockEventsOf(keeper.runId)).map((event) => event.eventType)
      ).toEqual(['lock_acquired']);
    }
  );

  // The lease rule is the SDK's, so it holds on every World alike: a sleep
  // that began under the lease finishes after it, and the step after it is
  // refused and never runs.
  test(
    'experimental_lock: refuses work after the lease of a held slot passed, and lets the workflow release and reconcile',
    { timeout: 240_000 },
    async (ctx) => {
      if (!(await runsSupportLocks())) return ctx.skip(LOCK_SKIP);
      const key = lockKey('lease-lost');
      const run = await start(await e2e('lockLeaseLostWorkflow'), [key]);
      const result = await run.returnValue;
      expect(result.lost).toEqual({
        name: 'LockLostError',
        isLockLost: true,
        key,
        fencingToken: result.fencingToken,
        leaseExpiresAt: result.leaseExpiresAt,
      });
      expect(result.released).toEqual({ released: false, leaseExpired: true });
      expect(result.reconciledAt).toBeGreaterThan(result.leaseExpiresAt);
      // The refused step was never created: the run's steps are the
      // reconciling one only.
      const steps = (await allEvents(run.runId)).filter(
        (event) =>
          event.eventType === 'step_created' ||
          (event.eventType === 'step_started' &&
            (event.eventData as { inline?: boolean } | undefined)?.inline ===
              true)
      );
      expect(steps).toHaveLength(1);
    }
  );

  // The other half of the gate above: on a lane whose runs are below spec
  // 11, a call fails the run and says which version it needs.
  test(
    'experimental_lock: fails a run created below spec 11',
    { timeout: 60_000 },
    async (ctx) => {
      if (await runsSupportLocks()) {
        return ctx.skip('this lane creates spec 11 runs');
      }
      const run = await start(await e2e('lockHoldWorkflow'), [
        lockKey('below-spec-11'),
        0,
      ]);
      const error = await run.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunFailedError.is(error)).toBe(true);
      assert(WorkflowRunFailedError.is(error));
      expect(String((error.cause as Error | undefined)?.message)).toContain(
        `experimental_lock() needs a run at spec version ${SPEC_VERSION_LOCKS} or later`
      );
      expect(await lockEventsOf(run.runId)).toEqual([]);
    }
  );

  // vercel/workflow#4457. Early advance is implemented by the Node.js VM
  // engine's inline loop only, and needs
  // both steps inline in one invocation.
  test.skipIf(
    process.env.WORKFLOW_VM === 'quickjs' ||
      Number(process.env.WORKFLOW_MAX_INLINE_STEPS ?? 3) < 2
  )(
    'parallelBranchesAdvanceIndependentlyWorkflow',
    { timeout: 60_000 },
    async () => {
      const run = await start(
        await e2e('parallelBranchesAdvanceIndependentlyWorkflow'),
        []
      );
      const { chain, long } = await run.returnValue;
      // The chain's second step starts once its first settles, rather than
      // once the 10s step beside it does. Both steps run in one invocation,
      // so the times share a host clock; the margin under lockstep is the
      // other way round by seconds.
      expect(chain[1].startedAt).toBeLessThan(long.endedAt - 2_000);
    }
  );

  // `start({ runtime })` picks the engine for one run and takes precedence
  // over the runner's WORKFLOW_VM, which each lane of the engine matrix sets.
  // So every lane runs one case on its own engine and one on the other. The
  // workflow reports the engine it ran on (QuickJS has no `Intl`).
  testJsOnly.each(['node', 'quickjs'] as const)(
    'start() runtime option: %s',
    { timeout: 60_000 },
    async (runtime) => {
      const run = await start(await e2e('workflowRuntimeWorkflow'), [], {
        runtime,
      });
      expect(await run.returnValue).toBe(runtime);

      const world = await getWorld();
      const row = await world.runs.get(run.runId);
      expect(row.executionContext).toMatchObject({ workflowVm: runtime });
    }
  );

  test('nullByteWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('nullByteWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toBe('null byte \0');
  });

  test('workflowAndStepMetadataWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('workflowAndStepMetadataWorkflow'), []);
    const returnValue = await run.returnValue;

    expect(returnValue).toHaveProperty('workflowMetadata');
    expect(returnValue).toHaveProperty('stepMetadata');
    expect(returnValue).toHaveProperty('innerWorkflowMetadata');

    // workflow and context

    expect(returnValue.workflowMetadata).toStrictEqual(
      returnValue.innerWorkflowMetadata
    );

    // workflow context should have workflowName and stepMetadata shouldn't
    expect(typeof returnValue.workflowMetadata.workflowName).toBe('string');
    expect(returnValue.workflowMetadata.workflowName).toBe(
      returnValue.innerWorkflowMetadata.workflowName
    );
    expect(returnValue.stepMetadata.workflowName).toBeUndefined();

    // workflow context should have workflowRunId and stepMetadata shouldn't
    expect(returnValue.workflowMetadata.workflowRunId).toBe(run.runId);
    expect(returnValue.innerWorkflowMetadata.workflowRunId).toBe(run.runId);
    expect(returnValue.stepMetadata.workflowRunId).toBeUndefined();

    // workflow context should have workflowStartedAt and stepMetadata shouldn't
    // Note: workflowStartedAt may be a Date object (when using run.returnValue directly)
    // or a string (when serialized through JSON via HTTP)
    expect(returnValue.workflowMetadata.workflowStartedAt).toBeDefined();
    expect(returnValue.innerWorkflowMetadata.workflowStartedAt).toBeDefined();
    expect(String(returnValue.innerWorkflowMetadata.workflowStartedAt)).toBe(
      String(returnValue.workflowMetadata.workflowStartedAt)
    );
    expect(returnValue.stepMetadata.workflowStartedAt).toBeUndefined();

    // workflow context should have url and stepMetadata shouldn't
    expect(typeof returnValue.workflowMetadata.url).toBe('string');
    expect(typeof returnValue.innerWorkflowMetadata.url).toBe('string');
    expect(returnValue.innerWorkflowMetadata.url).toBe(
      returnValue.workflowMetadata.url
    );
    expect(returnValue.stepMetadata.url).toBeUndefined();

    // workflow context should have features and stepMetadata shouldn't
    expect(returnValue.workflowMetadata.features).toBeDefined();
    expect(typeof returnValue.workflowMetadata.features.encryption).toBe(
      'boolean'
    );
    expect(returnValue.innerWorkflowMetadata.features).toStrictEqual(
      returnValue.workflowMetadata.features
    );
    expect(returnValue.stepMetadata.features).toBeUndefined();

    // workflow context shouldn't have stepId, stepStartedAt, or attempt
    expect(returnValue.workflowMetadata.stepId).toBeUndefined();
    expect(returnValue.workflowMetadata.stepStartedAt).toBeUndefined();
    expect(returnValue.workflowMetadata.attempt).toBeUndefined();

    // step context

    // stepName should be a string
    expect(typeof returnValue.stepMetadata.stepName).toBe('string');

    // Attempt should be atleast 1
    expect(returnValue.stepMetadata.attempt).toBeGreaterThanOrEqual(1);

    // maxAttempts is the step's maxRetries (default 3) plus one
    expect(returnValue.stepMetadata.maxAttempts).toBe(4);

    // stepStartedAt should be a Date or date string
    expect(returnValue.stepMetadata.stepStartedAt).toBeDefined();
  });

  // outputStreamWorkflow writes 2 chunks to the default stream:
  //   chunk 0: binary "Hello, world!"
  //   chunk 1: object { foo: 'test' }
  // and 2 chunks to the "test" named stream:
  //   chunk 0: binary "Hello, named stream!"
  //   chunk 1: object { foo: 'bar' }
  describe('outputStreamWorkflow', () => {
    const startIndexCases = [
      {
        name: 'no startIndex (reads all chunks)',
        startIndex: undefined,
        expectedDefault: [
          { type: 'binary', value: 'Hello, world!' },
          { type: 'object', value: { foo: 'test' } },
        ],
        expectedNamed: [
          { type: 'binary', value: 'Hello, named stream!' },
          { type: 'object', value: { foo: 'bar' } },
        ],
        // Can stream in real-time without waiting for completion
        waitForCompletion: false,
      },
      {
        name: 'positive startIndex (skips first chunk)',
        startIndex: 1,
        expectedDefault: [{ type: 'object', value: { foo: 'test' } }],
        expectedNamed: [{ type: 'object', value: { foo: 'bar' } }],
        // Positive startIndex needs the stream written up to that point
        waitForCompletion: true,
      },
      {
        name: 'negative startIndex (reads from end)',
        startIndex: -1,
        expectedDefault: [{ type: 'object', value: { foo: 'test' } }],
        expectedNamed: [{ type: 'object', value: { foo: 'bar' } }],
        // Negative startIndex resolves at connection time using knownChunkCount,
        // so the stream must be fully written before connecting the reader.
        waitForCompletion: true,
      },
    ] as const;

    for (const tc of startIndexCases) {
      test(tc.name, { timeout: 60_000 }, async () => {
        const run = await start(await e2e('outputStreamWorkflow'), []);

        if (tc.waitForCompletion) {
          await run.returnValue;
        }

        const reader = run
          .getReadable({ startIndex: tc.startIndex })
          .getReader();
        const namedReader = run
          .getReadable({ namespace: 'test', startIndex: tc.startIndex })
          .getReader();

        for (const expected of tc.expectedDefault) {
          const { value } = await reader.read();
          assert(value);
          if (expected.type === 'binary') {
            assert(value instanceof Uint8Array);
            expect(Buffer.from(value).toString()).toEqual(expected.value);
          } else {
            expect(value).toEqual(expected.value);
          }
        }

        // Default stream should be closed after expected chunks
        expect((await reader.read()).done).toBe(true);

        for (const expected of tc.expectedNamed) {
          const { value } = await namedReader.read();
          assert(value);
          if (expected.type === 'binary') {
            assert(value instanceof Uint8Array);
            expect(Buffer.from(value).toString()).toEqual(expected.value);
          } else {
            expect(value).toEqual(expected.value);
          }
        }

        // Named stream should be closed after expected chunks
        expect((await namedReader.read()).done).toBe(true);

        const returnValue = await run.returnValue;
        expect(returnValue).toEqual('done');
      });
    }
  });

  describe('outputStreamWorkflow - getTailIndex and getChunks', () => {
    test(
      'getTailIndex returns correct index after stream completes',
      {
        timeout: 60_000,
      },
      async () => {
        const run = await start(await e2e('outputStreamWorkflow'), []);
        await run.returnValue;

        const readable = run.getReadable();
        const tailIndex = await readable.getTailIndex();

        // outputStreamWorkflow writes 2 chunks to the default stream
        expect(tailIndex).toBe(1);
      }
    );

    test(
      'getTailIndex returns -1 before any chunks are written',
      {
        timeout: 60_000,
      },
      async () => {
        const run = await start(await e2e('outputStreamWorkflow'), []);

        // Don't await returnValue — check immediately while stream is
        // still being written (or hasn't started yet). The world should
        // report tailIndex = -1 for streams with no data.
        const readable = run.getReadable({ namespace: 'nonexistent' });
        const tailIndex = await readable.getTailIndex();
        expect(tailIndex).toBe(-1);
      }
    );

    test(
      'getChunks returns same content as reading the stream',
      {
        timeout: 60_000,
      },
      async () => {
        const run = await start(await e2e('outputStreamWorkflow'), []);
        await run.returnValue;

        // Read all chunks via the stream
        const reader = run.getReadable().getReader();
        const streamChunks: unknown[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          streamChunks.push(value);
        }

        // Read all chunks via getChunks pagination
        const world = await getWorld();
        const streamName = `${run.runId.replace('wrun_', 'strm_')}_user`;
        const paginatedChunks: Uint8Array[] = [];
        let cursor: string | null = null;
        do {
          const page = await world.streams.getChunks(run.runId, streamName, {
            limit: 1, // small page size to exercise pagination
            ...(cursor ? { cursor } : {}),
          });
          for (const chunk of page.data) {
            paginatedChunks.push(chunk.data);
          }
          cursor = page.cursor;
          if (!page.hasMore) {
            expect(page.done).toBe(true);
          }
        } while (cursor);

        // Both methods should return the same number of chunks
        expect(paginatedChunks).toHaveLength(streamChunks.length);
      }
    );
  });

  test(
    'outputStreamInsideStepWorkflow - getWritable() called inside step functions',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('outputStreamInsideStepWorkflow'), []);
      const reader = run.getReadable().getReader();
      const namedReader = run.getReadable({ namespace: 'step-ns' }).getReader();

      // First message from default stream: binary data
      const r1 = await reader.read();
      assert(r1.value);
      assert(r1.value instanceof Uint8Array);
      expect(Buffer.from(r1.value).toString()).toEqual('Hello from step!');

      // First message from named stream: JSON object
      const r1Named = await namedReader.read();
      assert(r1Named.value);
      expect(r1Named.value).toEqual({
        message: 'Hello from named stream in step!',
      });

      // Second message from default stream: binary data
      const r2 = await reader.read();
      assert(r2.value);
      assert(r2.value instanceof Uint8Array);
      expect(Buffer.from(r2.value).toString()).toEqual('Second message');

      // Second message from named stream: JSON object
      const r2Named = await namedReader.read();
      assert(r2Named.value);
      expect(r2Named.value).toEqual({ counter: 42 });

      // Verify streams are closed
      const r3 = await reader.read();
      expect(r3.done).toBe(true);

      const r3Named = await namedReader.read();
      expect(r3Named.done).toBe(true);

      const returnValue = await run.returnValue;
      expect(returnValue).toEqual('done');
    }
  );

  // utf8StreamWorkflow emits a sequence of Uint8Array chunks containing
  // UTF-8 encoded text. This validates that multi-byte sequences (Latin
  // Extended, CJK, emoji, RTL) round-trip end-to-end as bytes that decode
  // back to the original strings — the same property that the web inspector
  // relies on to render decoded text for typed-array stream chunks.
  test('utf8StreamWorkflow', { timeout: 120_000 }, async () => {
    const run = await start(await e2e('utf8StreamWorkflow'), []);
    const reader = run.getReadable().getReader();

    // `fatal: true` makes the decoder throw on any invalid UTF-8 sequence,
    // so a successful decode is itself a round-trip assertion.
    const decoder = new TextDecoder('utf-8', { fatal: true });

    const expectedTexts = [
      'Hello, world!',
      'Café — naïve résumé',
      '你好，世界！🌍✨',
      'مرحبا بالعالم',
    ];

    for (const expected of expectedTexts) {
      const { value } = await reader.read();
      assert(value);
      assert(value instanceof Uint8Array);
      expect(decoder.decode(value)).toBe(expected);
    }

    // Final chunk: UTF-8 encoded JSON document. The web inspector also
    // re-parses decoded text as JSON when possible, so we exercise that
    // shape here too.
    const expectedJson = { greeting: '안녕하세요', emoji: '🎉' };
    const { value: jsonValue } = await reader.read();
    assert(jsonValue);
    assert(jsonValue instanceof Uint8Array);
    expect(JSON.parse(decoder.decode(jsonValue))).toEqual(expectedJson);

    expect((await reader.read()).done).toBe(true);
    expect(await run.returnValue).toEqual('done');
  });

  // A WritableStream passed as a workflow argument to start() should
  // land raw bytes on the parent's output stream when the child step
  // writes to it. Covered for both:
  // - `writableForwardedFromWorkflowWorkflow`: parent calls
  //   `getWritable()` in workflow context (fake handle revived in the
  //   intermediary step).
  // - `writableForwardedFromStepWorkflow`: parent calls `getWritable()`
  //   in step context (real `serialize.writable` passed straight to
  //   `start()`).
  test.each([
    'writableForwardedFromWorkflowWorkflow',
    'writableForwardedFromStepWorkflow',
  ] as const)('%s', { timeout: 120_000 }, async (workflowName) => {
    const payload = `hello-from-child-${Date.now()}\n`;
    const run = await start(await e2e(workflowName), [payload]);

    const reader = run.getReadable().getReader();
    // `fatal: true` makes the decoder throw on any invalid UTF-8
    // sequence, so a successful decode is itself a round-trip
    // assertion that the bytes survived intact.
    const decoder = new TextDecoder('utf-8', { fatal: true });

    // The child step performs exactly one write of `payload` as
    // UTF-8 bytes, so we should receive a single chunk containing
    // exactly those bytes before the stream closes.
    const { value, done } = await reader.read();
    expect(done).toBeFalsy();
    assert(value);
    assert(value instanceof Uint8Array);

    const expectedBytes = new TextEncoder().encode(payload);
    expect(value.byteLength).toBe(expectedBytes.byteLength);
    expect(decoder.decode(value)).toBe(payload);

    // Default stream should close cleanly after the parent closes its
    // writable.
    expect((await reader.read()).done).toBe(true);

    const returnValue = await run.returnValue;
    expect(returnValue).toMatchObject({
      childRunId: expect.stringMatching(/^wrun_/),
    });
  });

  test('fetchWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('fetchWorkflow'), []);
    const returnValue = await run.returnValue;
    expect(returnValue).toMatchObject({
      userId: 1,
      id: 1,
      title: 'delectus aut autem',
      completed: false,
    });
  });

  test('promiseRaceStressTestWorkflow', { timeout: 60_000 }, async () => {
    const run = await start(await e2e('promiseRaceStressTestWorkflow'), []);
    const returnValue = await run.returnValue;
    // Completion order can vary across worlds and scheduling environments.
    expect([...returnValue].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
  });

  // ==================== ERROR HANDLING TESTS ====================
  describe('error handling', () => {
    describe('error propagation', () => {
      describeJsOnly('workflow errors', () => {
        test(
          'nested function calls preserve message and stack trace',
          { timeout: 60_000 },
          async () => {
            const run = await start(await e2e('errorWorkflowNested'), []);
            const error = await run.returnValue.catch((e: unknown) => e);

            expect(WorkflowRunFailedError.is(error)).toBe(true);
            assert(WorkflowRunFailedError.is(error));
            // `cause` is the hydrated thrown value; classification lives on
            // the top-level `errorCode`.
            expect(error.errorCode).toBe('USER_ERROR');
            assert(error.cause instanceof Error);
            expect(error.cause.message).toContain('Nested workflow error');

            // Workflow source maps are not properly supported everywhere. Check the definition
            // of hasWorkflowSourceMaps() to see where they are supported
            if (hasWorkflowSourceMaps()) {
              // Stack shows call chain: errorNested1 -> errorNested2 -> errorNested3
              expect(error.cause.stack).toContain('errorNested1');
              expect(error.cause.stack).toContain('errorNested2');
              expect(error.cause.stack).toContain('errorNested3');
              expect(error.cause.stack).toContain('errorWorkflowNested');
              expect(error.cause.stack).toContain('99_e2e.ts');
              expect(error.cause.stack).not.toContain('evalmachine');
            }

            const { json: runData } = await cliInspectJson(
              `runs ${run.runId} --withData`
            );
            expect(runData.status).toBe('failed');
            expect(runData.errorCode).toBe('USER_ERROR');
          }
        );

        test(
          'cross-file imports preserve message and stack trace',
          { timeout: 60_000 },
          async () => {
            const run = await start(await e2e('errorWorkflowCrossFile'), []);
            const error = await run.returnValue.catch((e: unknown) => e);

            expect(WorkflowRunFailedError.is(error)).toBe(true);
            assert(WorkflowRunFailedError.is(error));
            assert(error.cause instanceof Error);
            expect(error.cause.message).toContain(
              'Error from imported helper module'
            );

            // Workflow source maps are not properly supported everywhere. Check the definition
            // of hasWorkflowSourceMaps() to see where they are supported
            if (hasWorkflowSourceMaps()) {
              expect(error.cause.stack).toContain('throwError');
              expect(error.cause.stack).toContain('callThrower');
              expect(error.cause.stack).toContain('errorWorkflowCrossFile');
              expect(error.cause.stack).toContain('helpers.ts');
              expect(error.cause.stack).not.toContain('evalmachine');
            }

            const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
            expect(runData.status).toBe('failed');
          }
        );
      });

      describeJsOnly('step errors', () => {
        test(
          'basic step error preserves message and stack trace',
          { timeout: 60_000 },
          async () => {
            const run = await start(await e2e('errorStepBasic'), []);
            const result = await run.returnValue;

            // Workflow catches the error and returns it
            expect(result.caught).toBe(true);
            expect(result.message).toContain('Step error message');
            // Stack trace should contain the original step function name
            expect(result.stack).toContain('errorStepFn');
            expect(result.stack).not.toContain('evalmachine');

            // Source maps are not supported everywhere — see
            // hasStepSourceMaps() for the matrix. Only the positive direction
            // is asserted: where maps are unsupported they still apply
            // nondeterministically on some lanes (nuxt, nextjs-webpack), so
            // asserting their absence pinned that nondeterminism as a flake.
            // A stack resolving to source where none was promised is an
            // improvement, not a failure — hasStepSourceMaps() is the record
            // to update when a lane starts mapping reliably.
            if (hasStepSourceMaps()) {
              expect(result.stack).toContain('99_e2e.ts');
            }

            // Verify step failed via CLI (--withData needed to resolve errorRef).
            // Polled: on world-vercel a single-orchestrator run's step list
            // is built from analytics rows that lag the run's events, so a
            // step written moments ago can still be missing.
            const steps = await cliInspectJsonUntil(
              `steps --runId ${run.runId} --withData`,
              (json) =>
                json.some(
                  (s: any) =>
                    s.stepName.includes('errorStepFn') && s.status === 'failed'
                ),
              { timeoutMs: 45_000 }
            );
            const failedStep = steps.find((s: any) =>
              s.stepName.includes('errorStepFn')
            );
            expect(failedStep.status).toBe('failed');
            // The CLI hydrates `step.error` from the serialization pipeline.
            // Errors thrown from steps are wrapped in `FatalError` by the
            // step executor, which serializes via the Instance reducer
            // (`{ classId, data }`); the CLI surfaces unregistered class
            // instances as placeholders with the original `data` payload.
            const errorData = failedStep.error.data ?? failedStep.error;
            expect(errorData.message).toContain('Step error message');

            // Step error stack should contain the original step function name
            expect(errorData.stack).toContain('errorStepFn');
            expect(errorData.stack).not.toContain('evalmachine');

            // Positive direction only — see the note on the first source-map
            // assertion above.
            if (hasStepSourceMaps()) {
              expect(errorData.stack).toContain('99_e2e.ts');
            }

            // Workflow completed (error was caught)
            const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
            expect(runData.status).toBe('completed');
          }
        );

        test(
          'cross-file step error preserves message and function names in stack',
          { timeout: 60_000 },
          async () => {
            const run = await start(await e2e('errorStepCrossFile'), []);
            const result = await run.returnValue;

            // Workflow catches the error and returns message + stack
            expect(result.caught).toBe(true);
            expect(result.message).toContain(
              'Step error from imported helper module'
            );
            // Stack trace propagates to caught error with function names and source file.
            // Some production bundlers collapse non-exported helper frames.
            if (hasNestedStepStackFrames()) {
              expect(result.stack).toContain('throwErrorFromStep');
            }
            expect(result.stack).toContain('stepThatThrowsFromHelper');
            expect(result.stack).not.toContain('evalmachine');

            // Positive direction only — see the note on the first source-map
            // assertion above.
            if (hasStepSourceMaps()) {
              expect(result.stack).toContain('helpers.ts');
            }

            // Verify step failed via CLI - same stack info available there too (--withData needed to resolve errorRef).
            // Polled for the reason given in the previous test.
            const steps = await cliInspectJsonUntil(
              `steps --runId ${run.runId} --withData`,
              (json) =>
                json.some(
                  (s: any) =>
                    s.stepName.includes('stepThatThrowsFromHelper') &&
                    s.status === 'failed'
                ),
              { timeoutMs: 45_000 }
            );
            const failedStep = steps.find((s: any) =>
              s.stepName.includes('stepThatThrowsFromHelper')
            );
            expect(failedStep.status).toBe('failed');
            // See note above: serialized step errors arrive as Instance refs
            // when the FatalError class isn't registered in this process.
            const errorData = failedStep.error.data ?? failedStep.error;
            if (hasNestedStepStackFrames()) {
              expect(errorData.stack).toContain('throwErrorFromStep');
            }
            expect(errorData.stack).toContain('stepThatThrowsFromHelper');
            expect(errorData.stack).not.toContain('evalmachine');
            // Positive direction only — see the note on the first source-map
            // assertion above.
            if (hasStepSourceMaps()) {
              expect(errorData.stack).toContain('helpers.ts');
            }

            // Workflow completed (error was caught)
            const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
            expect(runData.status).toBe('completed');
          }
        );
      });
    });

    describe('retry behavior', () => {
      test(
        'regular Error retries until success',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('errorRetrySuccess'), []);
          const result = await run.returnValue;

          expect(result.finalAttempt).toBe(3);

          // --withData forces the storage-backed listing: the analytics
          // listing may omit the attempt column entirely (it is optional in
          // the analytics schema), so only the durable step entity can be
          // asserted on. Poll because rows for a just-finished run can lag.
          const steps = await cliInspectJsonUntil(
            `steps --runId ${run.runId} --withData`,
            (json) =>
              json.some(
                (s: any) =>
                  s.stepName.includes('retryUntilAttempt3') &&
                  s.status === 'completed' &&
                  s.attempt === 3
              )
          );
          const step = steps.find((s: any) =>
            s.stepName.includes('retryUntilAttempt3')
          );
          expect(step.status).toBe('completed');
          expect(step.attempt).toBe(3);
        }
      );

      test(
        'FatalError fails immediately without retries',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('errorRetryFatal'), []);
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          expect(error.errorCode).toBe('USER_ERROR');
          // The full thrown FatalError class identity is tested by the
          // errorFatalCatchable / errorStepThrowFatalRoundTrip e2e tests
          // (which inspect the value inside the SWC-instrumented workflow).
          // Here we only assert step lifecycle behavior.

          // --withData forces the storage-backed listing — see the
          // retry-success test above.
          const steps = await cliInspectJsonUntil(
            `steps --runId ${run.runId} --withData`,
            (json) =>
              json.some(
                (s: any) =>
                  s.stepName.includes('throwFatalError') &&
                  s.status === 'failed' &&
                  s.attempt === 1
              )
          );
          const step = steps.find((s: any) =>
            s.stepName.includes('throwFatalError')
          );
          expect(step.status).toBe('failed');
          expect(step.attempt).toBe(1);
        }
      );

      test(
        'RetryableError respects custom retryAfter delay',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('errorRetryCustomDelay'), []);
          const result = await run.returnValue;

          expect(result.attempt).toBe(2);
          expectElapsedAtLeast(result.duration, 10_000);
        }
      );

      test('maxRetries=0 disables retries', { timeout: 60_000 }, async () => {
        const run = await start(await e2e('errorRetryDisabled'), []);
        const result = await run.returnValue;

        expect(result.failed).toBe(true);
        expect(result.attempt).toBe(1);
      });
    });

    describe('catchability', () => {
      test(
        'FatalError can be caught and detected with FatalError.is()',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('errorFatalCatchable'), []);
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          expect(result.isFatal).toBe(true);

          // Verify workflow completed successfully (error was caught)
          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');
        }
      );

      test(
        'step throw round-trips FatalError with cause chain to workflow catch',
        { timeout: 60_000 },
        async () => {
          // A step throws a FatalError whose `.cause` is a TypeError. The
          // workflow catches the rejection and inspects the hydrated value.
          // This locks down step_failed event serialization through the new
          // dehydrate/hydrateStepError pipeline (instance reducer + cause
          // chain + cross-realm reconstruction).
          const run = await start(
            await e2e('errorStepThrowFatalRoundTrip'),
            []
          );
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          expect(result.isFatal).toBe(true);
          expect(result.isInstanceOf).toBe(true);
          expect(result.message).toBe('fatal with cause');
          expect(result.name).toBe('FatalError');
          expect(result.hasFatalProp).toBe(true);
          // Cause chain survives the round-trip with original TypeError
          // identity preserved.
          expect(result.causeIsTypeError).toBe(true);
          expect(result.causeName).toBe('TypeError');
          expect(result.causeMessage).toBe('underlying type error');

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');
        }
      );

      test(
        'workflow throw round-trips FatalError + cause through run_failed event',
        { timeout: 60_000 },
        async () => {
          // A workflow itself throws a FatalError with a RangeError cause.
          // Verifies that run_failed events go through the new
          // dehydrate/hydrateRunError pipeline and that the consumer-side
          // surfaces:
          //   - the run as `failed`
          //   - the top-level `errorCode` classification
          //   - a `WorkflowRunFailedError` whose message includes the
          //     workflow's thrown message (derived from the hydrated value)
          //
          // Note: We don't assert the *class identity* of `error.cause` here,
          // because the e2e test runner is plain Node (no SWC) and therefore
          // does not have the inline class-registration code that the
          // workflow runtime uses to assign FatalError its classId. The
          // class-identity round-trip is covered by:
          //   - serialization.test.ts (dehydrate/hydrateRunError unit tests)
          //   - the "step throw round-trips FatalError ..." e2e test, where
          //     the workflow itself (running inside SWC-instrumented code)
          //     inspects the hydrated value.
          const run = await start(
            await e2e('errorWorkflowThrowFatalRoundTrip'),
            []
          );
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          expect(error.runId).toBe(run.runId);
          expect(error.errorCode).toBe('USER_ERROR');

          // Run reaches the `failed` status and the new top-level errorCode
          // metadata is exposed without needing class registration. The
          // serialized `error` payload is a non-empty Uint8Array (the
          // dehydrated thrown FatalError), confirming run_failed events
          // flow through the new serialization pipeline.
          const { json: runData } = await cliInspectJson(
            `runs ${run.runId} --withData`
          );
          expect(runData.status).toBe('failed');
          expect(runData.errorCode).toBe('USER_ERROR');
          expect(runData.error).toBeDefined();
        }
      );

      testJsOnly(
        'workflow throw of a non-Error value round-trips verbatim as cause',
        { timeout: 60_000 },
        async () => {
          // Workflows may throw any JS value. Verify a plain object thrown
          // from a workflow surfaces verbatim as WorkflowRunFailedError.cause
          // (with full structural fidelity, not coerced to an Error).
          const run = await start(
            await e2e('errorWorkflowThrowNonErrorValue'),
            []
          );
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          // The thrown value is a plain object, not an Error.
          expect(error.cause).not.toBeInstanceOf(Error);
          expect(error.cause).toEqual({
            kind: 'business-rule-violation',
            code: 'INVOICE_LOCKED',
            detail: { invoiceId: 'inv_123', userId: 'usr_456' },
          });

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('failed');
        }
      );

      testJsOnly(
        'step throw of a non-Error value preserves it as cause on the wrapping FatalError',
        { timeout: 60_000 },
        async () => {
          // Steps may also throw any JS value. Non-Error throws aren't
          // recognized as `FatalError` (they have no `name === 'FatalError'`)
          // nor `RetryableError`, so they take the transient-retry path.
          // After max retries the runtime wraps the original thrown value as
          // `cause` on a fresh FatalError, which the workflow then catches.
          // The step has `maxRetries = 0` so we exhaust retries on first
          // attempt and avoid a long test wait.
          const run = await start(await e2e('errorStepThrowNonErrorValue'), []);
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          // The workflow's catch sees a FatalError wrapping the original
          // thrown value (max-retries-reached path).
          expect(result.isFatal).toBe(true);
          expect(result.isInstanceOf).toBe(true);
          // The wrapping message mentions the original value (devalue's
          // serialized form, which preserves the `kind`).
          expect(result.messageIncludesKind).toBe(true);
          // The original non-Error value is preserved verbatim as `cause`.
          expect(result.causeIsObject).toBe(true);
          expect(result.causeKind).toBe('business-rule-violation');
          expect(result.causeCode).toBe('INVOICE_LOCKED');
          expect(result.causeDetail).toEqual({
            invoiceId: 'inv_123',
            userId: 'usr_456',
          });

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');
        }
      );
    });

    describe('serialization failures', () => {
      test(
        'step-argument serialization failure is catchable in workflow code',
        { timeout: 60_000 },
        async () => {
          // Passing an unserializable value (a class instance with no serde
          // model) to a step must fail THAT STEP — step_created +
          // step_failed — not the whole run, so a try/catch around the step
          // call observes the SerializationError.
          const run = await start(
            await e2e('serializationErrorStepArgsCaught'),
            []
          );
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          expect(result.name).toBe('SerializationError');
          expect(result.messageIncludesStepArguments).toBe(true);

          // The workflow completed (the error was caught) …
          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');

          // … and the step itself is recorded as failed.
          const steps = await readUntil(
            () => stepsOf(run.runId),
            (steps) =>
              steps.some(
                (s) =>
                  s.stepName.includes('acceptAnyValue') && s.status === 'failed'
              )
          );
          const step = steps.find((s) => s.stepName.includes('acceptAnyValue'));
          expect(step?.status).toBe('failed');
        }
      );

      test(
        'uncaught step-argument serialization failure fails the run as USER_ERROR without redelivery retries',
        { timeout: 60_000 },
        async () => {
          // Regression coverage for the production failure mode where a
          // step-argument serialization error caused the run to redeliver
          // until "exceeded max deliveries (49/48)". The run must fail
          // promptly (well within this test's timeout — 48 redeliveries
          // with backoff would take many minutes) and classify as
          // USER_ERROR, not MAX_DELIVERIES_EXCEEDED.
          const run = await start(
            await e2e('serializationErrorStepArgsUncaught'),
            []
          );
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          expect(error.errorCode).toBe('USER_ERROR');
          expect(String(error.message)).toContain(
            'Failed to serialize step arguments'
          );

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('failed');
          expect(runData.errorCode).toBe('USER_ERROR');
        }
      );

      test(
        'step-return-value serialization failure is catchable in workflow code',
        { timeout: 60_000 },
        async () => {
          // The step executor treats a return-value SerializationError as
          // fatal (skipping the retry loop) and writes step_failed, so the
          // workflow's try/catch observes it.
          const run = await start(
            await e2e('serializationErrorStepReturnCaught'),
            []
          );
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          expect(result.name).toBe('SerializationError');
          expect(result.messageIncludesReturnValue).toBe(true);

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');
        }
      );

      test(
        'uncaught step-return-value serialization failure fails the run as USER_ERROR',
        { timeout: 60_000 },
        async () => {
          const run = await start(
            await e2e('serializationErrorStepReturnUncaught'),
            []
          );
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          expect(error.errorCode).toBe('USER_ERROR');
          expect(String(error.message)).toContain(
            'Failed to serialize step return value'
          );

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('failed');
          expect(runData.errorCode).toBe('USER_ERROR');
        }
      );
    });

    describe('not registered', () => {
      // JS-only: the workflowId is hand-built in the JS scheme, so on another
      // language it names nothing rather than naming something missing.
      testJsOnly(
        'WorkflowNotRegisteredError fails the run when workflow does not exist',
        { timeout: 60_000 },
        async () => {
          // Start a run with a workflowId that doesn't exist in the deployment bundle.
          // This simulates starting a run against a deployment that doesn't have the workflow.
          const run = await start(
            {
              workflowId: 'workflow//./workflows/99_e2e//nonExistentWorkflow',
            } as any,
            []
          );
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          expect(error.errorCode).toBe('WORKFLOW_NOT_REGISTERED');
          assert(error.cause instanceof Error);
          expect(error.cause.message).toContain('is not registered');

          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('failed');
        }
      );

      test(
        'StepNotRegisteredError fails the step but workflow can catch it',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('stepNotRegisteredCatchable'), []);
          const result = await run.returnValue;

          expect(result.caught).toBe(true);
          expect(result.error).toContain('is not registered');

          // Verify workflow completed successfully (error was caught)
          const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
          expect(runData.status).toBe('completed');

          // Verify the step itself failed
          const steps = await readUntil(
            () => stepsOf(run.runId),
            (steps) =>
              steps.some(
                (s) =>
                  s.stepName.includes('nonExistentStep') &&
                  s.status === 'failed'
              )
          );
          const ghostStep = steps.find((s) =>
            s.stepName.includes('nonExistentStep')
          );
          expect(ghostStep).toBeDefined();
          expect(ghostStep?.status).toBe('failed');
        }
      );

      test(
        'StepNotRegisteredError fails the run when not caught in workflow',
        { timeout: 60_000 },
        async () => {
          const run = await start(await e2e('stepNotRegisteredUncaught'), []);
          const error = await run.returnValue.catch((e: unknown) => e);

          expect(WorkflowRunFailedError.is(error)).toBe(true);
          assert(WorkflowRunFailedError.is(error));
          assert(error.cause instanceof Error);
          expect(error.cause.message).toContain('is not registered');
        }
      );
    });
  });
  // ==================== END ERROR HANDLING TESTS ====================

  // JS-only: `/api/test-direct-step-call` is a route each JS workbench app
  // hand-writes, not part of the workflow protocol.
  testJsOnly(
    'stepDirectCallWorkflow - calling step functions directly outside workflow context',
    { timeout: 60_000 },
    async () => {
      // Call the API route that directly calls a step function (no workflow context)
      const url = new URL('/api/test-direct-step-call', deploymentUrl);
      const res = await fetchWithTrustedSources(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 3, y: 5 }),
      });

      if (!res.ok) {
        throw new Error(
          `Failed to call step function directly: ${res.url} ${
            res.status
          }: ${await res.text()}`
        );
      }

      const { result } = await res.json();

      // Expected: add(3, 5) = 8
      expect(result).toBe(8);
    }
  );

  test(
    'hookCleanupTestWorkflow - hook token reuse after workflow completion',
    { timeout: 60_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      // Start first workflow
      const run1 = await start(await e2e('hookCleanupTestWorkflow'), [
        token,
        customData,
      ]);

      // Wait until the hook is registered for run1, then send the payload.
      let hook = await waitForHook(token, { runId: run1.runId });
      expect(hook.runId).toBe(run1.runId);
      await resumeHook(hook, {
        message: 'test-message-1',
        customData: ((await hook.metadata) as any)?.customData,
      });

      // Get first workflow result
      const run1Result = await run1.returnValue;
      expect(run1Result).toMatchObject({
        message: 'test-message-1',
        customData,
        hookCleanupTestData: 'workflow_completed',
      });

      // Now verify token can be reused for a second workflow
      const run2 = await start(await e2e('hookCleanupTestWorkflow'), [
        token,
        customData,
      ]);

      // Wait until the hook is registered for run2 (eventually-consistent
      // backends may briefly still report run1's hook after run1 completes
      // — waitForHook with runId filters those stale entries out).
      hook = await waitForHook(token, { runId: run2.runId });
      expect(hook.runId).toBe(run2.runId);
      await resumeHook(hook, {
        message: 'test-message-2',
        customData: ((await hook.metadata) as any)?.customData,
      });

      // Get second workflow result
      const run2Result = await run2.returnValue;
      expect(run2Result).toMatchObject({
        message: 'test-message-2',
        customData,
        hookCleanupTestData: 'workflow_completed',
      });

      // Verify both runs completed successfully
      const { json: run1Data } = await cliInspectJson(`runs ${run1.runId}`);
      expect(run1Data.status).toBe('completed');

      const { json: run2Data } = await cliInspectJson(`runs ${run2.runId}`);
      expect(run2Data.status).toBe('completed');
    }
  );

  test(
    'concurrent hook token conflict - two workflows cannot use the same hook token simultaneously',
    { timeout: 60_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      // Both runs deliberately share an externally meaningful token. Bypass
      // startTracked's pickup replacement: if a status read remains stale as
      // the original begins executing, its replacement can race the original
      // for this token and manufacture the conflict the test is meant to
      // control. rawStart still gets trackRun diagnostics and the test-level
      // retry remains the backstop for a genuine pickup stall.
      const run1 = trackRun(
        await rawStart(await e2e('hookCleanupTestWorkflow'), [
          token,
          customData,
        ])
      );

      // Wait until run1 has registered the hook before starting run2.
      await waitForHook(token, { runId: run1.runId });

      // Start second workflow with the SAME token while first is still running
      // This should fail because the hook token is already in use
      const run2 = trackRun(
        await rawStart(await e2e('hookCleanupTestWorkflow'), [
          token,
          customData,
        ])
      );

      // The second workflow should fail with a hook token conflict error
      const run2Error = await run2.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunFailedError.is(run2Error)).toBe(true);
      assert(WorkflowRunFailedError.is(run2Error));
      expect(run2Error.cause.message).toContain(
        'already in use by another workflow'
      );
      expect(HookConflictError.is(run2Error.cause)).toBe(true);
      assert(HookConflictError.is(run2Error.cause));
      expect(run2Error.cause.conflictingRunId).toBe(run1.runId);

      // Verify workflow 2 failed
      const { json: run2Data } = await cliInspectJson(`runs ${run2.runId}`);
      expect(run2Data.status).toBe('failed');

      // Now send a payload to complete workflow 1
      const hook = await getHookByToken(token);
      await resumeHook(hook, {
        message: 'test-concurrent',
        customData: ((await hook.metadata) as any)?.customData,
      });

      // Verify workflow 1 completed successfully
      const run1Result = await run1.returnValue;
      expect(run1Result).toMatchObject({
        message: 'test-concurrent',
        customData,
        hookCleanupTestData: 'workflow_completed',
      });

      const { json: run1Data } = await cliInspectJson(`runs ${run1.runId}`);
      expect(run1Data.status).toBe('completed');
    }
  );

  test('hookGetConflictWorkflow - awaiting hook.getConflict() registers hook without payload', async () => {
    const token = Math.random().toString(36).slice(2);
    const customData = Math.random().toString(36).slice(2);

    const run = await start(await e2e('hookGetConflictWorkflow'), [
      token,
      customData,
    ]);

    const returnValue = await run.returnValue;
    expect(returnValue).toEqual({
      token,
      customData,
      conflictRunId: null,
      hookGetConflictTestData: 'hook_registered_without_payload',
    });

    const world = await getWorld();
    const { data: events } = await world.events.list({ runId: run.runId });
    const hookCreated = events.find((e) => e.eventType === 'hook_created');
    const hookReceived = events.find((e) => e.eventType === 'hook_received');

    expect(
      hookCreated,
      'awaiting hook.getConflict() should suspend and create the hook'
    ).toBeDefined();
    expect(
      hookReceived,
      'hook.getConflict() should not require or consume hook payload data'
    ).toBeUndefined();
  });

  test.each([
    {
      workflow: 'hookGetConflictWithPriorStepWorkflow',
      hookGetConflictTestData: 'prior_step_completed_after_registration',
    },
    {
      workflow: 'hookGetConflictWithParallelStepWorkflow',
      hookGetConflictTestData: 'parallel_step_completed_with_registration',
    },
  ])(
    '$workflow - hook.getConflict() does not block step execution',
    { timeout: 60_000 },
    async ({ workflow, hookGetConflictTestData }) => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      const run = await start(await e2e(workflow), [token, customData]);

      const returnValue = await run.returnValue;
      expect(returnValue).toEqual({
        token,
        customData,
        conflictRunId: null,
        stepResult: {
          customData,
          hookGetConflictStepData: 'step_completed',
        },
        hookGetConflictTestData,
      });

      const world = await getWorld();
      const { data: events } = await world.events.list({ runId: run.runId });

      expect(events.some((e) => e.eventType === 'hook_created')).toBe(true);
      expect(events.some((e) => e.eventType === 'hook_received')).toBe(false);
      // The step was created: by a `step_created`, or, for a step run inline,
      // by its first `step_started` alone.
      expect(
        events.some(
          (e) =>
            e.eventType === 'step_created' ||
            (e.eventType === 'step_started' &&
              (e.eventData as { inline?: boolean } | undefined)?.inline ===
                true)
        )
      ).toBe(true);
      expect(events.some((e) => e.eventType === 'step_completed')).toBe(true);
    }
  );

  test(
    'hookGetConflictThenStepParallelWorkflow - hook.getConflict() continuation step runs alongside other steps',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      const run = await start(
        await e2e('hookGetConflictThenStepParallelWorkflow'),
        [token, customData]
      );

      const returnValue = await run.returnValue;
      expect(returnValue).toMatchObject({
        token,
        customData,
        hookGetConflictTestData: 'registration_then_step_runs_in_parallel',
      });

      const { stepAResult, stepBResult } = returnValue;
      const stepADuration = stepAResult.endedAt - stepAResult.startedAt;

      expect(stepAResult.label).toBe('A');
      expect(stepBResult.label).toBe('B');
      expect(stepADuration).toBeGreaterThanOrEqual(9_000);
      expect(
        stepBResult.startedAt,
        'stepB should start before stepA finishes, proving hook.getConflict() can continue independently of other steps'
      ).toBeLessThan(stepAResult.endedAt);
    }
  );

  test(
    'hookGetConflictWorkflow - hook.getConflict() resolves with the conflicting run when token is already registered',
    { timeout: 60_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);

      const run1 = await start(await e2e('hookCleanupTestWorkflow'), [
        token,
        customData,
      ]);

      const hook = await waitForHook(token, { runId: run1.runId });

      const run2 = await start(await e2e('hookGetConflictWorkflow'), [
        token,
        customData,
      ]);

      // The conflicting run detects the conflict via `hook.getConflict()`
      // and completes successfully instead of failing. The resolved Run
      // identifies the active owner and exposes durable step-backed
      // accessors like `status`.
      const run2Result = await run2.returnValue;
      expect(run2Result).toEqual({
        token,
        customData,
        conflictRunId: run1.runId,
        conflictStatus: 'running',
        hookGetConflictTestData: 'hook_token_conflict_detected',
      });

      const { json: run2Data } = await cliInspectJson(`runs ${run2.runId}`);
      expect(run2Data.status).toBe('completed');

      await resumeHook(hook, {
        message: 'ready-conflict-holder',
        customData: ((await hook.metadata) as any)?.customData,
      });

      const run1Result = await run1.returnValue;
      expect(run1Result).toMatchObject({
        message: 'ready-conflict-holder',
        customData,
        hookCleanupTestData: 'workflow_completed',
      });
    }
  );

  test(
    'hookClaimOnlyMutexWorkflow - hook works as a pure run mutex without payload data',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);

      // Owner claims the token and holds it during unrelated work,
      // never awaiting payload data.
      const run1 = await start(await e2e('hookClaimOnlyMutexWorkflow'), [
        token,
        15_000,
      ]);
      await waitForHook(token, { runId: run1.runId });

      // A duplicate started while the owner holds the token observes the
      // conflict and identifies the owner.
      const run2 = await start(await e2e('hookClaimOnlyMutexWorkflow'), [
        token,
        15_000,
      ]);
      const run2Result = await run2.returnValue;
      expect(run2Result).toEqual({
        role: 'duplicate',
        conflictRunId: run1.runId,
      });

      // The owner completes without ever receiving a payload.
      const run1Result = await run1.returnValue;
      expect(run1Result).toMatchObject({ role: 'owner' });

      const world = await getWorld();
      const { data: events } = await world.events.list({ runId: run1.runId });
      expect(
        events.some((e) => e.eventType === 'hook_received'),
        'claim-only owner should never receive hook payload data'
      ).toBe(false);

      // Completion releases the token: a later run claims it cleanly.
      const waitForTokenRelease = async () => {
        const timeoutAt = Date.now() + 20_000;
        while (Date.now() < timeoutAt) {
          try {
            await getHookByToken(token);
          } catch (error) {
            if (HookNotFoundError.is(error)) {
              return;
            }
            throw error;
          }
          await sleep(1_000);
        }
        throw new Error(`Timed out waiting for token ${token} to be released`);
      };
      await waitForTokenRelease();

      const run3 = await start(await e2e('hookClaimOnlyMutexWorkflow'), [
        token,
        100,
      ]);
      const run3Result = await run3.returnValue;
      expect(run3Result).toMatchObject({ role: 'owner' });
    }
  );

  test(
    'hookMinRetentionWorkflow - terminal Hook cannot resume and its token stays unavailable',
    { timeout: 60_000 },
    async () => {
      const token = `retained-${Math.random().toString(36).slice(2)}`;
      const owner = await start(await e2e('hookMinRetentionWorkflow'), [
        token,
        60_000,
      ]);

      expect(await owner.returnValue).toEqual({ role: 'owner' });

      const hook = await getHookByToken(token);
      expect(hook.runId).toBe(owner.runId);
      // Whether the call itself rejects depends on which dispatch path
      // `resumeHook` takes, so this only asserts the invariant both share: the
      // ended run is never resumed. The sequential path writes `hook_received`
      // and surfaces the server's rejection as HookNotFoundError; the lazy
      // path writes nothing, so it resolves and the same rejection lands on
      // the queue consumer, which consumes the delivery.
      await resumeHook(hook, { duplicate: true }).catch((error: unknown) => {
        if (!HookNotFoundError.is(error)) throw error;
      });

      const duplicate = await start(await e2e('hookMinRetentionWorkflow'), [
        token,
        60_000,
      ]);
      expect(await duplicate.returnValue).toEqual({
        role: 'duplicate',
        conflictRunId: owner.runId,
        conflictStatus: 'completed',
      });

      // Nothing was appended to the terminal run: no path may materialize a
      // `hook_received` for it. Checked after the duplicate run so a lazy
      // resume's consumer has had time to attempt (and be refused) its write.
      const world = await getWorld();
      const { data: ownerEvents } = await world.events.list({
        runId: owner.runId,
      });
      expect(
        ownerEvents.some((e) => e.eventType === 'hook_received'),
        'a resume against an ended run must not append hook_received'
      ).toBe(false);
    }
  );

  test(
    'hookAdoptOwnerResultWorkflow - duplicate adopts the owner result via conflict.returnValue',
    { timeout: 120_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);

      const run1 = await start(await e2e('hookAdoptOwnerResultWorkflow'), [
        token,
        'owner-marker',
      ]);
      await waitForHook(token, { runId: run1.runId });

      // The duplicate suspends on the owner's returnValue.
      const run2 = await start(await e2e('hookAdoptOwnerResultWorkflow'), [
        token,
        'duplicate-marker',
      ]);

      // Wait until run2 has actually observed the conflict before letting
      // the owner complete. On slow runtimes run2's first invocation can
      // otherwise land after the owner finished and released the token,
      // turning run2 into a fresh owner that waits forever for a payload.
      const world = await getWorld();
      const conflictDeadline = Date.now() + 60_000;
      let sawConflict = false;
      while (Date.now() < conflictDeadline) {
        const { data: run2Events } = await world.events.list({
          runId: run2.runId,
        });
        if (run2Events.some((e) => e.eventType === 'hook_conflict')) {
          sawConflict = true;
          break;
        }
        await sleep(500);
      }
      expect(
        sawConflict,
        'run2 should observe the hook conflict while the owner is active'
      ).toBe(true);

      // Complete the owner.
      await resumeHook(token, { value: 'adopted-value' });

      const run1Result = await run1.returnValue;
      expect(run1Result).toEqual({
        role: 'owner',
        marker: 'owner-marker',
        value: 'adopted-value',
      });

      // The duplicate returns the owner's exact result, so callers cannot
      // tell which run did the work.
      const run2Result = await run2.returnValue;
      expect(run2Result).toEqual({
        role: 'duplicate',
        conflictRunId: run1.runId,
        adopted: run1Result,
      });
    }
  );

  /** Every event of a run, in log order, across pages. */
  async function allRunEvents(runId: string) {
    const world = await getWorld();
    const events: WorkflowEvent[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await world.events.list({
        runId,
        pagination: { limit: 100, cursor, sortOrder: 'asc' },
      });
      events.push(...(page.data as WorkflowEvent[]));
      if (!page.cursor || page.cursor === cursor) break;
      cursor = page.cursor;
    }
    return events;
  }

  /**
   * Whether the World behind this deployment implements the takeover. The
   * runtime turns a `hook_conflict` answered to a forced creation into a
   * fatal "does not support" failure, so one victim + one forced claimer on
   * a fresh token tells the two apart. Memoized: one probe per lane.
   *
   * Needed because the Vercel lanes run against whichever backend
   * is deployed, and the server half of this feature ships separately (and
   * first). Until it is deployed there, these tests are skipped rather than
   * failed; the World-local and World-postgres lanes always run them.
   */
  let forceClaimSupport: Promise<boolean> | undefined;
  const serverSupportsForceClaim = () =>
    (forceClaimSupport ??= (async () => {
      const token = `force-probe-${Math.random().toString(36).slice(2)}`;
      const victim = await start(await e2e('hookForceClaimVictimWorkflow'), [
        token,
      ]);
      await waitForHook(token, { runId: victim.runId });
      const claimer = await start(await e2e('hookForceClaimClaimerWorkflow'), [
        token,
      ]);
      try {
        await waitForHook(token, { runId: claimer.runId, timeoutMs: 60_000 });
        return true;
      } catch (error) {
        const claimerRun = await getRun(claimer.runId);
        const status = await claimerRun.status;
        if (status !== 'failed') throw error;
        const failure = await claimerRun.returnValue.catch((e) => e);
        if (
          failure instanceof Error &&
          failure.message.includes('does not support force-claiming')
        ) {
          return false;
        }
        throw error;
      } finally {
        // Leave nothing waiting behind: the probe's runs are not the tests'.
        await Promise.allSettled([
          resumeHook(token, { message: 'probe-done' }).catch(() => {}),
          victim.cancel().catch(() => {}),
          claimer.cancel().catch(() => {}),
        ]);
      }
    })());
  const skipUnlessForceClaimSupported = async (ctx: TestContext) => {
    if (!(await serverSupportsForceClaim())) {
      ctx.skip();
    }
  };

  /**
   * `start(workflow, args, { hook: { token } })`. The World creates the run's
   * start Hook (id `startHookId(runId)`) atomically with admitting it, so the
   * Hook exists, and is resumable, as soon as `start()` returns: payloads
   * resumed before the workflow calls `createHook({ token })` wait in its log
   * and are delivered in order once it does. The start Hook then follows the
   * ordinary Hook lifecycle: disposing it, or the run ending without a
   * retention, frees the token.
   */
  describe('start({ hook })', () => {
    /**
     * The World behind this lane admits start Hooks. The local, Postgres and
     * Vercel Worlds all declare the capability; a custom World without it
     * skips these. A lane that sets WORKFLOW_E2E_EXPECT_START_HOOK=1 must run
     * them, so there a World without the capability fails the test instead
     * of skipping it.
     */
    const skipUnlessStartHookSupported = async (ctx: TestContext) => {
      const world = await getWorld();
      if (world.capabilities?.atomicStartHook?.active === true) return;
      if (process.env.WORKFLOW_E2E_EXPECT_START_HOOK === '1') {
        throw new Error(
          'WORKFLOW_E2E_EXPECT_START_HOOK=1, but the World does not declare atomicStartHook'
        );
      }
      ctx.skip();
    };

    /** A start that sets `minRetention` needs Hook retention. */
    const skipUnlessHookRetentionSupported = async (ctx: TestContext) => {
      const world = await getWorld();
      if (world.capabilities?.hookRetention?.active !== true) ctx.skip();
    };

    const randomToken = (prefix: string) =>
      `${prefix}-${Math.random().toString(36).slice(2)}`;

    /**
     * `start()` without the pickup watchdog: its replacement start would be a
     * duplicate of the stalled candidate and refused, by design.
     */
    async function startHooked<T>(
      ...args: Parameters<typeof rawStart<T>>
    ): Promise<Run<T>> {
      const run = await rawStart<T>(...args);
      trackRun(run);
      return run;
    }

    /**
     * Wraps the World's `queue` to record each candidate's runId. With
     * `hold`, the publications are held back until `release()`, so a
     * candidate admitted by `run_created` stays `pending` (nothing can post
     * its `run_started`) while the test looks at it.
     */
    function interceptQueue(world: World, { hold }: { hold: boolean }) {
      const runIds: string[] = [];
      let held: Array<() => Promise<unknown>> | undefined = hold
        ? []
        : undefined;
      const intercepted = {
        ...world,
        queue: (async (...args: Parameters<World['queue']>) => {
          const runId = (args[1] as { runId?: string }).runId;
          if (runId) runIds.push(runId);
          if (!held) return world.queue(...args);
          held.push(() => world.queue(...args));
          return { messageId: null };
        }) as World['queue'],
      } as World;
      const release = async () => {
        const publish = held ?? [];
        held = undefined;
        await Promise.all(publish.map((send) => send()));
      };
      return { world: intercepted, runIds, release };
    }

    /**
     * How many of each hook event a run's log holds, for the whole run or for
     * one Hook (its `correlationId` is the Hook's id).
     */
    async function hookEventCounts(runId: string, hookId?: string) {
      const world = await getWorld();
      const { data: events } = await world.events.list({
        runId,
        resolveData: 'none',
        pagination: { limit: EVENT_POLL_PAGE_SIZE },
      });
      const count = (type: string) =>
        events.filter(
          (e) =>
            e.eventType === type &&
            (hookId === undefined || e.correlationId === hookId)
        ).length;
      return {
        created: count('hook_created'),
        received: count('hook_received'),
        disposed: count('hook_disposed'),
        conflict: count('hook_conflict'),
      };
    }

    /** Waits for a Hook's `hook_disposed` in its run's log. */
    const waitForHookDisposed = (runId: string, hookId: string) =>
      waitForRunEvents(
        runId,
        (e) => e.eventType === 'hook_disposed' && e.correlationId === hookId,
        { timeoutMs: 60_000, description: `hook_disposed for ${hookId}` }
      );

    /**
     * Polls the by-token lookup (which writes nothing) until it is a 404:
     * the token is free.
     */
    async function waitForHookNotFound(token: string) {
      const deadline = Date.now() + 30_000;
      while (Date.now() <= deadline) {
        const found = await getHookByToken(token).then(
          () => true,
          (error: unknown) => {
            if (HookNotFoundError.is(error)) return false;
            throw error;
          }
        );
        if (!found) return;
        await sleep(500);
      }
      throw new Error(`Timed out waiting for ${token} to be not found`);
    }

    async function expectHookNotFound(pending: Promise<unknown>) {
      const error = await pending.then(
        () => undefined,
        (e: unknown) => e
      );
      expect(HookNotFoundError.is(error), String(error)).toBe(true);
    }

    async function expectRefusedNaming(
      pending: Promise<unknown>,
      ownerRunId: string
    ) {
      const error = await pending.then(
        () => undefined,
        (e: unknown) => e
      );
      expect(HookConflictError.is(error), String(error)).toBe(true);
      expect(error).toMatchObject({ conflictingRunId: ownerRunId });
    }

    /**
     * The token is free: a new `start({ hook })` is admitted as a new run,
     * which owns it and receives a resume.
     */
    async function expectAdmittedAgain(token: string, previousRunId: string) {
      const next = await startHooked(
        await e2e('startHookOwnerWorkflow'),
        [token, 1],
        { hook: { token } }
      );
      expect(next.runId).not.toBe(previousRunId);
      const hook = await resumeHook(token, { message: 'next' });
      expect(hook.runId).toBe(next.runId);
      expect(await next.returnValue).toEqual({
        conflictRunId: null,
        messages: ['next'],
      });
    }

    /**
     * The documented start-or-resume loop: start the run, or, when the token
     * is taken, resume its owner; when the owner is gone by then, start again.
     */
    async function startOrResume(
      workflow: Awaited<ReturnType<typeof e2e>>,
      token: string,
      expected: number,
      message: string
    ) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const run = await startHooked(workflow, [token, expected], {
            hook: { token },
          });
          return { attempt, message, run };
        } catch (error) {
          if (!HookConflictError.is(error)) throw error;
          const resumed = await resumeHook(token, { message }).catch(
            (resumeError: unknown) => {
              if (HookNotFoundError.is(resumeError)) return undefined;
              throw resumeError;
            }
          );
          if (resumed) {
            return {
              attempt,
              message,
              resumedRunId: resumed.runId,
              conflictingRunId: error.conflictingRunId,
            };
          }
        }
      }
      throw new Error(`${message} neither started nor resumed ${token}`);
    }

    /**
     * Cancels a run that holds its start token, then checks the token was
     * released and the payloads left in its log did not fail it.
     */
    async function expectCancelReleases(owner: Run<unknown>, token: string) {
      await owner.cancel();
      const cancelled = await owner.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunCancelledError.is(cancelled)).toBe(true);
      expect(await owner.status).toBe('cancelled');
      expect(
        (await hookEventCounts(owner.runId, startHookId(owner.runId))).received
      ).toBeGreaterThanOrEqual(1);

      await waitForHookNotFound(token);
      await expectHookNotFound(resumeHook(token, { message: 'after-cancel' }));
      await expectAdmittedAgain(token, owner.runId);
    }

    testJsOnly(
      'resumes the owner immediately after admission, before the run has started',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-immediate');
        const world = await getWorld();
        const queue = interceptQueue(world, { hold: true });

        try {
          const owner = await startHooked(
            await e2e('startHookGateThenClaimWorkflow'),
            [token, `${token}-gate`, 1],
            {
              world: queue.world,
              hook: {
                token,
                metadata: { sessionId: 'session-1' },
              },
            }
          );
          const hookId = startHookId(owner.runId);
          // Its queue message is held back, so nothing has started the run.
          const pending = await world.runs.get(owner.runId, {
            resolveData: 'none',
          });
          expect(pending.status).toBe('pending');

          // The start Hook exists from admission, with the start's metadata.
          const hook = await getHookByToken(token);
          expect(hook).toMatchObject({ hookId, runId: owner.runId });
          expect(await hook.metadata).toEqual({ sessionId: 'session-1' });

          // No retry, no reserved answer: the resume is written at once.
          const resumed = await resumeHook(token, { message: 'p1' });
          expect(resumed.hookId).toBe(hookId);

          await queue.release();
          await waitForHook(`${token}-gate`, { runId: owner.runId });
          await resumeHook(`${token}-gate`, { release: true });
          expect(await owner.returnValue).toEqual({ messages: ['p1'] });
          // `run_created` stands for the start Hook's creation: no
          // hook_created is ever written for it.
          expect(await hookEventCounts(owner.runId, hookId)).toMatchObject({
            created: 0,
            received: 1,
            conflict: 0,
          });
          // The one hook_created in the log is the gate's.
          expect((await hookEventCounts(owner.runId)).created).toBe(1);
        } finally {
          await queue.release();
        }
      }
    );

    testJsOnly(
      'payloads resumed before createHook() are consumed in order once it is called',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-early');
        const messages = ['p1', 'p2', 'p3'];

        // The body waits on a gate before it opens the start Hook, and the
        // gate opens only after every payload is in.
        const gate = `${token}-gate`;
        const owner = await startHooked(
          await e2e('startHookGateThenClaimWorkflow'),
          [token, gate, messages.length],
          { hook: { token } }
        );
        const hookId = startHookId(owner.runId);
        for (const message of messages) {
          const hook = await resumeHook(token, { message });
          expect(hook.hookId).toBe(hookId);
        }
        const gateHook = await waitForHook(gate, { runId: owner.runId });
        await resumeHook(gate, { release: true });

        expect(await owner.returnValue).toEqual({ messages });
        expect(await owner.status).toBe('completed');

        // All three were in the log before the gate opened, so before
        // createHook() was called.
        const events = await allRunEvents(owner.runId);
        const received = events.flatMap((e, i) =>
          e.eventType === 'hook_received' && e.correlationId === hookId
            ? [i]
            : []
        );
        const opened = events.findIndex(
          (e) =>
            e.eventType === 'hook_received' &&
            e.correlationId === gateHook.hookId
        );
        expect(received).toHaveLength(messages.length);
        expect(opened).toBeGreaterThan(-1);
        expect(Math.max(...received)).toBeLessThan(opened);
      }
    );

    testJsOnly(
      'a run that never opens its start Hook completes; leftover payloads do not fail it',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-unclaimed');
        const gate = `${token}-gate`;
        const workflow = await e2e('startHookUnclaimedWorkflow');

        const owner = await startHooked(workflow, [gate, 'only-once'], {
          hook: { token, metadata: { from: 'start' } },
        });
        const hookId = startHookId(owner.runId);
        // Resumed right after start(), then again while it runs.
        await resumeHook(token, { message: 'before' });
        const gateHook = await waitForHook(gate, { runId: owner.runId });
        // The run's other Hook is an ordinary one: no start metadata.
        expect(await gateHook.metadata).toBeUndefined();
        await expectRefusedNaming(
          startHooked(workflow, [`${gate}-dup`, 'dup'], {
            hook: { token },
          }),
          owner.runId
        );
        await resumeHook(token, { message: 'during' });

        await resumeHook(gate, { release: true });
        expect(await owner.returnValue).toEqual({ value: 'only-once' });
        expect(await owner.status).toBe('completed');
        expect(await hookEventCounts(owner.runId, hookId)).toMatchObject({
          created: 0,
          received: 2,
          conflict: 0,
        });

        // Ended with no retention: the token is free again.
        await waitForHookNotFound(token);
        await expectHookNotFound(resumeHook(token, { message: 'after' }));
        await expectAdmittedAgain(token, owner.runId);
      }
    );

    testJsOnly(
      'admits exactly one of several concurrent starts; the rest name the owner',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook');
        const workflow = await e2e('startHookOwnerWorkflow');

        const results = await Promise.allSettled(
          Array.from({ length: 6 }, () =>
            startHooked(workflow, [token, 1], { hook: { token } })
          )
        );

        const admitted = results.filter((r) => r.status === 'fulfilled');
        expect(admitted).toHaveLength(1);
        const owner = (admitted[0] as PromiseFulfilledResult<Run<unknown>>)
          .value;
        for (const result of results) {
          if (result.status === 'rejected') {
            expect(HookConflictError.is(result.reason)).toBe(true);
            expect(result.reason.conflictingRunId).toBe(owner.runId);
          }
        }

        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({
          conflictRunId: null,
          messages: ['done'],
        });

        // Ended without a retention: the token is free for a new start.
        await waitForHookNotFound(token);
        await expectAdmittedAgain(token, owner.runId);
      }
    );

    testJsOnly(
      'start or resume: every caller either starts the run or resumes its owner',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-route');
        const workflow = await e2e('startHookOwnerWorkflow');
        const callers = 10;

        // The owner collects one payload from every caller but itself.
        const outcomes = await Promise.all(
          Array.from({ length: callers }, (_, i) =>
            startOrResume(workflow, token, callers - 1, `caller-${i}`)
          )
        );

        const started = outcomes.filter((o) => 'run' in o);
        expect(started).toHaveLength(1);
        const owner = (started[0] as { run: Run<unknown> }).run;
        const routed = outcomes.filter((o) => !('run' in o));
        for (const outcome of routed) {
          expect(outcome).toMatchObject({
            resumedRunId: owner.runId,
            conflictingRunId: owner.runId,
          });
        }
        // While the owner is live, a conflict is followed by a resume that
        // lands: no caller needs to start again.
        for (const outcome of outcomes) {
          expect(outcome.attempt).toBeLessThanOrEqual(2);
        }

        const result = (await owner.returnValue) as {
          conflictRunId: string | null;
          messages: string[];
        };
        expect(result.conflictRunId).toBeNull();
        // Every routed payload was delivered exactly once.
        expect([...result.messages].sort()).toEqual(
          routed.map((o) => o.message).sort()
        );
        expect(
          await hookEventCounts(owner.runId, startHookId(owner.runId))
        ).toMatchObject({ created: 0, received: callers - 1, conflict: 0 });
      }
    );

    testJsOnly(
      'a duplicate start is refused naming the owner, and no run is created for it',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-dup');
        const world = await getWorld();

        const owner = await startHooked(
          await e2e('startHookOwnerWorkflow'),
          [token, 1],
          { hook: { token } }
        );
        // A different workflow, with steps, under the same token.
        const queue = interceptQueue(world, { hold: false });
        await expectRefusedNaming(
          startHooked(await e2e('addTenWorkflow'), [1], {
            world: queue.world,
            hook: { token },
          }),
          owner.runId
        );
        const [candidate] = queue.runIds;
        assert(candidate, 'the duplicate should have published its candidate');
        expect(candidate).not.toBe(owner.runId);

        // Its queued copy was published before the refusal. Give it time to
        // be consumed: absence is what is checked, so a sleep is the point.
        await sleep(5_000);
        // Only the World's not-found answer counts as absence.
        const exists = await world.runs
          .get(candidate, { resolveData: 'none' })
          .then(
            () => true,
            (error: unknown) => {
              if (WorkflowRunNotFoundError.is(error)) return false;
              throw error;
            }
          );
        expect(exists, 'no run should exist for the refused candidate').toBe(
          false
        );
        // The World's not-found answer for a log that doesn't exist: the
        // Vercel World answers a 404, the others an empty page or not found.
        const { data: candidateEvents } = await world.events
          .list({ runId: candidate, resolveData: 'none' })
          .catch((error: unknown) => {
            if (
              WorkflowRunNotFoundError.is(error) ||
              (WorkflowWorldError.is(error) && error.status === 404)
            ) {
              return { data: [] as WorkflowEvent[] };
            }
            throw error;
          });
        expect(candidateEvents).toEqual([]);

        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({
          conflictRunId: null,
          messages: ['done'],
        });
      }
    );

    testJsOnly(
      'admits through the queued copy when run_created lands late, and refuses a duplicate there too',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-late');
        const workflow = await e2e('startHookOwnerWorkflow');
        const world = await getWorld();

        // Hold the direct `run_created` back, so the queued copy's
        // `run_started` reaches the World first and admits the candidate on
        // its own (the resilient start, with no log yet). The late direct
        // write must then replay that decision.
        // Released once the queued copy's admission is observed (or the test
        // gives up), never on a timer.
        let releaseDirect!: () => void;
        const directHeld = new Promise<void>((resolve) => {
          releaseDirect = resolve;
        });
        let candidateRunId: string | undefined;
        const late = {
          ...world,
          queue: (async (...args: Parameters<World['queue']>) => {
            candidateRunId ??= (args[1] as { runId?: string }).runId;
            return world.queue(...args);
          }) as World['queue'],
          events: {
            ...world.events,
            create: (async (...args: Parameters<World['events']['create']>) => {
              if (
                (args[1] as { eventType: string }).eventType === 'run_created'
              ) {
                await directHeld;
              }
              return world.events.create(...args);
            }) as World['events']['create'],
          },
        } as World;

        const pending = startHooked(workflow, [token, 1], {
          world: late,
          hook: { token },
        });
        let refusal: unknown;
        try {
          // The run exists while the direct write is still held: the queued
          // copy created it.
          const deadline = Date.now() + 90_000;
          let admittedByQueuedCopy = false;
          while (Date.now() < deadline) {
            if (candidateRunId) {
              const found = await world.runs
                .get(candidateRunId, { resolveData: 'none' })
                .then(
                  () => true,
                  (error: unknown) => {
                    if (WorkflowRunNotFoundError.is(error)) return false;
                    throw error;
                  }
                );
              if (found) {
                admittedByQueuedCopy = true;
                break;
              }
            }
            await sleep(250);
          }
          expect(
            admittedByQueuedCopy,
            'the queued copy should admit the candidate while run_created is held back'
          ).toBe(true);
          // A duplicate is refused naming the candidate the queued copy
          // admitted, while the direct write is still held.
          refusal = await startHooked(workflow, [token, 1], {
            hook: { token },
          }).then(
            () => undefined,
            (e: unknown) => e
          );
        } finally {
          releaseDirect();
        }
        const owner = await pending;
        expect(HookConflictError.is(refusal), String(refusal)).toBe(true);
        expect(refusal).toMatchObject({ conflictingRunId: owner.runId });

        const { data: events } = await world.events.list({
          runId: owner.runId,
        });
        expect(
          events.filter((e) => e.eventType === 'run_created')
        ).toHaveLength(1);

        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({
          conflictRunId: null,
          messages: ['done'],
        });
      }
    );

    testJsOnly(
      'with no retention, the token is released when the run ends',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-released');

        // The run never disposes its start Hook: only its end frees the token.
        const owner = await startHooked(
          await e2e('startHookRetainedOwnerWorkflow'),
          [token],
          { hook: { token } }
        );
        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({ message: 'done' });

        await waitForHookNotFound(token);
        await expectHookNotFound(getHookByToken(token));
        await expectHookNotFound(resumeHook(token, { message: 'late' }));
        await expectAdmittedAgain(token, owner.runId);
      }
    );

    testJsOnly(
      'an explicit minRetention keeps the token after the run ends',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        await skipUnlessHookRetentionSupported(ctx);
        const token = randomToken('start-hook-retained');
        const workflow = await e2e('startHookRetainedOwnerWorkflow');

        const owner = await startHooked(workflow, [token], {
          hook: { token, minRetention: '1h' },
        });
        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({ message: 'done' });

        // The Hook is still found, but its run has ended: nothing lands.
        const held = await getHookByToken(token);
        expect(held).toMatchObject({
          runId: owner.runId,
          hookId: startHookId(owner.runId),
        });
        const late = await resumeHook(token, { message: 'late' }).catch(
          (e: unknown) => e
        );
        expect(
          HookNotFoundError.is(late) || RunExpiredError.is(late),
          String(late)
        ).toBe(true);
        await expectRefusedNaming(
          startHooked(workflow, [token], { hook: { token } }),
          owner.runId
        );
      }
    );

    testJsOnly(
      'disposing the start Hook frees the token even with a retention',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        await skipUnlessHookRetentionSupported(ctx);
        const token = randomToken('start-hook-disposed');

        // The owner opens its start Hook with `using`: it is disposed when
        // the body returns.
        const owner = await startHooked(
          await e2e('startHookOwnerWorkflow'),
          [token, 1],
          // The deprecated names, so e2e keeps covering the aliases end to end.
          { experimental_hook: { token, experimental_minRetention: '1h' } }
        );
        await resumeHook(token, { message: 'done' });
        expect(await owner.returnValue).toEqual({
          conflictRunId: null,
          messages: ['done'],
        });

        await waitForHookDisposed(owner.runId, startHookId(owner.runId));
        await waitForHookNotFound(token);
        await expectAdmittedAgain(token, owner.runId);
      }
    );

    testJsOnly(
      'dispose frees the token: a duplicate start is admitted, and the re-created Hook conflicts naming it',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-dispose-dup');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookReclaimWorkflow'),
          [token, gate],
          { hook: { token } }
        );
        const hookId = startHookId(owner.runId);
        await resumeHook(token, { message: 'first' });
        // Past the disposed start Hook, waiting on the gate.
        await waitForHook(gate, { runId: owner.runId });
        await waitForHookDisposed(owner.runId, hookId);
        await waitForHookNotFound(token);

        const duplicate = await startHooked(
          await e2e('startHookOwnerWorkflow'),
          [token, 1],
          { hook: { token } }
        );
        expect(duplicate.runId).not.toBe(owner.runId);

        await resumeHook(gate, { release: true });
        expect(await owner.returnValue).toEqual({
          messages: ['first'],
          conflictRunId: duplicate.runId,
        });
        const hook = await resumeHook(token, { message: 'dup' });
        expect(hook.runId).toBe(duplicate.runId);
        expect(await duplicate.returnValue).toEqual({
          conflictRunId: null,
          messages: ['dup'],
        });

        expect(await hookEventCounts(owner.runId, hookId)).toEqual({
          created: 0,
          received: 1,
          disposed: 1,
          conflict: 0,
        });
        // The re-create's hook_conflict; a concurrent invocation may write
        // that answer twice, and replay keeps the first.
        expect(
          (await hookEventCounts(owner.runId)).conflict
        ).toBeGreaterThanOrEqual(1);
      }
    );

    testJsOnly(
      'dispose frees the token: with no other claimant, createHook() claims it again with a new Hook',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-reclaim');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookReclaimWorkflow'),
          [token, gate],
          { hook: { token } }
        );
        const hookId = startHookId(owner.runId);
        await resumeHook(token, { message: 'first' });
        await waitForHook(gate, { runId: owner.runId });
        await waitForHookDisposed(owner.runId, hookId);

        // Disposed: nothing to resume until the run claims the token again.
        await waitForHookNotFound(token);
        await expectHookNotFound(resumeHook(token, { message: 'between' }));

        await resumeHook(gate, { release: true });
        // An ordinary Hook, with a fresh id and its own hook_created.
        const second = await waitForHook(token, {
          runId: owner.runId,
          excludeHookId: hookId,
        });
        expect(second.hookId).not.toBe(hookId);
        await resumeHook(second, { message: 'second' });
        expect(await owner.returnValue).toEqual({
          messages: ['first', 'second'],
          conflictRunId: null,
        });

        expect(await hookEventCounts(owner.runId, hookId)).toMatchObject({
          created: 0,
          received: 1,
          disposed: 1,
        });
        expect(await hookEventCounts(owner.runId, second.hookId)).toMatchObject(
          { created: 1, received: 1, conflict: 0 }
        );
      }
    );

    testJsOnly(
      'payloads a run opens but never reads are left in its log, and the run completes',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-unread');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookClaimUnreadWorkflow'),
          [token, gate],
          { hook: { token } }
        );
        const first = await resumeHook(token, { message: 'unread-1' });
        expect(first).toMatchObject({
          runId: owner.runId,
          hookId: startHookId(owner.runId),
        });
        await resumeHook(token, { message: 'unread-2' });

        await waitForHook(gate, { runId: owner.runId });
        await resumeHook(gate, { release: true });
        expect(await owner.returnValue).toEqual({ hookToken: token });
        expect(await hookEventCounts(owner.runId, first.hookId)).toMatchObject({
          created: 0,
          received: 2,
          conflict: 0,
        });
      }
    );

    testJsOnly(
      'createHook() on the start token refuses options that belong on start({ hook })',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const workflow = await e2e('startHookOptionsOnStartTokenWorkflow');

        const failures = await Promise.all(
          (['metadata', 'retention'] as const).map(async (option) => {
            const token = randomToken(`start-hook-option-${option}`);
            const run = await startHooked(workflow, [token, option], {
              hook: { token },
            });
            return run.returnValue.catch((e: unknown) => e);
          })
        );
        for (const failure of failures) {
          expect(WorkflowRunFailedError.is(failure)).toBe(true);
          assert(WorkflowRunFailedError.is(failure));
          assert(failure.cause instanceof Error);
          expect(failure.cause.message).toContain('{ hook }');
        }
      }
    );

    testJsOnly(
      'a second live createHook() on the start token conflicts with its own run',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-second');

        const owner = await startHooked(
          await e2e('startHookSecondCreateWorkflow'),
          [token],
          { hook: { token } }
        );
        const hookId = startHookId(owner.runId);
        const hook = await resumeHook(token, { message: 'to-start-hook' });
        expect(hook.hookId).toBe(hookId);

        expect(await owner.returnValue).toEqual({
          runId: owner.runId,
          firstConflictRunId: null,
          secondConflictRunId: owner.runId,
          secondErrorRunId: owner.runId,
          message: 'to-start-hook',
        });
        // The start Hook was never written. The second is an ordinary
        // createHook, answered with a hook_conflict in place of its
        // hook_created (a concurrent invocation may write that answer twice;
        // replay keeps the first).
        expect(await hookEventCounts(owner.runId, hookId)).toMatchObject({
          created: 0,
          received: 1,
        });
        const all = await hookEventCounts(owner.runId);
        expect(all.created).toBe(0);
        expect(all.conflict).toBeGreaterThanOrEqual(1);
      }
    );

    testJsOnly(
      'cancelling a run with its start Hook open releases the token',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-cancel-open');
        const gate = `${token}-gate`;

        // It opens the start Hook, then waits on the gate.
        const owner = await startHooked(
          await e2e('startHookClaimUnreadWorkflow'),
          [token, gate],
          { hook: { token } }
        );
        await waitForHook(gate, { runId: owner.runId });
        await resumeHook(token, { message: 'leftover' });

        await expectCancelReleases(owner, token);
      }
    );

    testJsOnly(
      'cancelling a run that never opened its start Hook releases the token',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hook-cancel-unclaimed');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookUnclaimedWorkflow'),
          [gate, 'never'],
          { hook: { token } }
        );
        await resumeHook(token, { message: 'leftover' });
        await waitForHook(gate, { runId: owner.runId });

        await expectCancelReleases(owner, token);
      }
    );

    /**
     * A run force-claims the token of a start Hook its owner has not opened
     * yet: `hook_disposed{forceClaimedBy}` lands in the owner's log, and
     * resumes reach the claimer.
     */
    async function forceClaimUnopenedStartHook(
      owner: Run<unknown>,
      token: string,
      gate: string
    ) {
      await waitForHook(gate, { runId: owner.runId });
      const claimer = await start(await e2e('hookForceClaimClaimerWorkflow'), [
        token,
      ]);
      const claimerHook = await waitForHook(token, {
        runId: claimer.runId,
        timeoutMs: 60_000,
      });
      const hookId = startHookId(owner.runId);
      await waitForHookDisposed(owner.runId, hookId);
      const disposed = (await allRunEvents(owner.runId)).find(
        (e) => e.eventType === 'hook_disposed' && e.correlationId === hookId
      );
      expect((disposed as any)?.eventData).toMatchObject({
        forceClaimedBy: { runId: claimer.runId, hookId: claimerHook.hookId },
      });
      return { claimer, claimerHook };
    }

    testJsOnly(
      'force-claim takes an unopened start Hook; the owner opening it later sees HookForceClaimedError',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        await skipUnlessForceClaimSupported(ctx);
        const token = randomToken('start-hook-force');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookLateClaimWorkflow'),
          [token, gate],
          { hook: { token } }
        );
        const { claimer, claimerHook } = await forceClaimUnopenedStartHook(
          owner,
          token,
          gate
        );

        // The owner now opens its start Hook: the await rejects, without a
        // divergence, and the run completes.
        await resumeHook(gate, { release: true });
        expect(await owner.returnValue).toEqual({
          role: 'force_claimed',
          claimedByRunId: claimer.runId,
        });
        expect(await owner.status).toBe('completed');

        await resumeHook(claimerHook, { message: 'to-claimer' });
        expect(await claimer.returnValue).toEqual({
          role: 'claimer',
          conflict: null,
          received: 'to-claimer',
        });
      }
    );

    testJsOnly(
      'force-claim takes the start Hook of a run that never opens it; that run completes normally',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        await skipUnlessForceClaimSupported(ctx);
        const token = randomToken('start-hook-force-unclaimed');
        const gate = `${token}-gate`;

        const owner = await startHooked(
          await e2e('startHookUnclaimedWorkflow'),
          [gate, 'unbothered'],
          { hook: { token } }
        );
        const { claimer, claimerHook } = await forceClaimUnopenedStartHook(
          owner,
          token,
          gate
        );

        await resumeHook(gate, { release: true });
        expect(await owner.returnValue).toEqual({ value: 'unbothered' });
        expect(await owner.status).toBe('completed');

        await resumeHook(claimerHook, { message: 'to-claimer' });
        expect(await claimer.returnValue).toEqual({
          role: 'claimer',
          conflict: null,
          received: 'to-claimer',
        });
      }
    );

    test(
      'awaitStartHookedChildWorkflow - a parent awaits a start-Hooked child on the child-run completion hook',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessStartHookSupported(ctx);
        const token = randomToken('start-hooked-child');
        const value = 21;
        const run = await start(await e2e('awaitStartHookedChildWorkflow'), [
          token,
          value,
        ]);
        trackRun(run);

        // The parent writes its safety-net sleep only once its completion
        // hook is registered and its first status read found the child still
        // running (the child waits on its start Hook). The child can then only
        // be answered by its resume of that hook.
        await waitForRunEvents(
          run.runId,
          (e) => e.eventType === 'wait_created',
          {
            timeoutMs: 60_000,
            description: "the parent's safety-net sleep",
          }
        );
        await resumeHook(token, {});

        const returnValue = await run.returnValue;
        expect(returnValue.childResult).toBe(value * 2);
        trackRun(getRun(returnValue.childRunId));

        const events = await allEvents(run.runId);
        const hooks = completionHooks(events, run.runId);
        expect(hooks, 'one completion hook was registered').toHaveLength(1);
        expect(
          events.some(
            (e) =>
              e.eventType === 'hook_received' &&
              e.correlationId === hooks[0].correlationId
          ),
          'the child resumed the completion hook'
        ).toBe(true);
      }
    );
  });

  test(
    'hookSignalOwnerWorkflow - duplicate forwards its payload to the owner via resumeHook',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);

      const run1 = await start(await e2e('hookSignalOwnerWorkflow'), [
        token,
        'owner-input',
      ]);
      await waitForHook(token, { runId: run1.runId });

      // The duplicate forwards its own input into the owner's hook
      // instead of doing the work itself.
      const run2 = await start(await e2e('hookSignalOwnerWorkflow'), [
        token,
        'forwarded-from-duplicate',
      ]);

      const run2Result = await run2.returnValue;
      expect(run2Result).toEqual({
        role: 'duplicate',
        forwardedTo: run1.runId,
      });

      // The owner receives the duplicate's payload and completes with it.
      const run1Result = await run1.returnValue;
      expect(run1Result).toEqual({
        role: 'owner',
        received: 'forwarded-from-duplicate',
      });
    }
  );

  test(
    'hookSupersedeOwnerWorkflow - duplicate cancels the owner and claims the released token',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);

      // The first run claims the token and waits for a payload.
      const run1 = await start(await e2e('hookSupersedeOwnerWorkflow'), [
        token,
      ]);
      await waitForHook(token, { runId: run1.runId });

      // Newest-wins: the second run cancels the owner and claims the token.
      const run2 = await start(await e2e('hookSupersedeOwnerWorkflow'), [
        token,
      ]);
      const run2Hook = await waitForHook(token, {
        runId: run2.runId,
        timeoutMs: 60_000,
      });

      // The superseded owner ends up cancelled — assert via both the
      // rejected returnValue (also prevents an unhandled rejection from
      // leaking out of this test) and the inspected run status.
      const run1Error = await run1.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunCancelledError.is(run1Error)).toBe(true);
      const { json: run1Data } = await cliInspectJson(`runs ${run1.runId}`);
      expect(run1Data.status).toBe('cancelled');

      // The new owner receives payloads on the reclaimed token.
      await resumeHook(run2Hook, { message: 'post-supersede' });
      const run2Result = await run2.returnValue;
      expect(run2Result).toMatchObject({
        role: 'owner',
        received: 'post-supersede',
      });
    }
  );

  describe('createHook({ experimental_force: true })', () => {
    const hookEventsOf = (events: WorkflowEvent[], hookId?: string) =>
      events.filter(
        (e) =>
          e.eventType.startsWith('hook_') &&
          (hookId === undefined || e.correlationId === hookId)
      );

    test(
      'takes the token over: the victim is woken and rejects with HookForceClaimedError, resumes reach the claimer',
      { timeout: 90_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-${Math.random().toString(36).slice(2)}`;

        const victim = await start(await e2e('hookForceClaimVictimWorkflow'), [
          token,
        ]);
        const victimHook = await waitForHook(token, { runId: victim.runId });

        const claimer = await start(
          await e2e('hookForceClaimClaimerWorkflow'),
          [token]
        );
        const claimerHook = await waitForHook(token, {
          runId: claimer.runId,
          timeoutMs: 60_000,
        });
        expect(claimerHook.hookId).not.toBe(victimHook.hookId);
        expect(claimerHook.claimedFrom).toMatchObject({
          runId: victim.runId,
          hookId: victimHook.hookId,
        });

        // The victim completes on its own: the takeover journaled its
        // hook_disposed AND woke it, so its awaiter rejected and it returned.
        // No resume ever reached it.
        const victimResult = await victim.returnValue;
        expect(victimResult).toMatchObject({
          role: 'force_claimed',
          claimedByRunId: claimer.runId,
          claimedByHookId: claimerHook.hookId,
          token,
        });

        // Resumes on the token now reach the claimer.
        await resumeHook(token, { message: 'after-takeover' });
        const claimerResult = await claimer.returnValue;
        expect(claimerResult).toMatchObject({
          role: 'claimer',
          conflict: null,
          received: 'after-takeover',
        });

        // Logs: the victim's holds exactly one hook_disposed naming the
        // claimer and no hook_received; the claimer's holds one hook_created
        // naming the victim, one hook_received, and no hook_conflict.
        const victimEvents = hookEventsOf(await allRunEvents(victim.runId));
        expect(victimEvents.map((e) => e.eventType)).toEqual([
          'hook_created',
          'hook_disposed',
        ]);
        expect((victimEvents[1] as any).eventData).toMatchObject({
          forceClaimedBy: { runId: claimer.runId, hookId: claimerHook.hookId },
        });
        const claimerEvents = hookEventsOf(await allRunEvents(claimer.runId));
        expect(claimerEvents.map((e) => e.eventType)).toEqual([
          'hook_created',
          'hook_received',
        ]);
        expect((claimerEvents[0] as any).eventData).toMatchObject({
          force: true,
          forceClaimedFrom: { runId: victim.runId, hookId: victimHook.hookId },
        });

        const { json: victimData } = await cliInspectJson(
          `runs ${victim.runId}`
        );
        expect(victimData.status).toBe('completed');
        const { json: claimerData } = await cliInspectJson(
          `runs ${claimer.runId}`
        );
        expect(claimerData.status).toBe('completed');
      }
    );

    test(
      'payloads delivered before the takeover stay with the victim; the iterator then throws',
      { timeout: 90_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-iter-${Math.random().toString(36).slice(2)}`;
        const victim = await start(
          await e2e('hookForceClaimIteratingVictimWorkflow'),
          [token]
        );
        const victimHook = await waitForHook(token, { runId: victim.runId });
        await resumeHook(token, { n: 1 });
        await resumeHook(token, { n: 2 });
        await waitForRunEvents(
          victim.runId,
          (e) => e.eventType === 'hook_received',
          { minCount: 2, description: 'both pre-takeover payloads' }
        );

        const claimer = await start(
          await e2e('hookForceClaimCollectorWorkflow'),
          [token, 2]
        );
        await waitForHook(token, { runId: claimer.runId, timeoutMs: 60_000 });

        const victimResult = await victim.returnValue;
        expect(victimResult).toEqual({
          received: [1, 2],
          claimedByRunId: claimer.runId,
        });

        await resumeHook(token, { n: 3 });
        await resumeHook(token, { n: 4 });
        expect(await claimer.returnValue).toEqual({ received: [3, 4] });

        // Nothing landed in the victim after its disposal.
        const victimEvents = hookEventsOf(
          await allRunEvents(victim.runId),
          victimHook.hookId
        ).map((e) => e.eventType);
        expect(victimEvents.indexOf('hook_disposed')).toBe(
          victimEvents.length - 1
        );
        expect(victimEvents.filter((t) => t === 'hook_received')).toHaveLength(
          2
        );
      }
    );

    test(
      'resumes in flight during the takeover are never lost: each lands in exactly one log',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-race-${Math.random().toString(36).slice(2)}`;
        const TOTAL = 24;
        const victim = await start(
          await e2e('hookForceClaimIteratingVictimWorkflow'),
          [token]
        );
        const victimHook = await waitForHook(token, { runId: victim.runId });

        // Fire resumes continuously while the claimer takes the token over.
        // Every resume that resolves succeeded somewhere; the assertion is
        // that "somewhere" is exactly one of the two logs, and that the
        // victim's are all ordered before its disposal.
        const resumes: Promise<unknown>[] = [];
        let claimer: Run<unknown> | undefined;
        for (let n = 1; n <= TOTAL; n++) {
          resumes.push(resumeHook(token, { n }));
          if (n === 6) {
            claimer = await start(
              await e2e('hookForceClaimCollectorWorkflow'),
              [token, TOTAL]
            );
          }
          await sleep(40);
        }
        assert(claimer);
        const settled = await Promise.allSettled(resumes);
        const succeeded = settled.filter(
          (r) => r.status === 'fulfilled'
        ).length;
        // A resume can only fail here as a genuine HookNotFoundError if the
        // token was momentarily unresolvable, which the protocol forbids.
        for (const r of settled) {
          if (r.status === 'rejected') throw r.reason;
        }
        expect(succeeded).toBe(TOTAL);
        await waitForHook(token, { runId: claimer.runId, timeoutMs: 60_000 });

        const victimResult = (await victim.returnValue) as {
          received: number[];
          claimedByRunId: string | null;
        };
        expect(victimResult.claimedByRunId).toBe(claimer.runId);

        // Drain the claimer: it collects TOTAL payloads, but only the ones
        // the victim did not get will arrive, so top it up.
        const claimerHook = await getHookByToken(token);
        const missing = TOTAL - victimResult.received.length;
        // Every resume resolved, so the claimer's log holds exactly the ones
        // the victim did not get — once its writes are listable.
        await waitForRunEvents(
          claimer.runId,
          (e) =>
            e.eventType === 'hook_received' &&
            e.correlationId === claimerHook.hookId,
          { minCount: missing, description: 'redirected deliveries' }
        );
        const claimerEventsSoFar = hookEventsOf(
          await allRunEvents(claimer.runId),
          claimerHook.hookId
        ).filter((e) => e.eventType === 'hook_received').length;
        expect(claimerEventsSoFar).toBe(missing);
        for (let i = 0; i < TOTAL - missing; i++) {
          await resumeHook(token, { n: 1000 + i });
        }
        const claimerResult = (await claimer.returnValue) as {
          received: number[];
        };
        const original = claimerResult.received.filter((n) => n < 1000);
        const union = [...victimResult.received, ...original].sort(
          (a, b) => a - b
        );
        expect(union).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1));
        // Victim log: every hook_received before its hook_disposed.
        const victimTypes = hookEventsOf(
          await allRunEvents(victim.runId),
          victimHook.hookId
        ).map((e) => e.eventType);
        expect(victimTypes.lastIndexOf('hook_received')).toBeLessThan(
          victimTypes.indexOf('hook_disposed')
        );
      }
    );

    test(
      'a chain of takeovers: each victim ends with HookForceClaimedError, deliveries follow the current owner',
      { timeout: 120_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-chain-${Math.random().toString(36).slice(2)}`;
        const a = await start(await e2e('hookForceClaimVictimWorkflow'), [
          token,
        ]);
        await waitForHook(token, { runId: a.runId });
        const b = await start(await e2e('hookForceClaimVictimWorkflowForced'), [
          token,
        ]);
        await waitForHook(token, { runId: b.runId, timeoutMs: 60_000 });
        expect(await a.returnValue).toMatchObject({
          role: 'force_claimed',
          claimedByRunId: b.runId,
        });
        const c = await start(await e2e('hookForceClaimClaimerWorkflow'), [
          token,
        ]);
        await waitForHook(token, { runId: c.runId, timeoutMs: 60_000 });
        expect(await b.returnValue).toMatchObject({
          role: 'force_claimed',
          claimedByRunId: c.runId,
        });
        await resumeHook(token, { message: 'to-c' });
        expect(await c.returnValue).toMatchObject({
          role: 'claimer',
          received: 'to-c',
        });
      }
    );

    test(
      'takes a retained token from a finished run without touching its log',
      { timeout: 90_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-retained-${Math.random().toString(36).slice(2)}`;
        const victim = await start(
          await e2e('hookForceClaimRetainedVictimWorkflow'),
          [token]
        );
        await waitForHook(token, { runId: victim.runId });
        await resumeHook(token, { message: 'done' });
        expect(await victim.returnValue).toEqual({ received: 'done' });
        // `returnValue` can resolve a moment before the terminal row is
        // listable; baseline the log only once it holds `run_completed`.
        await waitForRunEvents(
          victim.runId,
          (e) => e.eventType === 'run_completed',
          { description: 'run_completed' }
        );
        const victimEventsBeforeAll = await allRunEvents(victim.runId);
        // The finished run still holds the token (minRetention).
        expect((await getHookByToken(token)).runId).toBe(victim.runId);

        const claimer = await start(
          await e2e('hookForceClaimClaimerWorkflow'),
          [token]
        );
        const claimerHook = await waitForHook(token, {
          runId: claimer.runId,
          timeoutMs: 60_000,
        });
        expect(claimerHook.claimedFrom?.runId).toBe(victim.runId);
        // A finished victim gets no wake target from the local and postgres
        // Worlds (nothing for it to read; an invoke of a completed run only
        // races its own terminal write). Not asserted here: the deployed
        // Vercel World gains the same behaviour in a later backend release, and
        // until that is live it still hands
        // the target back — harmlessly, as the server refuses a second
        // terminal write.
        await resumeHook(token, { message: 'after' });
        expect(await claimer.returnValue).toMatchObject({ received: 'after' });
        // The takeover journaled nothing in the finished run's log: its hook
        // events are exactly what they were. (Compared on hook events rather
        // than the whole log: on a slow dev server two concurrent invocations
        // of a finishing run can both write `run_completed` on the local
        // World, which is unrelated to the takeover and asserted elsewhere.)
        expect(
          hookEventsOf(await allRunEvents(victim.runId)).map((e) => e.eventId)
        ).toEqual(hookEventsOf(victimEventsBeforeAll).map((e) => e.eventId));
      }
    );

    test(
      'a run can take over its own earlier hook',
      { timeout: 90_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        const token = `force-self-${Math.random().toString(36).slice(2)}`;
        const run = await start(await e2e('hookForceClaimOwnHookWorkflow'), [
          token,
        ]);
        // Both hooks belong to this run, so wait for the token to name the
        // second one — the one that records where it took the token from.
        let hook = await waitForHook(token, { runId: run.runId });
        const deadline = Date.now() + 30_000;
        while (!hook.claimedFrom && Date.now() < deadline) {
          await sleep(250);
          hook = await getHookByToken(token);
        }
        expect(hook.claimedFrom?.runId).toBe(run.runId);
        await resumeHook(token, { message: 'second' });
        expect(await run.returnValue).toEqual({
          first: { ok: false, claimedByRunId: run.runId },
          second: 'second',
        });
        const events = hookEventsOf(await allRunEvents(run.runId)).map(
          (e) => e.eventType
        );
        expect(events.filter((t) => t === 'hook_conflict')).toEqual([]);
        expect(events.filter((t) => t === 'hook_created')).toHaveLength(2);
      }
    );

    test(
      'declines to take a token from a run whose runtime predates involuntary disposal: the claimer gets an ordinary HookConflictError',
      { timeout: 90_000 },
      async (ctx) => {
        await skipUnlessForceClaimSupported(ctx);
        // The victim has to be a run below the force-claim spec version,
        // executed by this deployment. Lanes that run at spec 9 skip it,
        // since their point is the spec 9 runtime; the spec 8 lanes run it,
        // and the refusal is also covered by the backend's tests.
        if (
          (await getWorld()).specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR
        ) {
          ctx.skip();
          return;
        }
        const token = `force-legacy-${Math.random().toString(36).slice(2)}`;
        // A run stamped one spec version below the one that understands
        // `hook_disposed{forceClaimedBy}`. Its runtime here is the current
        // one, and the World decides from the persisted version.
        const victim = await start(
          await e2e('hookForceClaimVictimWorkflow'),
          [token],
          { specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM - 1 }
        );
        const victimHook = await waitForHook(token, { runId: victim.runId });

        // A World may raise a run to the version its executor attests on
        // `run_started` (world-vercel does, see `executorSpecVersion`), and
        // the victim's executor is this runtime. There the stamp above never
        // survives to the forced creation: the victim really does read the
        // disposal, so the correct answer is the takeover, not a refusal. A
        // runtime that predates the disposal attests nothing and stays below,
        // which this lane cannot produce; the refusal is covered by the
        // backend's own tests and by the lanes whose World keeps the stamp.
        const victimRow = await (await getWorld()).runs.get(victim.runId);
        if (
          (victimRow.specVersion ?? 0) >= SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM
        ) {
          const claimer = await start(
            await e2e('hookForceClaimClaimerWorkflow'),
            [token]
          );
          const claimerHook = await waitForHook(token, {
            runId: claimer.runId,
            timeoutMs: 60_000,
          });
          expect(claimerHook.claimedFrom).toMatchObject({
            runId: victim.runId,
            hookId: victimHook.hookId,
          });
          expect(await victim.returnValue).toMatchObject({
            role: 'force_claimed',
            claimedByRunId: claimer.runId,
          });
          await resumeHook(token, { message: 'raised' });
          expect(await claimer.returnValue).toMatchObject({
            role: 'claimer',
            received: 'raised',
          });
          return;
        }

        const claimer = await start(
          await e2e('hookForceClaimTolerantClaimerWorkflow'),
          [token]
        );
        expect(await claimer.returnValue).toEqual({
          role: 'refused',
          conflictingRunId: victim.runId,
        });
        const claimerEvents = await allRunEvents(claimer.runId);
        const conflict = claimerEvents.find(
          (e) => e.eventType === 'hook_conflict'
        );
        expect(conflict?.eventData).toMatchObject({
          token,
          conflictingRunId: victim.runId,
          forceRefusedReason: 'victim-spec-version',
        });

        // The victim was left exactly as it was, and still owns the token.
        expect(hookEventsOf(await allRunEvents(victim.runId))).toHaveLength(1);
        const stillOwner = await getHookByToken(token);
        expect(stillOwner.hookId).toBe(victimHook.hookId);
        await resumeHook(token, { message: 'still mine' });
        expect(await victim.returnValue).toMatchObject({
          role: 'owner',
          received: 'still mine',
        });
      }
    );

    test('a forced create on an unowned token is an ordinary hook', async () => {
      const token = `force-free-${Math.random().toString(36).slice(2)}`;
      const run = await start(await e2e('hookForceClaimClaimerWorkflow'), [
        token,
      ]);
      const hook = await waitForHook(token, { runId: run.runId });
      expect(hook.claimedFrom).toBeUndefined();
      await resumeHook(token, { message: 'plain' });
      expect(await run.returnValue).toMatchObject({
        role: 'claimer',
        conflict: null,
        received: 'plain',
      });
    });
  });

  test(
    'resume-or-start route pattern - resumeHook retried after start() reaches the new run',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);

      // No active run yet: the resume half fails with HookNotFoundError.
      await expect(
        resumeHook(token, { message: 'too-early' })
      ).rejects.toSatisfy((e: unknown) => HookNotFoundError.is(e));

      // Start the workflow, then retry the resume until the run registers
      // its deterministic hook — the documented route-side pattern.
      const run = await start(await e2e('hookSignalOwnerWorkflow'), [
        token,
        'unused-owner-input',
      ]);

      const deadline = Date.now() + 30_000;
      let resumed: Awaited<ReturnType<typeof resumeHook>> | undefined;
      while (Date.now() < deadline) {
        try {
          resumed = await resumeHook(token, { message: 'delivered' });
          break;
        } catch (error) {
          if (!HookNotFoundError.is(error)) throw error;
          await sleep(250);
        }
      }
      expect(
        resumed,
        'resume retry should reach the started run'
      ).toBeDefined();

      // The resume reached the run this request started (no concurrent
      // racer in this test), and the payload was not dropped.
      expect(resumed?.runId).toBe(run.runId);
      const result = await run.returnValue;
      expect(result).toEqual({
        role: 'owner',
        received: 'delivered',
      });
    }
  );

  test(
    'hookDisposeTestWorkflow - hook token reuse after explicit disposal while workflow still running',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const customData = Math.random().toString(36).slice(2);
      const waitForHookDisposal = async () => {
        const timeoutAt = Date.now() + 20_000;
        while (Date.now() < timeoutAt) {
          try {
            await getHookByToken(token);
          } catch (error) {
            if (HookNotFoundError.is(error)) {
              return;
            }
            throw error;
          }
          await sleep(1_000);
        }
        throw new Error(`Timed out waiting for hook ${token} to be disposed`);
      };

      // Start first workflow - it will create a hook, receive one payload, then dispose and sleep
      const run1 = await start(await e2e('hookDisposeTestWorkflow'), [
        token,
        customData,
      ]);

      // Wait until run1 has registered the hook.
      let hook = await waitForHook(token, { runId: run1.runId });
      expect(hook.runId).toBe(run1.runId);

      // Send payload to first workflow - this will trigger it to dispose the hook
      await resumeHook(hook, {
        message: 'first-payload',
        customData: ((await hook.metadata) as any)?.customData,
      });

      // Wait for workflow 1 to release the token before starting workflow 2.
      // The workflow sleeps for 5s after disposal, so the run should still be active.
      await waitForHookDisposal();

      // Now start workflow 2 with the SAME token while workflow 1 is still running
      // This should succeed because workflow 1 disposed its hook
      const run2 = await start(await e2e('hookDisposeTestWorkflow'), [
        token,
        customData,
      ]);

      // Wait until the hook is re-registered for run2 (the runId filter
      // skips any stale lookup that still resolves to run1's hook).
      hook = await waitForHook(token, { runId: run2.runId });
      expect(hook.runId).toBe(run2.runId);

      // Send payload to workflow 2
      await resumeHook(hook, {
        message: 'second-payload',
        customData: ((await hook.metadata) as any)?.customData,
      });

      // Wait for both workflows to complete
      const [run1Result, run2Result] = await Promise.all([
        run1.returnValue,
        run2.returnValue,
      ]);

      // Verify workflow 1 completed with its payload
      expect(run1Result).toMatchObject({
        message: 'first-payload',
        customData,
        disposed: true,
        hookDisposeTestData: 'workflow_completed',
      });

      // Verify workflow 2 completed with its payload
      expect(run2Result).toMatchObject({
        message: 'second-payload',
        customData,
        disposed: true,
        hookDisposeTestData: 'workflow_completed',
      });

      // Verify both runs completed successfully
      const { json: run1Data } = await cliInspectJson(`runs ${run1.runId}`);
      expect(run1Data.status).toBe('completed');

      const { json: run2Data } = await cliInspectJson(`runs ${run2.runId}`);
      expect(run2Data.status).toBe('completed');
    }
  );

  // Regression test for #2777: recreating a hook with the same token after
  // dispose() within a single run must not conflict with the run's own
  // disposed hook.
  test(
    'hookTokenReuseLoopWorkflow - same run recreates a hook with the same token after dispose()',
    { timeout: 90_000 },
    async () => {
      const token = Math.random().toString(36).slice(2);
      const rounds = 3;

      const run = await start(await e2e('hookTokenReuseLoopWorkflow'), [
        token,
        rounds,
      ]);

      let previousHookId: string | undefined;
      for (let round = 0; round < rounds; round++) {
        const hook = await waitForHook(token, {
          runId: run.runId,
          excludeHookId: previousHookId,
        });
        previousHookId = hook.hookId;
        await resumeHook(hook, { message: `round-${round}` });
      }

      const result = await run.returnValue;
      expect(result).toEqual({
        received: ['round-0', 'round-1', 'round-2'],
        conflictRound: null,
      });

      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('completed');
    }
  );

  testJsOnly(
    'stepFunctionPassingWorkflow - step function references can be passed as arguments (without closure vars)',
    { timeout: 60_000 },
    async () => {
      // This workflow passes a step function reference to another step
      // The receiving step calls the passed function and returns the result
      const run = await start(await e2e('stepFunctionPassingWorkflow'), []);
      const returnValue = await run.returnValue;

      // doubleNumber(10) = 20, then multiply by 2 = 40
      expect(returnValue).toBe(40);

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe(40);

      // Verify that exactly 2 steps were executed:
      // 1. stepWithStepFunctionArg(doubleNumber)
      //   (doubleNumber(10) is run inside the stepWithStepFunctionArg step)
      const eventsData = await readUntil(
        // Only `eventType` is read, so skip the payloads on every poll.
        () => allEvents(run.runId, { resolveData: 'none' }),
        (events) => events.some((event) => event.eventType === 'step_completed')
      );
      const stepCompletedEvents = eventsData.filter(
        (event) => event.eventType === 'step_completed'
      );
      expect(stepCompletedEvents).toHaveLength(1);
    }
  );

  testJsOnly(
    'stepFunctionWithClosureWorkflow - step function with closure variables passed as argument',
    { timeout: 60_000 },
    async () => {
      // This workflow creates a nested step function with closure variables,
      // then passes it to another step which invokes it.
      // The closure variables should be serialized and preserved across the call.
      const run = await start(await e2e('stepFunctionWithClosureWorkflow'), []);
      const returnValue = await run.returnValue;

      // Expected: "Wrapped: Result: 21"
      // - calculate(7) uses closure vars: prefix="Result: ", multiplier=3
      // - 7 * 3 = 21, prefixed with "Result: " = "Result: 21"
      // - stepThatCallsStepFn wraps it: "Wrapped: Result: 21"
      expect(returnValue).toBe('Wrapped: Result: 21');

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe('Wrapped: Result: 21');
    }
  );

  testJsOnly(
    'closureVariableWorkflow - nested step functions with closure variables',
    { timeout: 60_000 },
    async () => {
      // This workflow uses a nested step function that references closure variables
      // from the parent workflow scope (multiplier, prefix, baseValue)
      const run = await start(await e2e('closureVariableWorkflow'), [7]);
      const returnValue = await run.returnValue;

      // Expected: baseValue (7) * multiplier (3) = 21, prefixed with "Result: "
      expect(returnValue).toBe('Result: 21');
    }
  );

  test(
    'spawnWorkflowFromStepWorkflow - spawning a child workflow using start() inside a step',
    { timeout: 120_000 },
    async () => {
      // This workflow spawns another workflow using start() inside a step function
      // This is the recommended pattern for spawning workflows from within workflows
      const inputValue = 42;
      const run = await start(await e2e('spawnWorkflowFromStepWorkflow'), [
        inputValue,
      ]);
      const returnValue = await run.returnValue;

      // Verify the parent workflow completed
      expect(returnValue).toHaveProperty('parentInput');
      expect(returnValue.parentInput).toBe(inputValue);

      // Verify the child workflow was spawned
      expect(returnValue).toHaveProperty('childRunId');
      expect(typeof returnValue.childRunId).toBe('string');
      expect(returnValue.childRunId.startsWith('wrun_')).toBe(true);

      // Verify the child workflow completed and returned the expected result
      expect(returnValue).toHaveProperty('childResult');
      expect(returnValue.childResult).toEqual({
        childResult: inputValue * 2, // doubleValue(42) = 84
        originalValue: inputValue,
      });

      // Verify both runs completed successfully via CLI
      const { json: parentRunData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(parentRunData.status).toBe('completed');

      const { json: childRunData } = await cliInspectJson(
        `runs ${returnValue.childRunId} --withData`
      );
      expect(childRunData.status).toBe('completed');
      expect(childRunData.output).toEqual({
        childResult: inputValue * 2,
        originalValue: inputValue,
      });
    }
  );

  testJsOnly(
    'runClassSerializationWorkflow - Run instances serialize across workflow/step boundaries',
    { timeout: 120_000 },
    async () => {
      const inputValue = 21;
      const run = await start(await e2e('runClassSerializationWorkflow'), [
        inputValue,
      ]);
      const returnValue = await run.returnValue;

      expect(returnValue).toHaveProperty('isRunInWorkflow', true);
      expect(returnValue).toHaveProperty('childRunId');
      expect(returnValue).toHaveProperty('runIdFromStep');
      expect(returnValue).toHaveProperty('childResult');

      expect(typeof returnValue.childRunId).toBe('string');
      expect(returnValue.childRunId.startsWith('wrun_')).toBe(true);
      expect(returnValue.runIdFromStep).toBe(returnValue.childRunId);
      expect(returnValue.childResult).toEqual({
        childResult: inputValue * 2,
        originalValue: inputValue,
      });

      const { json: parentRunData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(parentRunData.status).toBe('completed');

      const { json: childRunData } = await cliInspectJson(
        `runs ${returnValue.childRunId} --withData`
      );
      expect(childRunData.status).toBe('completed');
      expect(childRunData.output).toEqual({
        childResult: inputValue * 2,
        originalValue: inputValue,
      });
    }
  );

  test(
    'startFromWorkflow - calling start() directly inside a workflow function with hook communication',
    { timeout: 120_000 },
    async () => {
      const inputValue = 42;
      const run = await start(await e2e('startFromWorkflow'), [inputValue]);
      trackRun(run);
      const returnValue = await run.returnValue;

      expect(returnValue.parentInput).toBe(inputValue);
      expect(typeof returnValue.childRunId).toBe('string');
      expect(returnValue.childRunId.startsWith('wrun_')).toBe(true);
      expect(returnValue.signalFromChild.processed).toBe(inputValue * 3);

      // Verify child workflow also completed independently
      const childRun = getRun(returnValue.childRunId);
      trackRun(childRun);
      const childResult = await childRun.returnValue;
      expect(childResult.processed).toBe(inputValue * 3);
    }
  );

  test(
    'fibonacciWorkflow - recursive workflow composition via start()',
    { timeout: 180_000 },
    async () => {
      // fib(5) = 5, spawns a tree of 15 runs (~14 concurrent parent polls at
      // peak). fib(6)'s 25-run tree proved enough to saturate the scheduler
      // past this test's budget under a concurrent suite (#2083); depth 4
      // still exercises recursive start() composition with parallel children
      // at every level, which is the subject here — the tree size is not.
      const run = await start(await e2e('fibonacciWorkflow'), [5]);
      trackRun(run);
      const returnValue = await run.returnValue;
      expect(returnValue).toBe(5);
    }
  );

  test.each([
    { fail: false, expected: { childResult: 42 } },
    {
      fail: true,
      expected: {
        childError: 'WorkflowRunFailedError',
        childErrorCause: 'slow child failed for 21',
      },
    },
  ])(
    'awaitChildReturnValueWorkflow - parent waits on the child-run completion hook (fail: $fail)',
    { timeout: 120_000 },
    async ({ fail, expected }) => {
      const run = await start(await e2e('awaitChildReturnValueWorkflow'), [
        21,
        fail,
      ]);
      trackRun(run);
      const returnValue = await run.returnValue;
      expect(returnValue).toMatchObject(expected);
      expect(returnValue.childRunId).toMatch(/^wrun_/);
      trackRun(getRun(returnValue.childRunId));

      // The parent registered its system hook, and the child resumed it:
      // the parent waited on the hook, not on a polling step.
      const events = await allEvents(run.runId);
      const hooks = completionHooks(events, run.runId);
      expect(hooks, 'one completion hook was registered').toHaveLength(1);
      expect(
        (hooks[0].eventData as { isSystem?: boolean } | undefined)?.isSystem,
        'the completion hook is a system hook'
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.eventType === 'hook_received' &&
            e.correlationId === hooks[0].correlationId
        ),
        'the child resumed the completion hook'
      ).toBe(true);
    }
  );

  test(
    "awaitChildrenFanOutWorkflow - every child resumes the parent's one completion hook",
    { timeout: 120_000 },
    async () => {
      const values = [1, 2, 3, 4];
      const tokenPrefix = `fanout-${Math.random().toString(36).slice(2)}`;
      const run = await start(await e2e('awaitChildrenFanOutWorkflow'), [
        values,
        tokenPrefix,
      ]);
      trackRun(run);

      // The parent writes its safety-net sleep only once its completion hook
      // is registered and its first status read of the children returned.
      // The children are still gated then, so each one can only be answered
      // by its resume of the hook. A child that finished earlier would resume
      // a hook nobody registered yet (a no-op) and be answered by the read.
      await waitForRunEvents(run.runId, (e) => e.eventType === 'wait_created', {
        timeoutMs: 60_000,
        description: "the parent's safety-net sleep",
      });
      for (const [i] of values.entries()) {
        const token = `${tokenPrefix}:${i}`;
        await resumeHook(await waitForHook(token), {});
      }

      const returnValue = await run.returnValue;
      expect(returnValue.results).toEqual(values.map((v) => v * 2));
      for (const childRunId of returnValue.childRunIds) {
        trackRun(getRun(childRunId));
      }

      const events = await allEvents(run.runId);
      const hooks = completionHooks(events, run.runId);
      expect(hooks, 'one hook for all the children').toHaveLength(1);
      const received = events.filter(
        (e) =>
          e.eventType === 'hook_received' &&
          e.correlationId === hooks[0].correlationId
      );
      expect(received).toHaveLength(values.length);
    }
  );

  // This test requires direct HTTP access and works when running locally.
  // For production use on Vercel with Deployment Protection enabled, use the
  // queue-based `healthCheck(world, options)` function instead, which
  // bypasses protection by sending messages through the Queue infrastructure.
  test.skipIf(!isLocalDeployment())(
    'health check endpoint (HTTP) - workflow endpoint responds to __health query parameter',
    { timeout: 30_000 },
    async () => {
      // NOTE: This tests the HTTP-based health check using the `?__health` query parameter.
      // This approach requires direct HTTP access and works when running locally (for port detection)
      //
      // For production use on Vercel with Deployment Protection enabled, use the
      // queue-based `healthCheck(world, options)` function instead, which
      // bypasses protection by sending messages through the Queue infrastructure.

      // Test the flow endpoint health check (V2: combined handler for both workflow + step)
      const flowRes = await fetchWithTrustedSources(
        createWorkflowUrl(deploymentUrl, { type: 'health' }),
        { method: 'POST' }
      );
      expect(flowRes.status).toBe(200);
      expect(flowRes.headers.get('Content-Type')).toBe('application/json');
      const { workflowCoreVersion, nodeVersion, ...flowBody } =
        await flowRes.json();
      // Advertised by a JavaScript app on Node.js (so cross-deployment writers
      // know whether it decodes zstd); absent on Bun, Deno, and other SDKs.
      expect(nodeVersion === undefined || typeof nodeVersion === 'string').toBe(
        true
      );
      expect(flowBody).toEqual({
        healthy: true,
        endpoint: '/.well-known/workflow/v1/flow',
        // specVersion comes from the World's declared specVersion (e.g. 3
        // for world-vercel) or falls back to SPEC_VERSION_CURRENT (2).
        specVersion: expect.any(Number),
      });
      // A JavaScript app is built from the same `@workflow/core` as this driver,
      // so advertising an older spec version than the library it ships with is a
      // regression. A second implementation's spec version is its own: it reports
      // what it *writes*, so the only portable claim is that it is a real version.
      if (isJsApp()) {
        expect(flowBody.specVersion).toBeGreaterThanOrEqual(
          SPEC_VERSION_CURRENT
        );
        // See comments in the next test about workflowCoreVersion
        expect(typeof workflowCoreVersion).toBe('string');
      } else {
        expect(flowBody.specVersion).toBeGreaterThanOrEqual(1);
      }
      // V2: no separate step endpoint — combined into the flow handler.
    }
  );

  test(
    'health check (queue-based) - workflow endpoint responds to health check messages',
    { timeout: 60_000 },
    async () => {
      // Tests the queue-based health check using healthCheck() directly.
      // This bypasses Vercel Deployment Protection by sending messages
      // through the Queue infrastructure rather than direct HTTP.
      const world = await getWorld();

      // Test workflow endpoint health check (V2: combined handler)
      const workflowResult = await healthCheck(world, {
        timeout: 30000,
      });
      expect(workflowResult.healthy).toBe(true);
      // A JavaScript app advertises its `@workflow/core` version so
      // callers can derive capability metadata (see `getRunCapabilities`
      // in `capabilities.ts`).
      // An SDK in another language has no such package, and the field is
      // not advertised; cross-language capability detection should not
      // be built on top of emulated `@workflow/core` version, thus needs
      // further design and evolution.
      if (isJsApp()) {
        expect(typeof workflowResult.workflowCoreVersion).toBe('string');
      }
    }
  );

  test(
    'health check (CLI) - workflow health command reports healthy endpoints',
    { timeout: 60_000 },
    async () => {
      // NOTE: This tests the `workflow health` CLI command which uses the
      // queue-based health check under the hood. The CLI provides a convenient
      // way to check endpoint health from the command line.

      const result = await cliHealthJson({
        timeout: 30000,
      });
      expect(result.json.allHealthy).toBe(true);
      expect(result.json.results).toHaveLength(1);
      const workflowResult = result.json.results[0];
      expect(workflowResult.endpoint).toBe('workflow');
      expect(workflowResult.healthy).toBe(true);
      expect(workflowResult.latencyMs).toBeGreaterThan(0);
    }
  );

  testJsOnly(
    'pathsAliasWorkflow - TypeScript path aliases resolve correctly',
    { timeout: 60_000 },
    async () => {
      // This workflow uses a step that calls a helper function imported via @repo/* path alias
      // which resolves to a file outside the workbench directory (../../lib/steps/paths-alias-test.ts)
      const run = await start(await e2e('pathsAliasWorkflow'), []);
      const returnValue = await run.returnValue;

      // The step should return the helper's identifier string
      expect(returnValue).toBe('pathsAliasHelper');

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe('pathsAliasHelper');
    }
  );

  // ==================== STATIC METHOD STEP/WORKFLOW TESTS ====================
  // Tests for static methods on classes with "use step" and "use workflow" directives.

  testJsOnly(
    'Calculator.calculate - static workflow method using static step methods from another class',
    { timeout: 60_000 },
    async () => {
      // Calculator.calculate(5, 3) should:
      // 1. MathService.add(5, 3) = 8
      // 2. MathService.multiply(8, 2) = 16
      const run = await start(await e2e('Calculator.calculate'), [5, 3]);

      const returnValue = await run.returnValue;

      expect(returnValue).toBe(16);

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe(16);
    }
  );

  testJsOnly(
    'AllInOneService.processNumber - static workflow method using sibling static step methods',
    { timeout: 60_000 },
    async () => {
      // AllInOneService.processNumber(10) should:
      // 1. AllInOneService.double(10) = 20
      // 2. AllInOneService.triple(10) = 30
      // 3. return 20 + 30 = 50
      const run = await start(await e2e('AllInOneService.processNumber'), [10]);

      const returnValue = await run.returnValue;

      expect(returnValue).toBe(50);

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe(50);
    }
  );

  testJsOnly(
    'ChainableService.processWithThis - static step methods using `this` to reference the class',
    { timeout: 60_000 },
    async () => {
      // ChainableService.processWithThis(5) should:
      // - ChainableService.multiplyByClassValue(5) uses `this.multiplier` (10) -> 5 * 10 = 50
      // - ChainableService.doubleAndMultiply(5) uses `this.multiplier` (10) -> 5 * 2 * 10 = 100
      // - sum = 50 + 100 = 150
      const run = await start(
        await e2e('ChainableService.processWithThis'),
        [5]
      );

      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        multiplied: 50, // 5 * 10
        doubledAndMultiplied: 100, // 5 * 2 * 10
        sum: 150, // 50 + 100
      });

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toEqual({
        multiplied: 50,
        doubledAndMultiplied: 100,
        sum: 150,
      });
    }
  );

  testJsOnly(
    'thisSerializationWorkflow - step function invoked with .call() and .apply()',
    { timeout: 60_000 },
    async () => {
      // thisSerializationWorkflow(10) should:
      // 1. multiplyByFactor.call({ factor: 2 }, 10) = 20
      // 2. multiplyByFactor.apply({ factor: 3 }, [20]) = 60
      // 3. multiplyByFactor.call({ factor: 5 }, 60) = 300
      // Total: 10 * 2 * 3 * 5 = 300
      const run = await start(await e2e('thisSerializationWorkflow'), [10]);
      const returnValue = await run.returnValue;

      expect(returnValue).toBe(300);

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toBe(300);
    }
  );

  testJsOnly(
    'customSerializationWorkflow - custom class serialization with WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE',
    { timeout: 60_000 },
    async () => {
      // This workflow tests custom serialization of user-defined class instances.
      // The Point class uses WORKFLOW_SERIALIZE and WORKFLOW_DESERIALIZE symbols
      // to define how instances are serialized/deserialized across workflow/step boundaries.
      //
      // customSerializationWorkflow(3, 4) should:
      // 1. Create Point(3, 4)
      // 2. transformPoint(point, 2) -> Point(6, 8)
      // 3. transformPoint(scaled, 3) -> Point(18, 24)
      // 4. sumPoints([Point(1,2), Point(3,4), Point(5,6)]) -> Point(9, 12)
      const run = await start(await e2e('customSerializationWorkflow'), [3, 4]);
      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        original: { x: 3, y: 4 },
        scaled: { x: 6, y: 8 }, // 3*2, 4*2
        scaledAgain: { x: 18, y: 24 }, // 6*3, 8*3
        sum: { x: 9, y: 12 }, // 1+3+5, 2+4+6
      });

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toEqual({
        original: { x: 3, y: 4 },
        scaled: { x: 6, y: 8 },
        scaledAgain: { x: 18, y: 24 },
        sum: { x: 9, y: 12 },
      });
    }
  );

  testJsOnly(
    'instanceMethodStepWorkflow - instance methods with "use step" directive',
    { timeout: 60_000 },
    async () => {
      // This workflow tests instance methods marked with "use step".
      // The Counter class has custom serialization so the `this` context
      // (the Counter instance) can be serialized across the workflow/step boundary.
      //
      // instanceMethodStepWorkflow(5) should:
      // 1. Create Counter(5)
      // 2. counter.add(10) -> 5 + 10 = 15
      // 3. counter.multiply(3) -> 5 * 3 = 15
      // 4. counter.describe('test counter') -> { label: 'test counter', value: 5 }
      // 5. Create Counter(100), call counter2.add(50) -> 100 + 50 = 150
      // 6. counter.makeAdder(7).add(2) -> 5 + 2 + 7 = 14   (lexical `this`,
      //    direct invocation — `bind(this)` carries `thisVal` to the queue)
      // 7. invokeAdderFromStep(counter.makeAdder(7).add, 3) -> 5 + 3 + 7 = 15
      //    (lexical `this` round-tripped through step-arg serialization —
      //     the reducer captures `__boundThis`, the reviver re-binds)
      const run = await start(await e2e('instanceMethodStepWorkflow'), [5]);
      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        initialValue: 5,
        added: 15, // 5 + 10
        multiplied: 15, // 5 * 3
        description: { label: 'test counter', value: 5 },
        added2: 150, // 100 + 50
        adderResult: 14, // 5 + 2 + 7 (lexical `this` capture)
        adderViaStep: 15, // 5 + 3 + 7 (lexical `this` survives serialization)
      });

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toEqual({
        initialValue: 5,
        added: 15,
        multiplied: 15,
        description: { label: 'test counter', value: 5 },
        added2: 150,
        adderResult: 14,
        adderViaStep: 15,
      });

      // Verify the steps were executed:
      // - 4 Counter instance method steps (add, multiply, describe, add)
      // - 2 lexical-`this` arrow steps from `makeAdder` (direct + via-step)
      // - 1 invokeAdderFromStep wrapper (which itself triggers another
      //   makeAdder arrow step inside it)
      const steps = await readUntil(
        () => stepsOf(run.runId),
        (steps) => {
          const byName = (needle: string) =>
            steps.filter((s) => s.stepName.includes(needle));
          const counter = steps.filter(
            (s) =>
              s.stepName.includes('Counter#add') ||
              s.stepName.includes('Counter#multiply') ||
              s.stepName.includes('Counter#describe')
          );
          return (
            counter.length === 4 &&
            counter.every((s) => s.status === 'completed') &&
            byName('_anonymousStep').length === 1 &&
            byName('_anonymousStep')[0].status === 'completed' &&
            byName('invokeAdderFromStep').length === 1 &&
            byName('invokeAdderFromStep')[0].status === 'completed'
          );
        }
      );
      // Filter to only Counter instance method steps
      const counterSteps = steps.filter(
        (s) =>
          s.stepName.includes('Counter#add') ||
          s.stepName.includes('Counter#multiply') ||
          s.stepName.includes('Counter#describe')
      );
      expect(counterSteps.length).toBe(4); // add, multiply, describe, add (from counter2)
      expect(counterSteps.every((s) => s.status === 'completed')).toBe(true);

      // The lexical-`this` arrow step inside `Counter#makeAdder` is
      // hoisted by the SWC plugin under an `_anonymousStep` name. It
      // ran once as its own step (`adder.add(2)` invoked directly from
      // the workflow). The second call (inside `invokeAdderFromStep`)
      // executes inline because steps invoked from another step body
      // run inline rather than queueing a new step — so we only see one
      // `_anonymousStep` event in the log, even though the body executed
      // twice. Asserting `=== 1` here pins down both:
      //   1. the direct invocation actually creates a step (i.e. the
      //      `bind(this)` proxy still goes through `useStep`), and
      //   2. the round-tripped proxy correctly runs inline rather than
      //      somehow re-queuing a duplicate step.
      const adderArrowSteps = steps.filter((s) =>
        s.stepName.includes('_anonymousStep')
      );
      expect(adderArrowSteps.length).toBe(1);
      expect(adderArrowSteps[0].status).toBe('completed');

      // The `invokeAdderFromStep` wrapper itself runs as its own step;
      // its body invokes the round-tripped `add` proxy inline.
      const invokeAdderSteps = steps.filter((s) =>
        s.stepName.includes('invokeAdderFromStep')
      );
      expect(invokeAdderSteps.length).toBe(1);
      expect(invokeAdderSteps[0].status).toBe('completed');
    }
  );

  testJsOnly(
    'crossContextSerdeWorkflow - classes defined in step code are deserializable in workflow context',
    { timeout: 60_000 },
    async () => {
      // This is a critical test for the cross-context class registration feature.
      //
      // The Vector class is defined in serde-models.ts and ONLY imported by step code
      // (serde-steps.ts). The workflow code (99_e2e.ts) does NOT import Vector directly.
      //
      // Without cross-context class registration, this test would fail because:
      // - The workflow bundle wouldn't have Vector registered (never imported it)
      // - The workflow couldn't deserialize Vector instances returned from steps
      //
      // With cross-context class registration:
      // - The build system discovers serde-models.ts has serialization patterns
      // - It includes serde-models.ts in ALL bundle contexts (step, workflow, client)
      // - Vector is registered everywhere, enabling full round-trip serialization
      //
      // Test flow:
      // 1. Step creates Vector(1, 2, 3) and returns it (step serializes)
      // 2. Workflow receives Vector (workflow MUST deserialize - key test!)
      // 3. Workflow passes Vector to another step (workflow serializes)
      // 4. Step receives Vector and operates on it (step deserializes)
      // 5. Workflow returns plain objects to client (no client deserialization needed)
      //
      // The critical part is step 2: the workflow code never imports Vector,
      // so without cross-context registration it wouldn't know how to deserialize it.

      const run = await start(await e2e('crossContextSerdeWorkflow'), []);
      const returnValue = await run.returnValue;

      // Verify all the vector operations worked correctly
      expect(returnValue).toEqual({
        // v1 created in step: (1, 2, 3)
        v1: { x: 1, y: 2, z: 3 },
        // v2 created in step: (10, 20, 30)
        v2: { x: 10, y: 20, z: 30 },
        // sum of v1 + v2: (11, 22, 33)
        sum: { x: 11, y: 22, z: 33 },
        // v1 scaled by 5: (5, 10, 15)
        scaled: { x: 5, y: 10, z: 15 },
        // Array sum of v1 + v2 + scaled: (16, 32, 48)
        arraySum: { x: 16, y: 32, z: 48 },
      });

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
    }
  );

  testJsOnly(
    'importedSerdeKeyWorkflow - classes keyed by imported WORKFLOW_SERIALIZE symbols round-trip through steps',
    { timeout: 60_000 },
    async () => {
      // Temperature (serde-imported-key-models.ts) has no directive, no
      // `@workflow/serde` import and no `Symbol.for` key: its only serde
      // marker is `static [WORKFLOW_SERIALIZE]`, imported from a plain
      // module. Under Turbopack that key is the only thing that sends the
      // file to the workflow loader, so a content condition that misses it
      // leaves the class unregistered in the step bundle (#4897).
      const run = await start(await e2e('importedSerdeKeyWorkflow'), []);
      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        cold: { celsius: 20 },
        warm: { celsius: 25 },
      });
    }
  );

  testJsOnly(
    'errorSubclassRoundTripWorkflow - first-class Error subclasses survive every serialization boundary',
    { timeout: 60_000 },
    async () => {
      // Round-trips one instance of each Error subclass that has a dedicated
      // reducer/reviver pair (built-in subclasses + FatalError/RetryableError
      // from @workflow/errors) through the full pipeline:
      //
      //   client (start args) → workflow → step → workflow → client (return)
      //
      // Each subclass reducer must run before the generic `Error` reducer
      // (devalue uses first-match-wins). A regression that drops the
      // ordering — or skips a subclass entirely — would silently downgrade
      // these to plain `Error` and break the `instanceof` assertions.
      //
      // FatalError and RetryableError specifically are first-class
      // serialization targets (rather than going through the SWC
      // `WORKFLOW_SERIALIZE` class-instance pipeline) so that they round-trip
      // even from environments that don't run the SWC plugin — e.g. this
      // vitest runner, which constructs them directly and passes them as
      // start() arguments.
      const cause = new Error('underlying failure');
      const retryAfter = new Date('2099-01-01T00:00:00.000Z');
      const inputs: Error[] = [
        new TypeError('bad type', { cause }),
        new RangeError('out of range'),
        new SyntaxError('parse failed'),
        new URIError('bad uri'),
        new ReferenceError('x is not defined'),
        new EvalError('eval went wrong'),
        new AggregateError(
          [new Error('inner-1'), new Error('inner-2')],
          'aggregate failed'
        ),
        new FatalError('fatal!'),
        new RetryableError('try again', { retryAfter }),
        // Plain Error included as a control: the catch-all base reducer
        // must still match it after the subclass reducers above.
        new Error('plain error', { cause: 'string-cause' }),
      ];

      const run = await start(await e2e('errorSubclassRoundTripWorkflow'), [
        inputs,
      ]);
      const returnValue = (await run.returnValue) as unknown[];

      expect(returnValue).toHaveLength(inputs.length);

      // Each output must match its input's class identity, message, and
      // (when present) cause — proving the subclass reducer/reviver pair
      // ran on every boundary. Stack is preserved as a non-empty string;
      // the exact frames are framework-dependent so we don't pin them.
      const expectations: Array<{
        ctor: new (...args: any[]) => Error;
        message: string;
        cause?: unknown;
      }> = [
        { ctor: TypeError, message: 'bad type', cause },
        { ctor: RangeError, message: 'out of range' },
        { ctor: SyntaxError, message: 'parse failed' },
        { ctor: URIError, message: 'bad uri' },
        { ctor: ReferenceError, message: 'x is not defined' },
        { ctor: EvalError, message: 'eval went wrong' },
        { ctor: AggregateError, message: 'aggregate failed' },
        { ctor: FatalError, message: 'fatal!' },
        { ctor: RetryableError, message: 'try again' },
        { ctor: Error, message: 'plain error', cause: 'string-cause' },
      ];

      for (const [i, expected] of expectations.entries()) {
        const actual = returnValue[i] as Error;
        expect(actual).toBeInstanceOf(expected.ctor);
        expect(actual.message).toBe(expected.message);
        expect(typeof actual.stack).toBe('string');
        expect(actual.stack!.length).toBeGreaterThan(0);
        if ('cause' in expected) {
          // For the Error-typed cause, compare message rather than identity
          // (a fresh Error is reconstructed on each deserialization step).
          if (expected.cause instanceof Error) {
            expect(actual.cause).toBeInstanceOf(Error);
            expect((actual.cause as Error).message).toBe(
              expected.cause.message
            );
          } else {
            expect(actual.cause).toBe(expected.cause);
          }
        } else {
          expect('cause' in actual).toBe(false);
        }
      }

      // AggregateError must preserve its `errors` array with the inner
      // Error instances reconstructed via the base Error reviver.
      const aggregate = returnValue[6] as AggregateError;
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.errors[0]).toBeInstanceOf(Error);
      expect((aggregate.errors[0] as Error).message).toBe('inner-1');
      expect(aggregate.errors[1]).toBeInstanceOf(Error);
      expect((aggregate.errors[1] as Error).message).toBe('inner-2');

      // FatalError must preserve its `fatal` instance property after
      // round-tripping (the constructor sets it on every new instance).
      const fatal = returnValue[7] as FatalError;
      expect(fatal.fatal).toBe(true);
      expect(FatalError.is(fatal)).toBe(true);

      // RetryableError must preserve its `retryAfter` Date with the same
      // millisecond value across the realm boundary.
      const retryable = returnValue[8] as RetryableError;
      expect(retryable.retryAfter).toBeInstanceOf(Date);
      expect(retryable.retryAfter.getTime()).toBe(retryAfter.getTime());
      expect(RetryableError.is(retryable)).toBe(true);
    }
  );

  testJsOnly(
    'stepFunctionAsStartArgWorkflow - step function reference passed as start() argument',
    { timeout: 120_000 },
    async () => {
      // This test verifies that step function references can be:
      // 1. Serialized in the client bundle (the SWC plugin sets stepId property on the function)
      // 2. Passed as arguments to start()
      // 3. Deserialized in the workflow bundle (using WORKFLOW_USE_STEP from globalThis)
      // 4. Invoked from within a step function in the workflow
      //
      // In client mode, the SWC plugin sets the `stepId` property directly on step functions
      // (e.g., `myStepFn.stepId = "step//..."`). This allows the serialization layer to detect
      // step functions and serialize them by their stepId.
      //
      // The workflow receives a step function reference (add) and:
      // 1. Calls stepFn(3, 5) directly -> 8
      // 2. Passes it to invokeStepFn(stepFn, 3, 5) -> stepFn(3, 5) = 8
      // 3. Calls stepFn(8, 8) -> 16

      // Look up the stepId for the `add` function from 98_duplicate_case.ts
      // This simulates what the SWC plugin does in client mode: setting stepId on the function
      const manifest = await fetchManifest(deploymentUrl);
      const stepFile = Object.keys(manifest.steps).find((f) =>
        f.includes('98_duplicate_case')
      );
      assert(stepFile, 'Could not find 98_duplicate_case in manifest steps');
      const addStepInfo = manifest.steps[stepFile]?.['add'];
      assert(addStepInfo, 'Could not find "add" step in manifest');

      // Create a function reference with stepId, mimicking what the SWC client transform does
      const addStepRef = Object.assign(() => {}, {
        stepId: addStepInfo.stepId,
      });

      const run = await start(await e2e('stepFunctionAsStartArgWorkflow'), [
        addStepRef,
        3,
        5,
      ]);
      const returnValue = await run.returnValue;

      // Verify the workflow result
      // directResult: stepFn called directly from workflow code = add(3, 5) = 8
      // viaStepResult: stepFn called via invokeStepFn = add(3, 5) = 8
      // doubled: stepFn(8, 8) = 16
      expect(returnValue).toEqual({
        directResult: 8,
        viaStepResult: 8,
        doubled: 16,
      });

      // Verify the run completed successfully via CLI
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toEqual({
        directResult: 8,
        viaStepResult: 8,
        doubled: 16,
      });
    }
  );

  // ==================== CANCEL TESTS ====================
  test(
    'cancelRun - cancelling a running workflow',
    { timeout: 60_000 },
    async () => {
      // Start a long-running workflow with a 30s sleep to provide a wide
      // window for the cancel to arrive while the workflow is still running.
      const run = await start(await e2e('sleepingWorkflow'), [30_000]);

      // Wait for the workflow to start and enter the sleep.
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'wait_created',
        {
          description: 'wait_created event',
        }
      );

      // Cancel the run using the core runtime cancelRun function.
      // This exercises the same cancelRun code path that the CLI uses
      // (the CLI delegates directly to this function).
      const { cancelRun } = await import('../src/runtime');
      await cancelRun(await getWorld(), run.runId);

      // Verify the run was cancelled - returnValue should throw WorkflowRunCancelledError
      const error = await run.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunCancelledError.is(error)).toBe(true);

      // Verify the run status is 'cancelled' via CLI inspect
      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('cancelled');
    }
  );

  test(
    'cancelRun via CLI - cancelling a running workflow',
    { timeout: 60_000 },
    async () => {
      // Start a long-running workflow with a 30s sleep to provide a wide
      // window for the cancel to arrive while the workflow is still running.
      const run = await start(await e2e('sleepingWorkflow'), [30_000]);

      // Wait for the workflow to start and enter the sleep.
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'wait_created',
        {
          description: 'wait_created event',
        }
      );

      // Cancel the run via the CLI command. This tests the full CLI code path
      // including World.close() which ensures the process exits cleanly.
      await cliCancel(run.runId);

      // Verify the run was cancelled - returnValue should throw WorkflowRunCancelledError
      const error = await run.returnValue.catch((e: unknown) => e);
      expect(WorkflowRunCancelledError.is(error)).toBe(true);

      // Verify the run status is 'cancelled' via CLI inspect
      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('cancelled');
    }
  );

  // ==================== PAGES ROUTER TESTS ====================
  // Tests for Next.js Pages Router API endpoint (only runs for nextjs-turbopack and nextjs-webpack)
  const isNextJsApp =
    process.env.APP_NAME === 'nextjs-turbopack' ||
    process.env.APP_NAME === 'nextjs-webpack';

  describe.skipIf(!isNextJsApp)('pages router', () => {
    test('addTenWorkflow via pages router', { timeout: 60_000 }, async () => {
      const run = await startWorkflowViaHttp(
        {
          workflowFile: 'workflows/99_e2e.ts',
          workflowFn: 'addTenWorkflow',
        },
        [123],
        '/api/trigger-pages'
      );
      const returnValue = await run.returnValue;
      expect(returnValue).toBe(133);
    });

    test(
      'promiseAllWorkflow via pages router',
      { timeout: 60_000 },
      async () => {
        const run = await startWorkflowViaHttp(
          'promiseAllWorkflow',
          [],
          '/api/trigger-pages'
        );
        const returnValue = await run.returnValue;
        expect(returnValue).toBe('ABC');
      }
    );

    test('sleepingWorkflow via pages router', { timeout: 60_000 }, async () => {
      const run = await startWorkflowViaHttp(
        'sleepingWorkflow',
        [],
        '/api/trigger-pages'
      );
      const returnValue = await run.returnValue;
      expect(returnValue.startTime).toBeLessThan(returnValue.endTime);
      expectElapsedAtLeast(returnValue.endTime - returnValue.startTime, 10_000);
    });
  });

  // https://github.com/vercel/workflow/issues/4897: an `@ai-sdk/openai` model
  // created only inside the workflow body reaches a step as a serialized
  // argument. Nothing in the step bundle imports the provider unless discovery
  // registers it, because the package has no `workflow` dependency.
  test.skipIf(!isNextJsApp)(
    'providerModelSerdeWorkflow - an AI SDK model created in the workflow body deserializes in a step',
    { timeout: 60_000 },
    async () => {
      const run = await start(
        await getWorkflowMetadata(
          deploymentUrl,
          'workflows/provider_model_serde.ts',
          'providerModelSerdeWorkflow'
        ),
        []
      );
      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        provider: 'openai.chat',
        modelId: 'gpt-4o-mini',
        isModelInstance: true,
      });
    }
  );

  // Regression test for the o2flow v5 upgrade incident (5.0.0-beta.26, fixed
  // by #2752): a plain API route — no workflow directives anywhere in its
  // module graph — importing a `defineHook()` hook from a shared module and
  // calling `.resume()` on it. On broken versions the framework bundler
  // tree-shook the world registration out of the route bundle and the resume
  // failed with Turbopack's "Cannot find module as expression is too dynamic"
  // stub before reaching any world API. Only deployed apps reproduce the
  // broken case (isolated route bundles); local dev servers mask it because
  // evaluating next.config registers the world process-wide — see
  // route-bundle-isolation.test.ts for the locally-reproducible variant.
  test.skipIf(!isNextJsApp)(
    'plainModuleDoneHook resumed via plain API route (o2flow shape)',
    { timeout: 90_000 },
    async () => {
      const run = await start(
        await getWorkflowMetadata(
          deploymentUrl,
          'workflows/102_plain_module_hook.ts',
          'waitForPlainModuleHook'
        ),
        []
      );
      const token = `plain-module-hook-${run.runId}`;

      await waitForHook(token, { runId: run.runId });

      const res = await fetchWithTrustedSources(
        new URL('/api/resume-plain-hook', deploymentUrl),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token,
            ok: true,
            note: 'resumed-from-plain-route',
          }),
        }
      );
      const body = await res.text();
      expect(res.status, `resume route responded ${res.status}: ${body}`).toBe(
        200
      );

      const returnValue = await run.returnValue;
      expect(returnValue).toEqual({
        resumedWith: { ok: true, note: 'resumed-from-plain-route' },
        plainModuleHookTestData: 'workflow_completed',
      });
    }
  );

  // Lifecycle hooks (`registerLifecycleHooks`) are registered in the Next.js
  // workbenches' instrumentation.ts (see lifecycle-hooks-e2e.ts there). The
  // handlers report each lifecycleHookTarget* run's terminal transition by
  // resuming the lifecycleHookObserver workflow's hook, a durable channel
  // that works even when the terminal write happens on a different instance
  // than the one serving these HTTP requests.
  describe.skipIf(!isNextJsApp)('lifecycle hooks', () => {
    test(
      'onRunCompleted receives the Run and can read its return value',
      { timeout: 90_000 },
      async () => {
        const token = `lifecycle-completed-${Math.random().toString(36).slice(2)}`;

        const observer = await start(await e2e('lifecycleHookObserver'), [
          token,
        ]);
        await waitForHook(token, { runId: observer.runId });

        const target = await start(await e2e('lifecycleHookTargetCompleted'), [
          token,
        ]);
        await expect(target.returnValue).resolves.toMatchObject({
          outcome: 'completed',
        });

        // The onRunCompleted handler fetched the target's workflowName and
        // returnValue off the lazily-hydrated Run instance, then resumed the
        // observer's hook with what it saw.
        const payload = await observer.returnValue;
        expect(payload).toMatchObject({
          observed: 'completed',
          runId: target.runId,
          workflowName: expect.stringContaining('lifecycleHookTargetCompleted'),
          returnedOutcome: 'completed',
        });
      }
    );

    test(
      'onRunFailed receives the hydrated error with errorCode and cause',
      { timeout: 90_000 },
      async () => {
        const token = `lifecycle-failed-${Math.random().toString(36).slice(2)}`;

        const observer = await start(await e2e('lifecycleHookObserver'), [
          token,
        ]);
        await waitForHook(token, { runId: observer.runId });

        const target = await start(await e2e('lifecycleHookTargetFailed'), [
          token,
        ]);
        const error = await target.returnValue.catch((e: unknown) => e);
        expect(WorkflowRunFailedError.is(error)).toBe(true);

        // The onRunFailed handler received a WorkflowRunFailedError whose
        // errorCode carries the classification and whose cause is the
        // hydrated thrown FatalError (name + message preserved).
        const payload = await observer.returnValue;
        expect(payload).toMatchObject({
          observed: 'failed',
          runId: target.runId,
          errorCode: 'USER_ERROR',
          causeName: 'FatalError',
          causeMessage: expect.stringContaining(
            `lifecycle-hook-target-failed:${token}`
          ),
        });
      }
    );
  });

  test(
    'hookRaceAfterLostRaceWorkflow - payload reaches the pending await after a hook lost a race to sleep',
    { timeout: 90_000 },
    async () => {
      // https://github.com/vercel/workflow/issues/4264
      const token = Math.random().toString(36).slice(2);
      const run = await start(await e2e('hookRaceAfterLostRaceWorkflow'), [
        token,
      ]);

      const hook = await waitForHook(token, { runId: run.runId });
      // Resume only after the first race has been decided by its sleep, so
      // the payload can only be meant for the second await.
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'wait_completed',
        { description: 'wait_completed event for the first race' }
      );
      await resumeHook(hook, { value: 'delivered' });

      expect(await run.returnValue).toEqual({
        first: 'sleep',
        second: 'delivered',
      });
    }
  );

  test(
    'hookRaceLoopAfterLostRacesWorkflow - payload reaches the pending await after several lost races, and the next await gets the next payload',
    { timeout: 120_000 },
    async () => {
      // https://github.com/vercel/workflow/issues/4264
      const token = Math.random().toString(36).slice(2);
      const run = await start(await e2e('hookRaceLoopAfterLostRacesWorkflow'), [
        token,
      ]);

      const hook = await waitForHook(token, { runId: run.runId });
      // Both 1s races have been decided by their sleeps, so two awaiters
      // have been abandoned before the payload is sent.
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'wait_completed',
        { minCount: 2, description: 'wait_completed events for the lost races' }
      );
      await resumeHook(hook, { value: 'p1' });

      // The fourth race's sleep is registered only after p1 was delivered,
      // so p2 is sent to a fresh pending await, not the one p1 settled.
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'wait_created',
        { minCount: 4, description: 'wait_created event for the fourth race' }
      );
      await resumeHook(hook, { value: 'p2' });

      expect(await run.returnValue).toEqual({
        lost: ['sleep', 'sleep'],
        delivered: 'p1',
        next: 'p2',
      });
    }
  );

  test(
    'hookRaceOncePromiseWorkflow - a hook promise raced again receives a payload recorded during a step between the races',
    { timeout: 90_000 },
    async () => {
      // The pattern the hooks docs recommend for waiting with a timeout.
      const token = Math.random().toString(36).slice(2);
      const run = await start(await e2e('hookRaceOncePromiseWorkflow'), [
        token,
      ]);

      const hook = await waitForHook(token, { runId: run.runId });
      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'step_started',
        { description: 'step_started event for the step between races' }
      );
      await resumeHook(hook, { value: 'delivered' });

      expect(await run.returnValue).toEqual({
        first: 'timeout',
        second: 'delivered',
      });

      // The payload must have been recorded while the step ran, i.e. while
      // no race was awaiting the hook; otherwise this run did not exercise
      // the between-races case.
      const world = await getWorld();
      const events: WorkflowEvent[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await world.events.list({
          runId: run.runId,
          resolveData: 'none',
          pagination: { limit: 100, cursor, sortOrder: 'asc' },
        });
        events.push(...(page.data as WorkflowEvent[]));
        if (!page.cursor || page.cursor === cursor) break;
        cursor = page.cursor;
      }
      const types = events.map((event) => event.eventType);
      const received = types.indexOf('hook_received');
      expect(types.indexOf('step_started')).toBeLessThan(received);
      expect(received).toBeLessThan(types.indexOf('step_completed'));
    }
  );

  test(
    'hookWithSleepWorkflow - hook payloads delivered correctly with concurrent sleep',
    { timeout: 90_000 },
    async () => {
      // Regression test: when a hook and sleep run concurrently, multiple
      // hook_received events should all be processed even though the sleep
      // has no wait_completed event. Previously, the sleep's WorkflowSuspension
      // would terminate the workflow before all hook payloads were delivered.
      const token = Math.random().toString(36).slice(2);

      const run = await start(await e2e('hookWithSleepWorkflow'), [token]);

      // Send 3 payloads: two normal ones, then one with done=true.
      // Wait until the hook is registered before sending the first payload.
      let hook = await waitForHook(token, { runId: run.runId });
      expect(hook.runId).toBe(run.runId);
      await resumeHook(hook, { type: 'subscribe', id: 1 });

      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'step_completed',
        { description: 'step_completed event after first hook payload' }
      );

      hook = await getHookByToken(token);
      await resumeHook(hook, { type: 'subscribe', id: 2 });

      await waitForRunEvents(
        run.runId,
        (event) => event.eventType === 'step_completed',
        {
          minCount: 2,
          description: 'step_completed events after second hook payload',
        }
      );

      hook = await getHookByToken(token);
      await resumeHook(hook, { type: 'done', done: true });

      const returnValue = await run.returnValue;
      expect(returnValue).toBeInstanceOf(Array);
      expect(returnValue).toHaveLength(3);
      expect(returnValue[0]).toMatchObject({
        processed: true,
        type: 'subscribe',
        id: 1,
      });
      expect(returnValue[1]).toMatchObject({
        processed: true,
        type: 'subscribe',
        id: 2,
      });
      expect(returnValue[2]).toMatchObject({ processed: true, type: 'done' });

      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('completed');
    }
  );

  test(
    'hookWithSleepFinalStepWorkflow - step only on final payload',
    { timeout: 120_000 },
    async () => {
      // Regression test for the v0chat incident. Mirrors the production
      // shape: a hook + fire-and-forget sleep, where the step runs only
      // once the final (done) payload arrives. Replay ends up with two
      // `hook_received` events followed by a single `step_created`, which
      // is the race window for the deferred unconsumed-event check.
      const token = Math.random().toString(36).slice(2);

      const run = await start(await e2e('hookWithSleepFinalStepWorkflow'), [
        token,
      ]);

      let hook = await waitForHook(token, { runId: run.runId });
      expect(hook.runId).toBe(run.runId);
      await resumeHook(hook, { type: 'msg', id: 1 });

      // Send the final payload immediately after the first hook_received is
      // durable. That intentionally creates the production event shape: two
      // hook_received events before the single step_created on the final payload.
      hook = await waitForHook(token, { runId: run.runId });
      await resumeHook(hook, { type: 'final', id: 2, done: true });

      const returnValue = await run.returnValue;
      expect(returnValue).toEqual({
        seen: [1, 2],
        finalResult: { processed: true, type: 'final', id: 2 },
      });

      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('completed');
    }
  );

  test(
    'sleepInLoopWorkflow - sleep inside loop with steps actually delays each iteration',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('sleepInLoopWorkflow'), []);
      const returnValue = await run.returnValue;

      // 3 iterations with 3s sleep between each pair = 2 sleeps, ~6s total
      // Use 2.5s threshold per sleep to allow jitter
      expect(returnValue.timestamps).toHaveLength(3);
      const delta1 = returnValue.timestamps[1] - returnValue.timestamps[0];
      const delta2 = returnValue.timestamps[2] - returnValue.timestamps[1];
      expectElapsedAtLeast(delta1, 3_000);
      expectElapsedAtLeast(delta2, 3_000);
      expectElapsedAtLeast(returnValue.totalElapsed, 6_000);
    }
  );

  test(
    'sleepWithSequentialStepsWorkflow - sequential steps work with concurrent sleep (control)',
    { timeout: 60_000 },
    async () => {
      // Control test: proves that void sleep('1d').then() does NOT break
      // sequential step execution. Steps have per-event consumption so the
      // sleep's pending suspension doesn't interfere. This contrasts with
      // hookWithSleepWorkflow where the bug manifests.
      const run = await start(
        await e2e('sleepWithSequentialStepsWorkflow'),
        []
      );

      const returnValue = await run.returnValue;
      expect(returnValue).toEqual({ a: 3, b: 6, c: 10, shouldCancel: false });

      const { json: runData } = await cliInspectJson(`runs ${run.runId}`);
      expect(runData.status).toBe('completed');
    }
  );

  // ==========================================================================
  // AbortController / AbortSignal
  // ==========================================================================

  describe('AbortController', () => {
    test(
      'abortTimeoutWorkflow: timeout cancels long-running step',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortTimeoutWorkflow'), []);
        const returnValue = await run.returnValue;

        // The workflow races a long step against a 3s sleep timeout.
        // The sleep wins, so the workflow aborts and returns timed out status.
        expect(returnValue.status).toBe('timed out');
        expect(returnValue.aborted).toBe(true);

        // The synchronous `controller.signal.aborted` check above only proves
        // the WORKFLOW VM saw the abort — it doesn't prove the abort committed
        // to the event log or propagated to the in-flight step. Inspect the
        // event log directly to verify the abort hook was both created AND
        // resumed (the resumption is what writes the cancel packet to the
        // backing stream and lets the running step see signal.aborted=true).
        const world = await getWorld();
        const { data: events } = await world.events.list({ runId: run.runId });
        const hookCreated = events.find((e) => e.eventType === 'hook_created');
        const hookReceived = events.find(
          (e) => e.eventType === 'hook_received'
        );
        expect(
          hookCreated,
          'abort hook was never created in the event log'
        ).toBeDefined();
        expect(
          hookReceived,
          'abort hook was created but never resumed — the abort did not propagate to the in-flight step'
        ).toBeDefined();
      }
    );

    test(
      'abortParallelWorkflow: abort cancels all parallel steps',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortParallelWorkflow'), []);
        const returnValue = await run.returnValue;

        // The workflow races 3 parallel long steps against a 3s sleep.
        // The sleep wins, so the workflow returns timed out status after all
        // in-flight steps observe the abort and settle through the abort path.
        expect(returnValue.status).toBe('timed out');
        expect(returnValue.results).toEqual(['aborted', 'aborted', 'aborted']);
      }
    );

    test(
      'abortFromStepWorkflow: step abort cancels an in-flight sibling step',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortFromStepWorkflow'), []);
        const returnValue = await run.returnValue;

        // The workflow VM's signal eventually reflects the abort (round-trip
        // via the hook event resumed by the aborting step).
        expect(returnValue.workflowAborted).toBe(true);
        expect(returnValue.stepSawAborted).toBe(true);

        // The crucial assertion: the in-flight sibling step (longStep) must
        // see the cancellation through the backing stream and exit via the
        // abort branch within the 1s+poll-interval window — NOT run to its
        // 30s natural completion. If this is 'completed' instead of 'aborted',
        // realtime cross-step cancellation is broken.
        expect(returnValue.longStepResult).toBe('aborted');
      }
    );

    test(
      'abortAlreadyAbortedWorkflow: pre-aborted signal seen by step',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortAlreadyAbortedWorkflow'), []);
        const returnValue = await run.returnValue;

        // The controller is aborted before passing to the step.
        // The step should see aborted=true and the reason.
        expect(returnValue.aborted).toBe(true);
        expect(returnValue.reason).toBe('pre-aborted');
      }
    );

    test(
      'abortReasonWorkflow: abort reason preserved across boundaries',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortReasonWorkflow'), []);
        const returnValue = await run.returnValue;

        // The workflow aborts with a custom reason after timeout.
        // The reason should be preserved when checked in a subsequent step.
        expect(returnValue.aborted).toBe(true);
        expect(returnValue.reason).toBe('custom timeout reason');
      }
    );

    test(
      'abortAfterCompletionWorkflow: abort after step completes is a no-op',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortAfterCompletionWorkflow'), []);
        const returnValue = await run.returnValue;

        // The step runs before abort is called, so it sees aborted=false.
        // The workflow then aborts — should not cause errors.
        expect(returnValue.stepSawAborted).toBe(false);
        expect(returnValue.workflowAborted).toBe(true);
      }
    );

    test(
      'abortViaHookWorkflow: external hook triggers abort on in-flight step',
      { timeout: 60_000 },
      async () => {
        const token = Math.random().toString(36).slice(2);
        const run = await start(await e2e('abortViaHookWorkflow'), [token]);

        // Resume once the hook is observable; fixed delays race slow starts.
        const hook = await waitForHook(token, { runId: run.runId });
        expect(hook.runId).toBe(run.runId);
        await resumeHook(hook, { reason: 'user cancelled' });

        const returnValue = await run.returnValue;

        // The hook fires before the long step completes, triggering abort.
        expect(returnValue.status).toBe('cancelled');
        expect(returnValue.reason).toBe('user cancelled');
      }
    );

    test(
      'abortExternalSignalWorkflow: signal passed as workflow input',
      { timeout: 60_000 },
      async () => {
        // Pass a pre-aborted AbortController to the workflow.
        // The workflow receives the signal and passes it to a step.
        const controller = new AbortController();
        controller.abort('external abort');

        const run = await start(await e2e('abortExternalSignalWorkflow'), [
          controller.signal,
        ]);
        const returnValue = await run.returnValue;

        // The step should see the signal as aborted with the reason.
        expect(returnValue.aborted).toBe(true);
        expect(returnValue.reason).toBe('external abort');
      }
    );

    test(
      'abortExternalSignalInFlightWorkflow: external abort fires mid-flight, propagates to nested steps',
      { timeout: 60_000 },
      async () => {
        // Source controller starts NOT aborted. The serialization-time
        // listener attached during start() must write the cancellation packet
        // to the backing stream when the controller fires later — and the
        // in-flight steps' deserialized signals must see the abort propagate.
        const controller = new AbortController();
        // Sanity: signal is not aborted at workflow-start time.
        expect(controller.signal.aborted).toBe(false);

        const run = await start(
          await e2e('abortExternalSignalInFlightWorkflow'),
          [controller.signal]
        );

        // Each step resumes a workflow-local readiness hook after arming its
        // consumption path. Wait for both durable acknowledgements instead of
        // guessing from start() wall time; under deployment load, a fixed
        // delay can expire before either step begins.
        const readyHookIds = new Set<string>();
        await waitForRunEvents(
          run.runId,
          (event) => {
            if (
              event.eventType !== 'hook_received' ||
              readyHookIds.has(event.correlationId)
            ) {
              return false;
            }
            readyHookIds.add(event.correlationId);
            return true;
          },
          {
            minCount: 2,
            timeoutMs: 30_000,
            description: 'two distinct abort consumers to report ready',
          }
        );
        controller.abort('external in-flight abort');

        const returnValue = await run.returnValue;

        // Polling step must have seen signal.aborted flip and exited via
        // its abort branch (NOT its 30s natural-completion path).
        expect(returnValue.pollResult).toBe('aborted');

        // Listener step must have resolved via its addEventListener callback
        // (NOT its 30s safety timeout).
        expect(returnValue.listenerResult.saw).toBe(true);
        expect(returnValue.listenerResult.via).toBe('listener');
      }
    );

    test(
      'abortAnyInWorkflowWorkflow: AbortSignal.any composes signals inside the workflow VM',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortAnyInWorkflowWorkflow'), []);
        const returnValue = await run.returnValue;

        // Composite must reflect the source signal's state synchronously
        // through the WorkflowAbortSignal listener path inside the VM —
        // no stream packet, no replay round-trip.
        expect(returnValue.beforeCombinedAborted).toBe(false);
        expect(returnValue.afterCombinedAborted).toBe(true);
        expect(returnValue.afterCombinedReason).toBe('via c2');
        // c1 was never aborted; the composite firing must not have flipped it.
        expect(returnValue.c1Aborted).toBe(false);
      }
    );

    test(
      'abortAnyInStepWorkflow: AbortSignal.any inside a step composes deserialized signals',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortAnyInStepWorkflow'), []);
        const returnValue = await run.returnValue;

        // The step uses native AbortSignal.any over two deserialized signals;
        // its listener on the composite must fire when ANY source signal's
        // abort arrives via the backing stream.
        expect(returnValue.stepResult.saw).toBe(true);
        expect(returnValue.stepResult.via).toBe('listener');
        // Only c2 was aborted; c1 stays clean to confirm we didn't mass-abort.
        expect(returnValue.c2Aborted).toBe(true);
        expect(returnValue.c1Aborted).toBe(false);
      }
    );

    test(
      'abortSurvivesReplayWorkflow: controller state consistent across replay',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortSurvivesReplayWorkflow'), []);
        const returnValue = await run.returnValue;

        // Before sleep (and abort), signal should not be aborted.
        expect(returnValue.beforeAborted).toBe(false);
        // After sleep + abort, signal should be aborted.
        expect(returnValue.afterAborted).toBe(true);
        expect(returnValue.afterReason).toBe('after-replay');
      }
    );

    test(
      'abortThrowIfAbortedWorkflow: throwIfAborted causes FatalError, no retries',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortThrowIfAbortedWorkflow'), []);
        const returnValue = await run.returnValue;

        // The step calls throwIfAborted() on an already-aborted signal.
        // The DOMException is wrapped in FatalError by the step executor.
        expect(returnValue.threw).toBe(true);
        expect(returnValue.isFatal).toBe(true);
      }
    );

    test(
      'abortReasonTypesWorkflow: various abort reason types propagate correctly',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortReasonTypesWorkflow'), []);
        const returnValue = await run.returnValue;

        // String reason
        expect(returnValue.stringReason.aborted).toBe(true);
        expect(returnValue.stringReason.reason).toBe('string-reason');

        // Object reason
        expect(returnValue.objectReason.aborted).toBe(true);
        expect(returnValue.objectReason.reason).toMatchObject({
          code: 'CANCELLED',
          detail: 'by user',
        });

        // Undefined reason (default abort)
        expect(returnValue.undefinedReason.aborted).toBe(true);
      }
    );

    test(
      'abortFetchUncaughtWorkflow: uncaught fetch AbortError is FatalError, no retries',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortFetchUncaughtWorkflow'), []);
        const returnValue = await run.returnValue;

        // The step does fetch() with an already-aborted signal.
        // The AbortError is NOT caught in the step — it propagates as FatalError.
        expect(returnValue.threw).toBe(true);
        expect(returnValue.isFatal).toBe(true);

        const world = await getWorld();
        const { data: events } = await world.events.list({ runId: run.runId });
        expect(
          events.some((event) => event.eventType === 'step_retrying')
        ).toBe(false);
      }
    );

    test(
      'abortFetchInFlightWorkflow: aborting cancels an in-flight fetch',
      { timeout: 60_000 },
      async () => {
        // The workflow kicks off a fetch against a slow endpoint, races it
        // against a 2s sleep, and aborts when the sleep wins. The fetch must
        // actually cancel mid-flight (not run to its 30s natural completion)
        // — that requires the deserialized signal's `addEventListener` path
        // to fire when the cancellation stream packet arrives. No other abort
        // test exercises this path.
        const run = await start(await e2e('abortFetchInFlightWorkflow'), []);
        const returnValue = await run.returnValue;

        // Include the full returnValue (status + elapsedMs from the step) in
        // the assertion message so a flaky failure surfaces *why* fetch won
        // the race — e.g. the loopback fetch erroring in <1s — instead of just
        // "expected 'fetch' to be 'timeout'".
        const summary = JSON.stringify(returnValue);
        expect(returnValue.winner, summary).toBe('timeout');
        // The step's catch path returned aborted=true (fetch threw AbortError),
        // not the natural-completion path (which would set ok=true,aborted=false).
        expect(returnValue.fetchResult.aborted, summary).toBe(true);
        expect(returnValue.fetchResult.ok, summary).toBe(false);
      }
    );

    test(
      'abortVoidSleepTimeoutWorkflow: documented `void sleep().then(abort)` pattern works',
      { timeout: 60_000 },
      async () => {
        // Validates the simplified timeout pattern documented on the
        // abort-signal-timeout-in-workflow error page:
        //   const controller = new AbortController();
        //   void sleep('Ns').then(() => controller.abort());
        //   return await fetchWithSignal(url, controller.signal);
        //
        // If the doc's recommended replacement for AbortSignal.timeout()
        // ever stops working (e.g. fire-and-forget sleep regresses, or the
        // .then chain doesn't reach controller.abort), the assertion below
        // flips to ok=true,aborted=false.
        const run = await start(await e2e('abortVoidSleepTimeoutWorkflow'), []);
        const returnValue = await run.returnValue;

        // Same diagnostic treatment as abortFetchInFlightWorkflow: when the
        // slow upstream returns early the step result includes status and
        // elapsedMs, which are what we'll need to triage the next flake.
        const summary = JSON.stringify(returnValue);
        expect(returnValue.aborted, summary).toBe(true);
        expect(returnValue.ok, summary).toBe(false);
      }
    );

    test(
      'abortDeterministicBranchWorkflow: if-check takes same path on first-run and replay',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('abortDeterministicBranchWorkflow'),
          []
        );
        const returnValue = await run.returnValue;

        // The workflow checks signal.aborted BEFORE calling abort().
        // On both first-run and replay, signal.aborted must be false
        // at that point, so the else branch is taken.
        expect(returnValue.result).toBe('just aborted');
        expect(returnValue.aborted).toBe(true);
        expect(returnValue.reason).toBe('test');
      }
    );

    test(
      'abortListenerWorkflow: signal.addEventListener fires on the deserialized step signal',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('abortListenerWorkflow'), []);
        const returnValue = await run.returnValue;

        // The step resolves via its own abort listener (not via the safety
        // timeout). If `via` is 'timeout', the listener never fired even
        // though signal.aborted may have flipped — i.e. the addEventListener
        // path on the deserialized signal is broken.
        expect(returnValue.stepResult.saw).toBe(true);
        expect(returnValue.stepResult.via).toBe('listener');
      }
    );

    test(
      'abortThrowIfAbortedMidFlightWorkflow: throwIfAborted in a polling loop bails when abort fires',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('abortThrowIfAbortedMidFlightWorkflow'),
          []
        );
        const returnValue = await run.returnValue;

        // The polling step's throwIfAborted() throws a DOMException once the
        // abort fires mid-flight. The step executor wraps that as FatalError
        // (no retries). A `result: 'completed'` would mean the abort never
        // reached the polling step.
        expect(returnValue.threw).toBe(true);
        expect(returnValue.isFatal).toBe(true);
      }
    );

    test(
      'abortDeterministicBranchFromStepWorkflow: branches stay consistent when abort comes from a step',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('abortDeterministicBranchFromStepWorkflow'),
          []
        );
        const returnValue = await run.returnValue;

        // The pre-abort read MUST be false. If it ever becomes true on
        // replay (e.g., the events consumer sets signal.aborted before the
        // workflow code reads it), this branch would flip and break replay
        // determinism.
        expect(returnValue.beforeAborted).toBe(false);
        expect(returnValue.beforeBranch).toBe('pre-abort');

        // After a suspension boundary that drains the promise queue, the
        // events consumer's pending `_setAborted` chained on hook_received
        // has run. Post-abort read MUST be true on first-run AND replay.
        expect(returnValue.afterAborted).toBe(true);
        expect(returnValue.afterBranch).toBe('post-abort');
      }
    );

    // Matrix of abort + hook ordering: 4 combinations
    // Tests that the log order is deterministic across first-run and replay
    // TODO: These tests require the abort controller's internal system hook
    // to be fully wired through the suspension handler. The hook creation
    // timing interacts with the user hook lookup in the test. Skip until
    // the full integration is complete.
    const orderingVariants = [
      {
        variant: 'listener-first-abort-first',
        description: 'addEventListener → hook.then → abort() → resumeHook',
        resumeBeforeAbort: false,
      },
      {
        variant: 'listener-first-hook-first',
        description: 'addEventListener → hook.then → resumeHook → abort()',
        resumeBeforeAbort: true,
      },
      {
        variant: 'hook-first-abort-first',
        description: 'hook.then → addEventListener → abort() → resumeHook',
        resumeBeforeAbort: false,
      },
      {
        variant: 'hook-first-hook-first',
        description: 'hook.then → addEventListener → resumeHook → abort()',
        resumeBeforeAbort: true,
      },
    ] as const;

    for (const {
      variant,
      description,
      resumeBeforeAbort,
    } of orderingVariants) {
      test(
        `abortHookOrderingWorkflow [${variant}]: ${description}`,
        { timeout: 90_000 },
        async () => {
          const token = `ordering-${variant}-${Math.random().toString(36).slice(2)}`;
          const run = await start(await e2e('abortHookOrderingWorkflow'), [
            token,
            variant,
          ]);

          if (resumeBeforeAbort) {
            // For "hook-first" variants, the workflow awaits a step before
            // calling abort(). We resume the hook during that window.
            const hook = await waitForHook(token, { runId: run.runId });
            expect(hook.runId).toBe(run.runId);
            await resumeHook(hook, { value: 'hello' });
          } else {
            // For "abort-first" variants, abort happens before the hook
            // is resumed. Resume once registration is visible.
            const hook = await waitForHook(token, { runId: run.runId });
            expect(hook.runId).toBe(run.runId);
            await resumeHook(hook, { value: 'hello' });
          }

          const returnValue = await run.returnValue;

          // The log must be an array (workflow returned it)
          expect(returnValue).toBeInstanceOf(Array);

          // The abort listener must appear in the log (it was called)
          expect(returnValue).toContain('abort-listener');
          expect(returnValue).toContain('after-abort');

          // The log order must be deterministic:
          // abort-listener always appears right before after-abort
          // (because abort() fires the listener synchronously)
          const abortIdx = returnValue.indexOf('abort-listener');
          const afterIdx = returnValue.indexOf('after-abort');
          expect(afterIdx).toBe(abortIdx + 1);
        }
      );
    }
  });

  testJsOnly(
    'importMetaUrlWorkflow - import.meta.url is available in step bundles',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('importMetaUrlWorkflow'), []);
      const returnValue = await run.returnValue;
      expect(returnValue).toEqual({
        isDefined: true,
        type: 'string',
        isFileUrl: true,
      });
    }
  );

  test(
    'metadataFromHelperWorkflow - getWorkflowMetadata/getStepMetadata work from module-level helper (#1577)',
    { timeout: 60_000 },
    async () => {
      const run = await start(await e2e('metadataFromHelperWorkflow'), [
        'smoke-test',
      ]);
      const returnValue = await run.returnValue;

      expect(returnValue.label).toBe('smoke-test');
      expect(typeof returnValue.workflowRunId).toBe('string');
      expect(typeof returnValue.stepId).toBe('string');
      expect(returnValue.attempt).toBeGreaterThanOrEqual(1);
    }
  );

  // ============================================================
  // Resilient start: run completes even when run_created fails
  // ============================================================
  // TODO: Switch this to a stream-based workflow (e.g. readableStreamWorkflow)
  // to also verify that serialization, flushing, and binary data work correctly
  // over the queue boundary.
  test(
    'resilient start: addTenWorkflow completes when run_created returns 500',
    { timeout: 60_000 },
    async () => {
      // Get the real world and wrap it so the first events.create call
      // (run_created) throws a 500 server error. The queue should still
      // be dispatched with runInput, and the runtime should bootstrap
      // the run via the run_started fallback path.
      const realWorld = await getWorld();
      let createCallCount = 0;
      const stubbedWorld: World = {
        ...realWorld,
        events: {
          ...realWorld.events,
          create: (async (...args: Parameters<World['events']['create']>) => {
            createCallCount++;
            if (createCallCount === 1) {
              // Fail the very first call (run_created from start())
              throw new WorkflowWorldError('Simulated storage outage', {
                status: 500,
              });
            }
            return realWorld.events.create(...args);
          }) as World['events']['create'],
        },
      };

      // Bypass the pickup watchdog (startTracked): this run deliberately
      // has no run_created event, so no run row exists to poll until the
      // queue delivers — the watchdog would misread that as a pickup stall
      // and its replacement start would bump createCallCount.
      const run = trackRun(
        await rawStart(await e2e('addTenWorkflow'), [123], {
          world: stubbedWorld,
        })
      );

      // Verify the stub intercepted the run_created call (only call
      // through the stubbed world — the server-side runtime uses its
      // own world instance for run_started and subsequent events).
      expect(createCallCount).toBe(1);

      // The run should still complete despite run_created failing.
      // The runtime's resilient start path creates the run from
      // run_started, so returnValue polling may initially get
      // WorkflowRunNotFoundError before the queue delivers.
      const returnValue = await run.returnValue;
      expect(returnValue).toBe(133);
    }
  );

  testJsOnly(
    'getterStepWorkflow - getter functions with "use step" directive',
    { timeout: 60_000 },
    async () => {
      // This workflow tests getter functions marked with "use step".
      // The Sensor class has custom serialization so the `this` context
      // can be serialized across the workflow/step boundary.
      //
      // getterStepWorkflow(5, 3, 7) should:
      // 1. Create Sensor(5, 3)
      // 2. await sensor.reading -> 5 * 3 = 15 (getter step)
      // 3. await sensor.calibrate(7) -> 5 * 3 + 7 = 22 (instance method step)
      // 4. Create Sensor(100, 2), await sensor2.reading -> 100 * 2 = 200
      const run = await start(await e2e('getterStepWorkflow'), [5, 3, 7]);
      const returnValue = await run.returnValue;

      expect(returnValue).toEqual({
        reading: 15, // 5 * 3
        calibrated: 22, // 5 * 3 + 7
        reading2: 200, // 100 * 2
      });

      // Verify the run completed successfully
      const { json: runData } = await cliInspectJson(
        `runs ${run.runId} --withData`
      );
      expect(runData.status).toBe('completed');
      expect(runData.output).toEqual({
        reading: 15,
        calibrated: 22,
        reading2: 200,
      });
    }
  );

  // ============================================================
  // Distributed Abort Controller
  // ============================================================
  test(
    'distributedAbortController - manual abort triggers signal',
    { timeout: 60_000 },
    async () => {
      const controllerId = `test-abort-${Math.random().toString(36).slice(2)}`;

      // Start the abort controller workflow with short TTL for testing
      const run = await start(
        await e2e('distributedAbortControllerWorkflow'),
        [controllerId, 60_000, 10_000] // 60s TTL, 10s grace
      );

      // Wait until the abort hook is registered.
      const token = `distributed-abort:${controllerId}`;
      const hook = await waitForHook(token, { runId: run.runId });
      expect(hook.runId).toBe(run.runId);

      // Get the abort signal (reads from stream)
      const readable = await run.getReadable();
      const reader = readable.getReader();

      // Trigger abort via hook
      await resumeHook(token, { reason: 'User cancelled' });

      // Read the abort message from the stream
      const { value } = await reader.read();
      reader.releaseLock();

      expect(value).toEqual({
        type: 'abort',
        reason: 'User cancelled',
        expired: false,
      });
    }
  );

  test(
    'distributedAbortController - TTL expiration triggers signal',
    // Same budget as the sibling distributedAbortController tests: the 3s
    // TTL is trivial, but cold starts plus queue backlog on a fresh prod
    // deployment routinely pushed run start + stream delivery past the
    // tighter 30s this test used to get.
    { timeout: 60_000 },
    async () => {
      const controllerId = `test-expire-${Math.random().toString(36).slice(2)}`;

      // Start with very short TTL (3 seconds)
      const run = await start(
        await e2e('distributedAbortControllerWorkflow'),
        [controllerId, 3_000, 1_000] // 3s TTL, 1s grace
      );

      // Get the abort signal stream
      const readable = await run.getReadable();
      const reader = readable.getReader();

      // Wait for TTL to expire and read the abort message
      const { value } = await reader.read();
      reader.releaseLock();

      expect(value).toEqual({
        type: 'abort',
        reason: 'Controller expired',
        expired: true,
      });
    }
  );

  test(
    'distributedAbortController - reconnect to existing controller',
    { timeout: 60_000 },
    async () => {
      const controllerId = `test-reconnect-${Math.random().toString(36).slice(2)}`;
      const token = `distributed-abort:${controllerId}`;

      // Start first controller
      const run1 = await start(
        await e2e('distributedAbortControllerWorkflow'),
        [controllerId, 60_000, 10_000]
      );

      // Wait until the hook is registered, then verify the run association.
      const hook = await waitForHook(token, { runId: run1.runId });
      expect(hook.runId).toBe(run1.runId);

      // A second lookup should still find the same run (hook persists)
      const hook2 = await getHookByToken(token);
      expect(hook2.runId).toBe(run1.runId);

      // Abort the controller
      await resumeHook(token, { reason: 'Test complete' });

      const returnValue = await run1.returnValue;
      expect(returnValue.aborted).toBe(true);
      expect(returnValue.reason).toBe('Test complete');
    }
  );

  testJsOnly(
    'stateRefsWorkflow - workflow/state stored by reference through a retry, a replay and a wide fan-out',
    { timeout: 120_000 },
    async () => {
      const token = `state-refs-${Math.random().toString(36).slice(2)}`;
      const run = await start(await e2e('stateRefsWorkflow'), [token, 8, 8]);
      await waitForHook(token, { runId: run.runId });
      const text =
        'A long user message that later state refers to instead of storing again. '.repeat(
          3
        );
      await resumeHook(token, { text });
      await expect(run.returnValue).resolves.toEqual({
        turns: 8,
        first: text,
        last: 'Turn 7:',
        fan: Array.from({ length: 8 }, (_, i) => `${i}:8:16`),
      });
    }
  );

  // ==========================================================================
  // setAttributes
  // ==========================================================================

  // These tests await `run.returnValue`, whose single wait call can block for
  // up to 50s before it re-checks, so they use the suite's usual 60s budget:
  // a 30s budget turns one missed completion wake into a timeout.
  describe('setAttributes', () => {
    test(
      'start: initial attributes are seeded on run creation',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('setAttributesWorkflow'), [2], {
          attributes: { sourceAtStart: 'api' },
        });
        await run.returnValue;

        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);
        expect(persisted.attributes).toEqual({
          sourceAtStart: 'api',
          phase: 'done',
        });
      }
    );

    test(
      'start: reserved-prefix initial attributes are seeded with allowReservedAttributes',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('setAttributesWorkflow'), [2], {
          attributes: { $seededByFramework: 'e2e', tenant: 't1' },
          allowReservedAttributes: true,
        });
        await run.returnValue;

        // The reserved key passes validation on the client and at the
        // world/server boundary, lands on the run at creation, and
        // survives the workflow's own attr_set writes.
        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);
        expect(persisted.attributes).toEqual({
          $seededByFramework: 'e2e',
          tenant: 't1',
          phase: 'done',
        });
      }
    );

    test(
      'setAttributesWorkflow: workflow-body calls append native attr_set events and merge correctly',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('setAttributesWorkflow'), [7]);
        const output = await run.returnValue;
        expect(output).toBe(21);

        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);

        // First call sets {phase: 'init', source: 'workflow-body'}; second
        // overwrites phase; third unsets source via undefined → null.
        expect(persisted?.attributes).toEqual({ phase: 'done' });
        expect(persisted?.attributes ?? {}).not.toHaveProperty('source');

        const { data: events } = await world.events.list({ runId: run.runId });
        const attributeEvents = events.filter(
          (e) =>
            e.eventType === 'attr_set' && e.eventData.writer.type === 'workflow'
        );
        expect(attributeEvents).toHaveLength(3);
      }
    );

    test(
      'setAttributesInsideStepWorkflow: step-body calls append attributed native events',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('setAttributesInsideStepWorkflow'),
          [9]
        );
        const output = await run.returnValue;
        expect(output).toBe(36);

        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);

        expect(persisted?.attributes).toEqual({
          phase: 'step-done',
          source: 'step-body',
          input: '9',
        });

        const { data: events } = await world.events.list({ runId: run.runId });
        expect(
          events.some(
            (e) =>
              e.eventType === 'attr_set' && e.eventData.writer.type === 'step'
          )
        ).toBe(true);
      }
    );

    test(
      'fire-and-forget: void setAttributes lands without awaiting',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('setAttributesFireAndForgetWorkflow'),
          []
        );
        await run.returnValue;
        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);
        expect(persisted.attributes).toEqual({
          phase: 'done',
          mode: 'fire-and-forget',
        });
      }
    );

    test(
      'Promise.all of disjoint-key writes: every key lands',
      { timeout: 60_000 },
      async () => {
        const run = await start(await e2e('setAttributesParallelWorkflow'), []);
        const output = await run.returnValue;
        expect(output).toBe('done');

        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);

        // Disjoint-key writes never collide, so all three keys must
        // land regardless of dispatch ordering at the world.
        expect(persisted?.attributes).toEqual({ a: '1', b: '2', c: '3' });
      }
    );

    test(
      'workflow throws after awaited setAttributes: attribute still persists on the failed run',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('setAttributesThrowsAfterWorkflow'),
          []
        );
        // The workflow throws — `returnValue` rejects.
        await expect(run.returnValue).rejects.toThrow(/intentional failure/);

        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);

        expect(persisted?.status).toBe('failed');
        // The attribute was awaited and therefore landed before the
        // throw. The `run_failed` lifecycle write must preserve the
        // attribute snapshot — the per-run file lock guarantees the
        // lifecycle handler reads the fresh value off disk inside its
        // critical section before writing the failed state back.
        expect(persisted?.attributes).toEqual({
          phase: 'about-to-fail',
          reason: 'intentional',
        });
      }
    );

    test(
      'validation DX: invalid writes throw catchable FatalErrors naming rule and limit',
      { timeout: 60_000 },
      async () => {
        const run = await start(
          await e2e('setAttributesValidationWorkflow'),
          []
        );
        const outcomes = (await run.returnValue) as Record<string, string>;

        // Every invalid call is rejected as a FatalError the workflow can
        // catch, with a message naming the violated rule and its limit.
        expect(outcomes.reserved).toMatch(/^FatalError: /);
        expect(outcomes.reserved).toContain('reserved prefix');
        // The message names the opt-out parameter, and each SDK names it in its
        // own casing — `allowReservedAttributes` here, `allow_reserved_attributes`
        // in Python. Assert that it points at the escape hatch, not how one
        // language spells it.
        expect(outcomes.reserved).toMatch(
          /allow[_]?[rR]eserved[_]?[aA]ttributes/
        );
        expect(outcomes.emptyKey).toContain('must not be empty');
        expect(outcomes.keyTooLong).toContain(
          'key length 257 exceeds limit 256'
        );
        expect(outcomes.valueTooLong).toContain(
          'byte length 257 exceeds limit 256'
        );
        // The value cap is bytes, not characters: 200 two-byte chars.
        expect(outcomes.valueTooManyBytes).toContain(
          'byte length 400 exceeds limit 256'
        );
        expect(outcomes.overCap).toContain('exceed limit 64');
        // Same idea: "plain object" in JS is "mapping" in Python. What the test
        // is for is that a non-object argument is rejected by name at the call
        // site, which either wording satisfies.
        expect(outcomes.nonObject).toMatch(/requires a (plain object|mapping)/);

        // No invalid write reached the run, and the run stayed healthy
        // enough to complete a valid write afterwards.
        const world = await getWorld();
        const persisted = await world.runs.get(run.runId);
        expect(persisted?.status).toBe('completed');
        expect(persisted?.attributes).toEqual({ phase: 'validated' });
      }
    );

    test(
      'start: invalid initial attributes are rejected before a run is created',
      { timeout: 30_000 },
      async () => {
        const workflow = await e2e('setAttributesWorkflow');
        await expect(
          start(workflow, [1], { attributes: { $reserved: 'x' } })
        ).rejects.toThrow(/reserved prefix/);
        await expect(
          start(workflow, [1], { attributes: { note: 'v'.repeat(257) } })
        ).rejects.toThrow(/exceeds limit 256/);
      }
    );
  });

  // ==========================================================================
  // retention
  // ==========================================================================

  /**
   * `start({ experimental_retention: 0 })` seeds `$retention: '0'`, which a
   * World that implements retention honors at terminal cleanup by deleting
   * the run's user payloads. The unit tests in `start-retention.test.ts`
   * cover the SDK's half — that the attribute is encoded and sent. This
   * covers the half only a real World can answer: that the data is
   * afterwards actually gone.
   *
   * Gated on `WORKFLOW_VERCEL_ENV` — the same marker `setupWorld` uses to
   * choose the Vercel world — rather than on `!isLocalDeployment()`, which is
   * also true for the Postgres lane. The Local and Postgres Worlds implement
   * retention too, but their coverage lives in their own package tests where
   * the storage can be inspected directly.
   *
   * Also gated on `isJsApp()`: the padding below deliberately crosses the JS
   * client's compression threshold, and the Python SDK cannot read the `zstd`
   * payload that produces, so the run fails deserializing its own input. The
   * gate belongs here rather than in an app's `unsupported` map, because a
   * `describe` skipped at collection time never reaches `requireSupported`
   * and the entry would read as stale to `assertUnsupportedTestsExist`.
   */
  describe.skipIf(!process.env.WORKFLOW_VERCEL_ENV || !isJsApp())(
    'retention',
    () => {
      test(
        'experimental_retention: 0 purges the run payloads once the run finishes',
        { timeout: 240_000 },
        async () => {
          // Padded past the ~422-byte inline-ref cutoff on purpose. Below it a
          // payload lives inside the database row and is scrubbed in place;
          // above it the World writes a blob and has to delete the object. A
          // small payload exercises only the first path, and this feature's
          // whole claim is about the second. `metadataFromHelperWorkflow`
          // echoes its label, so one big argument puts a blob behind the run's
          // input, its output, and the step's on both sides.
          const label = `retention-purge-${'x'.repeat(2048)}`;
          const run = await start(
            await e2e('metadataFromHelperWorkflow'),
            [label],
            {
              experimental_retention: 0,
            }
          );

          // The purge runs in the World's terminal cleanup, after the run is
          // already readable as completed, so a caller that reads the result
          // right away can still get the real output. What `returnValue` must
          // NOT do once the data is gone is hand back the expired-data
          // placeholder as though the workflow had returned it — that is
          // indistinguishable from a real result. It throws instead, carrying
          // whatever metadata outlived the payloads so a caller can still tell
          // success from failure.
          //
          // So wait for the condition `returnValue` itself checks: the purge
          // moves the run's `expiredAt` to the moment it ran before it deletes
          // anything, and the run read reflects it from then on. Until the
          // purge, `expiredAt` is either unset or the plan's future boundary.
          // Accepting either outcome would make the assertion below
          // worthless; waiting makes it always exercise the expired-data path.
          const world = await getWorld();
          await readUntil(
            () => world.runs.get(run.runId, { resolveData: 'none' }),
            (persisted) =>
              persisted.status === 'completed' &&
              persisted.expiredAt != null &&
              persisted.expiredAt <= new Date(),
            { timeoutMs: 120_000, intervalMs: 2_000 }
          );
          await expect(run.returnValue).rejects.toMatchObject({
            name: 'RunExpiredError',
            runId: run.runId,
            runStatus: 'completed',
          });

          // Nothing is asserted about the payloads *before* the purge: there
          // is no reliable window in which to read them.
          const afterPurge = await cliInspectJsonUntil(
            `runs ${run.runId} --withData`,
            (json) => json?.output === EXPIRED_DATA_JSON,
            { timeoutMs: 180_000, intervalMs: 5_000 }
          );
          expect(afterPurge).toMatchObject({
            runId: run.runId,
            input: EXPIRED_DATA_JSON,
            output: EXPIRED_DATA_JSON,
            // Only user data goes. The run itself survives on the World's
            // default retention so it stays listable in observability.
            status: 'completed',
          });

          // Step payloads go with it, not just the run's own input/output.
          // The step listing renders a purged payload as "<data expired>".
          // On a spec 9 run world-vercel builds that listing from the event
          // log and, with payloads requested, can leave out a step it cannot
          // settle from the log (see "Steps on world-vercel" in
          // packages/core/src/runtime/spec9/README.md); CI saw an empty
          // listing for a purged run for over 60s. A spec 9 run also passes
          // when each of its `step_completed` events, read on its own, no
          // longer carries its result: world-vercel drops a purged result
          // from the event rather than marking it, while an unpurged one
          // comes back in full.
          const stepEvents = (
            await allPages((cursor) =>
              world.events.list({
                runId: run.runId,
                resolveData: 'none',
                pagination: { limit: 100, cursor, sortOrder: 'asc' },
              })
            )
          ).filter((event) => event.eventType.startsWith('step_'));
          const completions = stepEvents.filter(
            (event) => event.eventType === 'step_completed'
          );
          expect(completions.length).toBeGreaterThan(0);
          const singleOrchestrator = stepEvents.some(
            (event) =>
              (event.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
          );
          const resultsPurged = async () => {
            for (const completion of completions) {
              const { json } = await cliInspectJson(
                `event ${completion.eventId} --runId ${run.runId}`
              );
              const result = json?.eventData?.result;
              if (result !== undefined && result !== EXPIRED_DATA_JSON) {
                return false;
              }
            }
            return true;
          };
          const purged = await readUntil(
            async () => {
              const { json: steps } = await cliInspectJson(
                `steps --runId ${run.runId} --withData`
              );
              const listed =
                Array.isArray(steps) &&
                steps.length > 0 &&
                steps.every((step: any) => step.output === EXPIRED_DATA_JSON);
              return {
                steps,
                listed,
                logged:
                  singleOrchestrator && !listed && (await resultsPurged()),
              };
            },
            ({ listed, logged }) => listed || logged,
            {
              timeoutMs: 60_000,
              intervalMs: 5_000,
              attemptTimeoutMs: 120_000,
            }
          );
          if (!purged.logged) {
            expect(purged.steps.length).toBeGreaterThan(0);
            for (const step of purged.steps) {
              expect(step.output).toBe(EXPIRED_DATA_JSON);
            }
          }

          // And the run carries the marker the CLI and web UI gate their
          // "<data expired>" rendering on: an `expiredAt` in the past.
          const persisted = await world.runs.get(run.runId);
          expect(persisted.expiredAt).toBeInstanceOf(Date);
          expect(persisted.expiredAt?.getTime()).toBeLessThanOrEqual(
            Date.now()
          );
        }
      );
    }
  );
});
