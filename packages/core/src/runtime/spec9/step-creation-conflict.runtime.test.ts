import { EntityConflictError } from '@workflow/errors';
import type { World } from '@workflow/world';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { registerStepFunction } from '../../private.js';
import type { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  creationsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
  stepMessagesOf,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/**
 * The QuickJS engine hands the steps of a fan-out past the inline cap to the
 * queue. A World answers a `step_created` 409 both when the step exists and
 * when it did not write the creation (world-vercel: a batch position sealed
 * before the event committed). The step's message goes out only when the
 * step's creation is in the log.
 */

let bodies: number[] = [];
registerStepFunction('scc_add', async (i: number) => {
  bodies.push(i);
  return i + 1;
});

const FAN = 12;
const code = `const add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("scc_add");
  async function workflow() {
    const all = await Promise.all(Array.from({ length: ${FAN} }, (_, i) => add(i)));
    return all.reduce((sum, n) => sum + n, 0);
  }${registerWorkflow()}`;
const SUM = (FAN * (FAN + 1)) / 2;

type StepMessage = { stepId: string; stepCreatedEventId?: string };

/** Step messages sent for a step the log holds no creation of. */
function messagesWithoutCreation(world: AppendOnlyWorld): StepMessage[] {
  const created = new Set(creationsOf(world).map((e) => e.correlationId));
  return stepMessagesOf(world)
    .map((call) => call.message as StepMessage)
    .filter((message) => !created.has(message.stepId));
}

beforeEach(() => {
  bodies = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined as unknown as World);
});

