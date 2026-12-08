import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import { getInlineStepDeadlineMarginMs } from './deadline.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const INLINE_WINDOW_MS = 120_000;

let bodies = 0;

registerStepFunction('imo_victim', async () => {
  bodies++;
  return 'done';
});

registerStepFunction('imo_after', async (value: string) => `${value}, after`);

const workflowCode = `const victim = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("imo_victim");
  const after = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("imo_after");
  async function workflow() {
    return await after(await victim());
  }${registerWorkflow()}`;

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
});

describe.each([
  'node',
  'quickjs',
] as const)('a redelivery that finds an open inline step (%s engine)', (engine) => {
  it.each([
    ['unset', undefined],
    ['zero', '0'],
    ['negative', '-1'],
    ['not a number', 'soon'],
    ['the whole window', String(INLINE_WINDOW_MS)],
    ['past the window', String(INLINE_WINDOW_MS * 30)],
  ])('runs it again with the margin %s', async (_, margin) => {
    bodies = 0;
    vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(INLINE_WINDOW_MS));
    let died = false;
    const { world, start } = await setupOrchestratorRun(
      workflowCode,
      [],
      {
        async beforeCreate(data) {
          if (!died && data.eventType === 'step_completed') {
            died = true;
            throw new Error('invocation died');
          }
        },
      },
      engine
    );

    // crash
    await world.deliver(start).catch(() => {});
    expect(died).toBe(true);
    expect(eventsOf(world, 'step_started')).toHaveLength(1);

    // redeliver
    if (margin !== undefined) {
      vi.stubEnv('WORKFLOW_INLINE_STEP_DEADLINE_MARGIN_MS', margin);
    }
    world.held.length = 0;
    await world.deliver({ ...start, deliveryCount: 2 });
    await world.runUntilIdle();

    expect(bodies).toBe(2);
    // The open step runs again inline: it is not moved to its own message.
    expect(eventsOf(world, 'step_retrying')).toHaveLength(0);
    // A step created inside the margin is still queued, so it is the only
    // one with a `step_created` (an inline step's creation is its start).
    const insideMargin =
      getInlineStepDeadlineMarginMs({
        WORKFLOW_INLINE_STEP_DEADLINE_MARGIN_MS: margin,
      }) >= INLINE_WINDOW_MS;
    expect(eventsOf(world, 'step_created')).toHaveLength(insideMargin ? 1 : 0);
    expect(await runResult(world)).toBe('done, after');
  });
});
