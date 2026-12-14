/**
 * When a wide `Promise.all` fan-out's queued branches become startable, driven
 * through one real `workflowEntrypoint` delivery.
 *
 * A wide fan-out suspends with one pending step per branch. The first
 * `getMaxInlineSteps()` run inline in this delivery off the pre-claimed pair
 * chunk; the rest are created by plain `createBatch` chunks of at most
 * MAX_BATCH_FANOUT_EVENTS rows, all in flight at once, and each chunk's queue
 * messages are published once that chunk commits.
 *
 * The fake World holds every `createBatch` open until the test commits it, so
 * the test decides which chunk is durable when and reads the dispatch shape
 * off what the runtime does in between. Nothing here depends on how long a
 * call takes. (An earlier version gave the World size-scaled latencies and
 * bounded the wall-clock time to the last publish, which a loaded CI runner
 * exceeded.)
 */
import {
  type Event,
  type SpecVersion,
  slotToEventId,
  type WorkflowRun,
} from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateWorkflowArguments } from '../../serialization.js';
import { setWorld } from '../world.js';
import {
  getMaxInlineSteps,
  MAX_BATCH_FANOUT_EVENTS,
  SPEC8_EVENT_SPEC_VERSION,
} from './constants.js';

vi.mock('@vercel/functions', () => ({
  waitUntil: vi.fn((p: Promise<unknown>) => {
    p.catch(() => {});
  }),
}));

const BRANCHES = 64;
const INLINE = getMaxInlineSteps();
/** Branches past the inline ones: created by plain chunks, then queued. */
const QUEUED = BRANCHES - INLINE;

/**
 * How long a wait below may take before the test gives up. Each wait ends as
 * soon as its condition holds, so this is never a latency bound: only a
 * dispatch that is stuck behind a held chunk or a held inline body reaches
 * it, and it then fails with the condition that never held.
 */
const LIVENESS_WAIT = { timeout: 30_000, interval: 5 };

/**
 * One `createBatch` request of the fold, held open until the test commits it.
 */
interface Chunk {
  rows: number;
  /** Carries the pre-claimed inline pairs (`step_created` + `step_started`). */
  inlinePairs: boolean;
  /** The queued branches whose `step_created` this chunk carries. */
  queuedStepIds: string[];
  commit: () => void;
}

/**
 * Inline bodies hold until the test lets them go, so the test can see what
 * was dispatched while they were still running.
 */
let releaseInlineBodies!: () => void;
let inlineBodiesReleased = new Promise<void>((resolve) => {
  releaseInlineBodies = resolve;
});
const inlineBodiesStarted: number[] = [];
registerStepFunction('fanoutDispatchStep', async () => {
  inlineBodiesStarted.push(Date.now());
  await inlineBodiesReleased;
  return 1;
});

