import assert from 'node:assert/strict';
import { RetryableError, ThrottleError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type { Event } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  creationsOf,
  dataOf,
  eventsOf,
  orchestratorMessagesOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
  stepMessagesOf,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

let monitorEntered = withResolvers<void>();
let releaseMonitor = withResolvers<void>();
let childEntered = withResolvers<void>();
const bodyCalls: string[] = [];
let failParentOnce = false;
let monitorAborted = false;
const children: { input: unknown; at: number }[] = [];

registerStepFunction('backoff_monitor', async (signal?: AbortSignal) => {
  bodyCalls.push('monitor');
  monitorEntered.resolve();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      releaseMonitor.promise,
      new Promise<void>((resolve) => {
        onAbort = () => {
          monitorAborted = true;
          resolve();
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  return 'monitor';
});
registerStepFunction('backoff_parent', async (input: string) => {
  bodyCalls.push('parent');
  if (failParentOnce) {
    failParentOnce = false;
    throw new RetryableError('body retry after an admitted start', {
      retryAfter: new Date(Date.now() - 1_000),
    });
  }
  return input;
});
registerStepFunction('backoff_child', async (input: string) => {
  bodyCalls.push('child');
  children.push({ input, at: Date.now() });
  childEntered.resolve();
  return input;
});

const workflow = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const monitor = step("backoff_monitor");
  const parent = step("backoff_parent");
  const child = step("backoff_child");
  async function workflow() {
    return await Promise.all([
      monitor(),
      parent("original input").then(child),
    ]);
  }${registerWorkflow()}`;

/** A real refusal before any event for the parent's first start is written. */
function refuseFirstParent(seconds: number) {
  const attempts: number[] = [];
  return {
    attempts,
    options: {
      noBatch: true,
      subscribe: true,
      beforeCreate(data: {
        eventType: string;
        eventData?: Record<string, unknown>;
      }) {
        if (
          data.eventType !== 'step_started' ||
          data.eventData?.stepName !== 'backoff_parent'
        )
          return;
        attempts.push(Date.now());
        if (attempts.length === 1) {
          throw new ThrottleError('quota refused before creation', {
            retryAfter: seconds,
          });
        }
      },
    },
  };
}

async function beforeTimeout(
  promise: Promise<unknown>,
  ms: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

beforeEach(() => {
  monitorEntered = withResolvers<void>();
  releaseMonitor = withResolvers<void>();
  childEntered = withResolvers<void>();
  bodyCalls.length = 0;
  children.length = 0;
  failParentOnce = false;
  monitorAborted = false;
  vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
  vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '4');
  vi.stubEnv('WORKFLOW_INLINE_STEP_DEADLINE_MARGIN_MS', '0');
});

afterEach(() => {
  releaseMonitor.resolve();
  setWorld(undefined);
  vi.unstubAllEnvs();
});

describe.each([
  'node',
  'quickjs',
] as const)('throttled inline starts (%s engine)', (engine) => {
  // @lat: [[architecture#Architecture#Workflow execution model#Inline start backoff]]
  it.each([
    { noBatch: true, refusals: 1, subscribe: true },
    { noBatch: false, refusals: 1, subscribe: true },
    { noBatch: false, refusals: 1, subscribe: false },
    { noBatch: true, refusals: 2, subscribe: true },
    { noBatch: false, refusals: 2, subscribe: true },
  ])('retries an uncreated start while a sibling body is still in flight (%j)', async ({
    noBatch,
    refusals,
    subscribe,
  }) => {
    const attempts: number[] = [];
    const refuse = (data: { eventType: string; eventData?: object }) => {
      if (
        data.eventType !== 'step_started' ||
        (data.eventData as { stepName?: string })?.stepName !== 'backoff_parent'
      )
        return false;
      attempts.push(Date.now());
      return attempts.length <= refusals;
    };
    const { world, start } = await setupOrchestratorRun(
      workflow,
      [],
      {
        noBatch,
        subscribe,
        beforeCreate(data, _params, source) {
          if (!source?.batch && refuse(data)) {
            throw new ThrottleError('quota refused before creation', {
              retryAfter: 1,
            });
          }
        },
        refuseBatchItem: (data) =>
          refuse(data) ? { status: 429, error: 'quota' } : undefined,
      },
      engine
    );
    const delivery = world.deliver(start);
    let childBeforeRelease = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await monitorEntered.promise;
      childBeforeRelease = await Promise.race([
        childEntered.promise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 4_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }

    expect(childBeforeRelease).toBe(true);
    expect(attempts).toHaveLength(refusals + 1);
    for (let index = 1; index < attempts.length; index++) {
      expect(attempts[index] - attempts[index - 1]).toBeGreaterThanOrEqual(
        1_000
      );
    }
    expect(bodyCalls.sort()).toEqual(['child', 'monitor', 'parent']);
    expect(creationsOf(world)).toHaveLength(3);
    expect(
      eventsOf(world, 'step_started').map((e) => dataOf(e)?.attempt)
    ).toEqual([1, 1, 1]);
    expect(stepMessagesOf(world)).toEqual([]);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toEqual(['monitor', 'original input']);
  });

  it.each([
    'hook',
    'watchdog',
  ] as const)('processes a %s and aborts a running sibling during a start cooldown', async (source) => {
    const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
        const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
        const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
        async function workflow() {
          const controller = new AbortController();
          const trigger = ${source === 'hook' ? 'createHook({ token: "backoff-hook" })' : 'sleep("200ms")'};
          const winner = await Promise.race([
            step("backoff_monitor")(controller.signal),
            step("backoff_parent")("parent"),
            trigger.then(() => step("backoff_child")("${source}")),
          ]);
          controller.abort("control won");
          return winner;
        }${registerWorkflow()}`;
    const refusal = refuseFirstParent(5);
    const { world, runId, start } = await setupOrchestratorRun(
      code,
      [],
      refusal.options,
      engine
    );
    const delivery = world.deliver(start);
    let responsive = false;
    try {
      await monitorEntered.promise;
      await vi.waitFor(() => expect(refusal.attempts).toHaveLength(1));
      if (source === 'hook') {
        const hook = eventsOf(world, 'hook_created').find(
          (e) => dataOf(e)?.token === 'backoff-hook'
        );
        assert(hook);
        world.appendOutOfBand({
          eventType: 'hook_received',
          correlationId: hook.correlationId,
          eventData: {
            token: 'backoff-hook',
            payload: await dehydrateStepReturnValue(
              'callback',
              runId,
              undefined
            ),
          },
        } as Partial<Event>);
      }
      responsive = await beforeTimeout(childEntered.promise, 1_000);
      if (responsive) await vi.waitFor(() => expect(monitorAborted).toBe(true));
    } finally {
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }
    expect(responsive).toBe(true);
    expect(refusal.attempts).toHaveLength(1);
    expect(bodyCalls).not.toContain('parent');
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toBe(source);
  });

  it('retains background retry ownership after a refused start eventually runs and its body retries', async () => {
    failParentOnce = true;
    const refusal = refuseFirstParent(1);
    const { world, start } = await setupOrchestratorRun(
      workflow,
      [],
      refusal.options,
      engine
    );
    const delivery = world.deliver(start);
    let responsive = false;
    try {
      await monitorEntered.promise;
      let retry: (typeof world.held)[number] | undefined;
      await vi.waitFor(
        () => {
          retry = world.held.find(
            (held) => (held.message as { stepId?: string }).stepId !== undefined
          );
          expect(retry).toBeDefined();
        },
        { timeout: 3_000 }
      );
      assert(retry);
      await world.deliver(retry);
      responsive = await beforeTimeout(childEntered.promise, 1_000);
    } finally {
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }
    expect(responsive).toBe(true);
    const starts = eventsOf(world, 'step_started').filter(
      (e) => dataOf(e)?.stepName === 'backoff_parent'
    );
    expect(starts.map((e) => dataOf(e)?.attempt)).toEqual([1, 2]);
    expect(new Set(starts.map((e) => e.correlationId)).size).toBe(1);
    expect(stepMessagesOf(world)).toHaveLength(1);
    expect(bodyCalls.filter((name) => name === 'parent')).toHaveLength(2);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(await runResult(world)).toEqual(['monitor', 'original input']);
  });

  it('does not restart a refused body after run cancellation during its cooldown', async () => {
    const refusal = refuseFirstParent(1);
    const { world, start } = await setupOrchestratorRun(
      workflow,
      [],
      refusal.options,
      engine
    );
    const delivery = world.deliver(start);
    try {
      await monitorEntered.promise;
      await vi.waitFor(() => expect(refusal.attempts).toHaveLength(1));
      world.appendOutOfBand({ eventType: 'run_cancelled' } as Partial<Event>);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    } finally {
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }
    expect(bodyCalls).toEqual(['monitor']);
    expect(refusal.attempts).toHaveLength(1);
    expect(eventsOf(world, 'run_cancelled')).toHaveLength(1);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
  });

  it('retries different refused starts at their own deadlines while a sibling runs', async () => {
    const attempts = new Map<string, number[]>();
    const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
        async function workflow() {
          return await Promise.all([
            step("backoff_monitor")(),
            ...["first", "second"].map((value) => step("backoff_parent")(value).then(step("backoff_child"))),
          ]);
        }${registerWorkflow()}`;
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      {
        noBatch: true,
        subscribe: true,
        beforeCreate(data) {
          if (
            data.eventType !== 'step_started' ||
            data.eventData?.stepName !== 'backoff_parent'
          )
            return;
          const id = (data as { correlationId: string }).correlationId;
          const previous = attempts.get(id) ?? [];
          previous.push(Date.now());
          attempts.set(id, previous);
          if (previous.length === 1) {
            throw new ThrottleError('quota', { retryAfter: attempts.size });
          }
        },
      },
      engine
    );
    const delivery = world.deliver(start);
    let responsive = false;
    try {
      await monitorEntered.promise;
      responsive = await beforeTimeout(
        (async () => {
          await vi.waitFor(() => expect(children).toHaveLength(2), {
            timeout: 3_500,
          });
        })(),
        4_000
      );
    } finally {
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }
    expect(responsive).toBe(true);
    const [first, second] = [...attempts.values()];
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    assert(first && second);
    expect(first[1] - first[0]).toBeGreaterThanOrEqual(1_000);
    expect(second[1] - second[0]).toBeGreaterThanOrEqual(2_000);
    expect(children.map((entry) => entry.input)).toEqual(['first', 'second']);
    expect(children[0]?.at).toBeLessThan(second[1]);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(await runResult(world)).toEqual(['monitor', 'first', 'second']);
  });

  it('hands off only the remaining backoff once the last sibling body settles, then replays once', async () => {
    const refusal = refuseFirstParent(2);
    const { world, start } = await setupOrchestratorRun(
      workflow,
      [],
      refusal.options,
      engine
    );
    const delivery = world.deliver(start);
    await monitorEntered.promise;
    await vi.waitFor(() => expect(refusal.attempts).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    releaseMonitor.resolve();
    const result = await delivery;
    const delay =
      (result as { timeoutSeconds?: number } | undefined)?.timeoutSeconds ??
      orchestratorMessagesOf(world).find(
        (call) => call.opts?.delaySeconds !== undefined
      )?.opts?.delaySeconds;
    expect(delay).toBe(1);
    expect(bodyCalls).toEqual(['monitor']);
    await new Promise((resolve) => setTimeout(resolve, Number(delay) * 1_000));
    await world.runUntilIdle();
    expect(refusal.attempts).toHaveLength(2);
    expect(refusal.attempts[1] - refusal.attempts[0]).toBeGreaterThanOrEqual(
      2_000
    );
    expect(bodyCalls.sort()).toEqual(['child', 'monitor', 'parent']);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(creationsOf(world)).toHaveLength(3);
    expect(await runResult(world)).toEqual(['monitor', 'original input']);
  });

  it('keeps the refused start input when another workflow branch mutates its argument during cooldown', async () => {
    const refusal = refuseFirstParent(1);
    const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
        const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
        async function workflow() {
          const input = { value: "original input" };
          return await Promise.all([
            step("backoff_monitor")(),
            step("backoff_parent")(input).then(step("backoff_child")),
            sleep("100ms").then(() => { input.value = "changed"; return "mutated"; }),
          ]);
        }${registerWorkflow()}`;
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      refusal.options,
      engine
    );
    const delivery = world.deliver(start);
    let responsive = false;
    try {
      await monitorEntered.promise;
      responsive = await beforeTimeout(childEntered.promise, 3_000);
    } finally {
      releaseMonitor.resolve();
      await delivery;
      await world.runUntilIdle();
    }
    expect(responsive).toBe(true);
    expect(await runResult(world)).toEqual([
      'monitor',
      { value: 'original input' },
      'mutated',
    ]);
    expect(creationsOf(world)).toHaveLength(3);
  });
});