describe('a step creation the World answers 409 (QuickJS)', () => {
  it('sends no message for a step whose creation was not written', async () => {
    let creations = 0;
    let refused: string | undefined;
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      {
        // world-vercel's answer for a batch item whose position a reader
        // sealed while its put was in flight: 409, and nothing written.
        refuseBatched: (event) => {
          if (event.eventType !== 'step_created' || refused) return undefined;
          if (++creations < 3) return undefined;
          refused = (event as { correlationId: string }).correlationId;
          return { status: 409, error: 'position-lost', message: 'sealed' };
        },
      },
      'quickjs'
    );

    await world.deliver(start);
    expect(refused).toBeDefined();
    expect(messagesWithoutCreation(world)).toEqual([]);

    // The step is created by a later pass and runs once: from its own
    // message, or inline when that pass has an inline slot free.
    await world.runUntilIdle(200);
    expect(await runResult(world)).toBe(SUM);
    expect([...bodies].sort((a, b) => a - b)).toEqual(
      Array.from({ length: FAN }, (_, i) => i)
    );
    expect(messagesWithoutCreation(world)).toEqual([]);
    expect(
      creationsOf(world).filter((event) => event.correlationId === refused)
    ).toHaveLength(1);
  });

  it('sends the message of a step that exists, with its creation', async () => {
    let creations = 0;
    let conflicted: string | undefined;
    const ref: { world?: AppendOnlyWorld } = {};
    const { world, start, runId } = await setupOrchestratorRun(
      code,
      [],
      {
        noBatch: true,
        // A write that landed and whose answer was lost: its repeat is
        // answered 409, and the step exists.
        beforeCreate: async (data) => {
          if (data.eventType !== 'step_created' || conflicted) return;
          if (++creations < 3) return;
          conflicted = data.correlationId;
          // Out of band, so that it leaves the delivery's fence count alone.
          await ref.world?.asWorld().events.create(runId, data as never);
          throw new EntityConflictError('step already exists');
        },
      },
      'quickjs'
    );
    ref.world = world;

    await world.deliver(start);
    expect(conflicted).toBeDefined();
    const creation = creationsOf(world).find(
      (event) => event.correlationId === conflicted
    );
    expect(creation).toBeDefined();
    const message = stepMessagesOf(world)
      .map((call) => call.message as StepMessage)
      .find((sent) => sent.stepId === conflicted);
    expect(message?.stepCreatedEventId).toBe(creation?.eventId);

    await world.runUntilIdle(200);
    expect(await runResult(world)).toBe(SUM);
    expect([...bodies].sort((a, b) => a - b)).toEqual(
      Array.from({ length: FAN }, (_, i) => i)
    );
  });

  /**
   * A World whose confirming read (the engine's one forward read of the log,
   * the only listing it makes with `resolveData: 'none'`) is replaced the
   * first `times` times it is called.
   */
  function withConfirmingRead(
    world: AppendOnlyWorld,
    times: number,
    replace: () => Promise<{ data: []; cursor: null; hasMore: false }>
  ): { calls: () => number; byCorrelation: () => number } {
    const real = world.asWorld();
    let calls = 0;
    let byCorrelation = 0;
    setWorld({
      ...real,
      events: {
        ...real.events,
        list: async (params) => {
          if (params.resolveData === 'none' && calls++ < times) {
            return replace();
          }
          return real.events.list(params);
        },
        listByCorrelationId: async (params) => {
          byCorrelation++;
          return real.events.listByCorrelationId(params);
        },
      },
    } as World);
    return { calls: () => calls, byCorrelation: () => byCorrelation };
  }

  /**
   * A run in which one single-write creation lands and is answered 409.
   * `onLanded` runs between the two.
   */
  async function setupLandedConflict(onLanded?: () => void) {
    let creations = 0;
    const state: { conflicted?: string; world?: AppendOnlyWorld } = {};
    const run = await setupOrchestratorRun(
      code,
      [],
      {
        noBatch: true,
        beforeCreate: async (data) => {
          if (data.eventType !== 'step_created' || state.conflicted) return;
          if (++creations < 3) return;
          state.conflicted = data.correlationId;
          await state.world?.asWorld().events.create(run.runId, data as never);
          onLanded?.();
          throw new EntityConflictError('step already exists');
        },
      },
      'quickjs'
    );
    state.world = run.world;
    return { ...run, state };
  }

  const expectRunCompleted = async (world: AppendOnlyWorld) => {
    await world.runUntilIdle(200);
    expect(await runResult(world)).toBe(SUM);
    expect([...bodies].sort((a, b) => a - b)).toEqual(
      Array.from({ length: FAN }, (_, i) => i)
    );
    expect(messagesWithoutCreation(world)).toEqual([]);
  };

  it('sends the message once a creation its read missed reaches the log view', async () => {
    const { world, start } = await setupLandedConflict();
    // The read that confirms the creation lags behind the write.
    const reads = withConfirmingRead(world, 1, async () => ({
      data: [],
      cursor: null,
      hasMore: false,
    }));

    await world.deliver(start);
    expect(reads.calls()).toBeGreaterThan(0);
    await expectRunCompleted(world);
  });

  it('keeps the delivery going when the confirming read fails', async () => {
    const { world, start, state } = await setupLandedConflict();
    const reads = withConfirmingRead(world, 1, async () => {
      throw new Error('read refused');
    });

    // The failed read leaves the pass, not the delivery.
    await world.deliver(start);
    expect(reads.calls()).toBeGreaterThan(0);
    await expectRunCompleted(world);
    expect(
      stepMessagesOf(world).some(
        (call) => (call.message as StepMessage).stepId === state.conflicted
      )
    ).toBe(true);
  });

  it('settles every refused step of a pass with one read', async () => {
    const refusedOnce = new Set<string>();
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      {
        // Every batched creation is refused the first time it is sent.
        refuseBatched: (event) => {
          if (event.eventType !== 'step_created') return undefined;
          const cid = (event as { correlationId: string }).correlationId;
          if (refusedOnce.has(cid)) return undefined;
          refusedOnce.add(cid);
          return { status: 409, error: 'position-lost', message: 'sealed' };
        },
      },
      'quickjs'
    );
    const reads = withConfirmingRead(world, 0, async () => ({
      data: [],
      cursor: null,
      hasMore: false,
    }));

    await world.deliver(start);
    expect(refusedOnce.size).toBeGreaterThan(3);
    // One read per pass that had refusals and once more at exit, whatever
    // the number of steps refused; never a read per step.
    expect(reads.calls()).toBeGreaterThan(0);
    expect(reads.calls()).toBeLessThan(refusedOnce.size);
    expect(reads.byCorrelation()).toBe(0);
    expect(messagesWithoutCreation(world)).toEqual([]);
    await expectRunCompleted(world);
  });

  it('sends the message of a step that exists before handing off at the deadline', async () => {
    // The delivery's inline window ends while the conflicted write is
    // held, so it leaves through the deadline handoff. The clock is moved
    // past the window instead of waiting it out: a short real window can end
    // on a slow machine before the delivery reaches that write.
    const windowMs = 30_000;
    vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(windowMs));
    const realNow = Date.now;
    let skewMs = 0;
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + skewMs);
    onTestFinished(() => clock.mockRestore());
    const { world, start, state } = await setupLandedConflict(() => {
      skewMs = windowMs;
    });
    const reads = withConfirmingRead(world, 1, async () => ({
      data: [],
      cursor: null,
      hasMore: false,
    }));

    await world.deliver(start);
    expect(state.conflicted).toBeDefined();
    expect(reads.calls()).toBeGreaterThan(1);
    // Sent by the delivery that met the 409: the first delivery of a fresh
    // message sends nothing for a step that already has its creation.
    const creation = creationsOf(world).find(
      (event) => event.correlationId === state.conflicted
    );
    const message = stepMessagesOf(world)
      .map((call) => call.message as StepMessage)
      .find((sent) => sent.stepId === state.conflicted);
    expect(message?.stepCreatedEventId).toBe(creation?.eventId);
    vi.unstubAllEnvs();
    clock.mockRestore();
    await expectRunCompleted(world);
  });
});