async function runFanout(specVersion: SpecVersion) {
  const runId = `wrun_fanout_dispatch_${specVersion}_${Date.now()}`;
  const workflowRun: WorkflowRun = {
    runId,
    workflowName: 'workflow',
    status: 'running',
    specVersion,
    input: await dehydrateWorkflowArguments([], runId, undefined, []),
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    updatedAt: new Date('2024-01-01T00:00:00.000Z'),
    startedAt: new Date('2024-01-01T00:00:00.000Z'),
    deploymentId: 'test-deployment',
  };
  let seq = 1;
  const durable: Event[] = [
    {
      eventId: slotToEventId(seq),
      runId,
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      eventType: 'run_created',
      specVersion,
      eventData: {
        deploymentId: 'test-deployment',
        workflowName: 'workflow',
        input: workflowRun.input,
      },
    } as unknown as Event,
  ];
  const record = (data: any): Event => {
    seq += 1;
    const event = {
      eventId: slotToEventId(seq),
      runId,
      createdAt: new Date(),
      ...data,
    } as Event;
    durable.push(event);
    return event;
  };
  const inputs = new Map<string, unknown>();
  const started = (stepId: string, stepName?: string) => ({
    runId,
    stepId,
    stepName,
    status: 'running' as const,
    attempt: 1,
    input: inputs.get(stepId),
    startedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  /** Every `createBatch` request so far, in the order the fold posted them. */
  const chunks: Chunk[] = [];
  /** The step ids each publish request carried, in request order. */
  const publishes: string[][] = [];
  const publish = (messages: any[]) => {
    const stepIds = messages.flatMap((message) =>
      message.stepId ? [message.stepId as string] : []
    );
    if (stepIds.length > 0) publishes.push(stepIds);
  };

  let handler!: (message: unknown, metadata: unknown) => Promise<unknown>;
  setWorld({
    specVersion: SPEC8_EVENT_SPEC_VERSION,
    createQueueHandler: vi.fn((_prefix: string, h: typeof handler) => {
      handler = h;
      return async () => new Response(null, { status: 204 });
    }),
    events: {
      create: vi.fn(async (_runId: string, data: any) => {
        if (data.eventType === 'run_started') {
          return { run: workflowRun, events: [...durable] };
        }
        if (data.eventType === 'step_created') {
          inputs.set(data.correlationId, data.eventData?.input);
        }
        if (data.eventType === 'step_started') {
          return {
            event: record(data),
            step: started(data.correlationId, data.eventData?.stepName),
          };
        }
        return { event: record(data) };
      }),
      createBatch: vi.fn(async (_runId: string, events: any[]) => {
        const inlineStepIds = new Set(
          events
            .filter(({ event }) => event.eventType === 'step_started')
            .map(({ event }) => event.correlationId)
        );
        await new Promise<void>((commit) => {
          chunks.push({
            rows: events.length,
            inlinePairs: inlineStepIds.size > 0,
            queuedStepIds: events
              .filter(
                ({ event }) =>
                  event.eventType === 'step_created' &&
                  !inlineStepIds.has(event.correlationId)
              )
              .map(({ event }) => event.correlationId),
            commit,
          });
        });
        return {
          results: events.map(({ event }) => {
            if (event.eventType === 'step_created') {
              inputs.set(event.correlationId, event.eventData?.input);
            }
            return {
              status: 200,
              event: record(event),
              ...(event.eventType === 'step_started'
                ? {
                    step: started(
                      event.correlationId,
                      event.eventData?.stepName
                    ),
                  }
                : {}),
            };
          }),
        };
      }),
      list: vi.fn(async () => ({
        data: [...durable],
        hasMore: false,
        cursor: 'cursor_test',
      })),
    },
    runs: { get: vi.fn(async () => workflowRun) },
    queue: vi.fn(async (_queueName: string, message: any) => {
      publish([message]);
      return { messageId: null };
    }),
    queueBatch: vi.fn(async (_queueName: string, messages: any[]) => {
      publish(messages.map(({ message }) => message));
      return messages.map(() => ({ messageId: null }));
    }),
    getEncryptionKeyForRun: vi.fn(async () => undefined),
  } as any);

  const entry = workflowEntrypoint(`
    const fanoutDispatchStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fanoutDispatchStep");
    async function workflow() {
      const results = await Promise.all(
        Array.from({ length: ${BRANCHES} }, () => fanoutDispatchStep())
      );
      return results.length;
    };globalThis.__private_workflows = new Map();
    globalThis.__private_workflows.set("workflow", workflow);`);
  await entry(new Request('https://example.test'));
  const delivery = handler(
    { runId, requestedAt: new Date() },
    {
      requestId: 'req_1',
      attempt: 1,
      queueName: '__wkf_workflow_workflow',
      messageId: 'msg_flow_1',
    }
  );

  /** The plain chunks, in the order the test committed them. */
  const committedPlainChunks: Chunk[] = [];
  /** `publishes` as it stood with every inline body still running. */
  let publishedWhileInlineRan: string[][] = [];
  try {
    // The fold posts every chunk before any of them has committed: all of
    // its rows (one `step_created` per branch, one `step_started` per inline
    // branch) are in flight at once.
    await vi.waitFor(
      () =>
        expect(chunks.reduce((rows, chunk) => rows + chunk.rows, 0)).toBe(
          BRANCHES + INLINE
        ),
      LIVENESS_WAIT
    );
    const pairChunks = chunks.filter((chunk) => chunk.inlinePairs);
    const plainChunks = chunks.filter((chunk) => !chunk.inlinePairs);

    // The inline bodies wait for the pair chunk and for nothing else: they
    // start with every plain chunk still uncommitted.
    for (const chunk of pairChunks) chunk.commit();
    await vi.waitFor(
      () => expect(inlineBodiesStarted).toHaveLength(INLINE),
      LIVENESS_WAIT
    );

    // A plain chunk's messages go out once that chunk commits. Committing
    // one chunk at a time, last posted first, shows each publish waits on
    // neither a sibling chunk (the rest are still held) nor an inline body
    // (all of them are still running).
    for (const chunk of [...plainChunks].reverse()) {
      chunk.commit();
      committedPlainChunks.push(chunk);
      await vi.waitFor(
        () =>
          expect(publishes.flat()).toEqual(
            expect.arrayContaining(chunk.queuedStepIds)
          ),
        LIVENESS_WAIT
      );
    }
    publishedWhileInlineRan = publishes.map((stepIds) => [...stepIds]);
  } finally {
    // Let the delivery finish whether or not a wait above gave up; the wait's
    // own failure is the one to report then.
    for (const chunk of chunks) chunk.commit();
    releaseInlineBodies();
    delivery.catch(() => {});
  }
  await delivery;

  return {
    batchSizes: chunks.map((chunk) => chunk.rows),
    inlineBodiesStarted: inlineBodiesStarted.length,
    publishedWhileInlineRan,
    queuedStepIdsByCommit: committedPlainChunks.map(
      (chunk) => chunk.queuedStepIds
    ),
  };
}

describe('wide fan-out dispatch', () => {
  afterEach(() => {
    setWorld(undefined);
    inlineBodiesStarted.length = 0;
    inlineBodiesReleased = new Promise<void>((resolve) => {
      releaseInlineBodies = resolve;
    });
  });

  it('publishes every queued branch while the inline bodies run, in chunks of at most MAX_BATCH_FANOUT_EVENTS', async () => {
    const result = await runFanout(SPEC8_EVENT_SPEC_VERSION);

    expect(result.inlineBodiesStarted).toBe(INLINE);
    // The pair chunk (two rows per inline step), then the plain creates in
    // chunks of at most MAX_BATCH_FANOUT_EVENTS.
    expect(result.batchSizes).toEqual([
      2 * INLINE,
      ...Array.from(
        { length: Math.ceil(QUEUED / MAX_BATCH_FANOUT_EVENTS) },
        (_, index) =>
          Math.min(
            MAX_BATCH_FANOUT_EVENTS,
            QUEUED - index * MAX_BATCH_FANOUT_EVENTS
          )
      ),
    ]);
    // One publish per plain chunk, carrying that chunk's steps and no
    // others, in the order the chunks committed: every queued branch went
    // out while the inline bodies ran, in batches no larger than a chunk.
    expect(result.publishedWhileInlineRan).toEqual(
      result.queuedStepIdsByCommit
    );
    expect(result.publishedWhileInlineRan.flat()).toHaveLength(QUEUED);
  });
});
