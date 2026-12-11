import { EntityConflictError } from '@workflow/errors';
import type { World } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    // The step is created by a later pass and runs once.
    await world.runUntilIdle(200);
    expect(await runResult(world)).toBe(SUM);
    expect([...bodies].sort((a, b) => a - b)).toEqual(
      Array.from({ length: FAN }, (_, i) => i)
    );
    expect(messagesWithoutCreation(world)).toEqual([]);
    expect(
      stepMessagesOf(world).some(
        (call) => (call.message as StepMessage).stepId === refused
      )
    ).toBe(true);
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

  it('sends the message once a creation its read missed reaches the log view', async () => {
    let creations = 0;
    let conflicted: string | undefined;
    const ref: { world?: AppendOnlyWorld } = {};
    const { world, start, runId } = await setupOrchestratorRun(
      code,
      [],
      {
        noBatch: true,
        beforeCreate: async (data) => {
          if (data.eventType !== 'step_created' || conflicted) return;
          if (++creations < 3) return;
          conflicted = data.correlationId;
          await ref.world?.asWorld().events.create(runId, data as never);
          throw new EntityConflictError('step already exists');
        },
      },
      'quickjs'
    );
    ref.world = world;
    // The read that confirms the creation lags behind the write.
    const real = world.asWorld();
    let lagged = 0;
    setWorld({
      ...real,
      events: {
        ...real.events,
        listByCorrelationId: async (params) => {
          if (params.correlationId === conflicted && lagged++ === 0) {
            return { data: [], cursor: null, hasMore: false };
          }
          return real.events.listByCorrelationId(params);
        },
      },
    } as World);

    await world.deliver(start);
    expect(lagged).toBeGreaterThan(0);
    await world.runUntilIdle(200);
    expect(await runResult(world)).toBe(SUM);
    expect([...bodies].sort((a, b) => a - b)).toEqual(
      Array.from({ length: FAN }, (_, i) => i)
    );
    expect(messagesWithoutCreation(world)).toEqual([]);
  });
});
