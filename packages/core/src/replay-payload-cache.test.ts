import type { Event, WorkflowRun } from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import { importKey } from './encryption.js';
import {
  ReplayPayloadCache,
  replayPayloadEventKey,
} from './replay-payload-cache.js';
import {
  dehydrateStepReturnValue,
  deserializePreparedReplayPayload,
  prepareReplayPayload,
  type ReplayPayloadPreparer,
} from './serialization.js';

function makeRun(input: unknown): WorkflowRun {
  const now = new Date();
  return {
    runId: 'wrun_cache_test',
    status: 'running',
    deploymentId: 'dpl_test',
    workflowName: 'workflow//test//cache',
    input,
    attributes: {},
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function makeEvents(payloads: unknown[]): Event[] {
  const createdAt = new Date();
  return [
    {
      runId: 'wrun_cache_test',
      eventId: 'evnt_result',
      eventType: 'step_completed',
      correlationId: 'step_result',
      eventData: { result: payloads[0] },
      createdAt,
    },
    {
      runId: 'wrun_cache_test',
      eventId: 'evnt_error',
      eventType: 'step_failed',
      correlationId: 'step_error',
      eventData: { error: payloads[1] },
      createdAt,
    },
    {
      runId: 'wrun_cache_test',
      eventId: 'evnt_hook',
      eventType: 'hook_received',
      correlationId: 'hook_payload',
      eventData: { payload: payloads[2] },
      createdAt,
    },
  ];
}

describe('ReplayPayloadCache', () => {
  it('prepares a streamed event as soon as its deferred key resolves', async () => {
    const payload = new Uint8Array([1]);
    let resolveKey!: (key: undefined) => void;
    const key = new Promise<undefined>((resolve) => {
      resolveKey = resolve;
    });
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(key, preparer);
    const [event] = makeEvents([payload]);

    cache.prepareEvent(event);
    expect(preparer).not.toHaveBeenCalled();

    resolveKey(undefined);
    await expect(
      cache.prepareEventPayload(replayPayloadEventKey(event), 'result', payload)
    ).resolves.toEqual({ data: payload });
    expect(preparer).toHaveBeenCalledOnce();
  });

  it('deduplicates preparation and accepts a synchronous preparer', async () => {
    const payload = new Uint8Array([1]);
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(undefined, preparer);

    const first = cache.prepareEventPayload('evnt_one', 'result', payload);
    const second = cache.prepareEventPayload('evnt_one', 'result', payload);

    expect(first).toBe(second);
    await expect(first).resolves.toEqual({ data: payload });
    expect(preparer).toHaveBeenCalledOnce();
  });

  it('keeps a failed prewarm until its consumer observes it, then retries', async () => {
    const payload = new Uint8Array([1]);
    const run = makeRun(payload);
    const preparer = vi
      .fn<ReplayPayloadPreparer>()
      .mockRejectedValueOnce(new Error('decrypt failed'))
      .mockReturnValueOnce({ data: payload });
    const cache = new ReplayPayloadCache(undefined, preparer);

    await cache.prewarm(run, []);
    await expect(cache.prepareWorkflowInput(run)).rejects.toThrow(
      'decrypt failed'
    );
    expect(preparer).toHaveBeenCalledOnce();

    await expect(cache.prepareWorkflowInput(run)).resolves.toEqual({
      data: payload,
    });
    expect(preparer).toHaveBeenCalledTimes(2);
  });

  it('prepares a skipped checkpoint-prefix payload when replay requests it', async () => {
    const [prefix, suffix] = [new Uint8Array([1]), new Uint8Array([2])];
    const run = makeRun(null);
    const events = makeEvents([prefix, suffix]);
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(undefined, preparer);

    await cache.prewarm(run, events, 1);
    await cache.prewarm(run, events);
    expect(preparer.mock.calls.map(([value]) => value)).toEqual([suffix]);

    await expect(
      cache.prepareEventPayload(
        replayPayloadEventKey(events[0]),
        'result',
        prefix
      )
    ).resolves.toEqual({ data: prefix });
    expect(preparer.mock.calls.map(([value]) => value)).toEqual([
      suffix,
      prefix,
    ]);
  });

  it('prewarms workflow, step, error, and hook payloads concurrently', async () => {
    const payloads = [0, 1, 2, 3].map((value) => new Uint8Array([value]));
    const resolvers: Array<() => void> = [];
    const preparer = vi.fn<ReplayPayloadPreparer>(
      (value) =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ data: value }));
        })
    );
    const cache = new ReplayPayloadCache(undefined, preparer);
    const run = makeRun(payloads[0]);
    const events = makeEvents(payloads.slice(1));

    const warming = cache.prewarm(run, events);
    await Promise.resolve();
    expect(preparer).toHaveBeenCalledTimes(4);
    for (const resolve of resolvers.reverse()) resolve();
    await warming;

    const allSettled = vi.spyOn(Promise, 'allSettled');
    await cache.prewarm(run, events);
    expect(preparer).toHaveBeenCalledTimes(4);
    expect(allSettled).toHaveBeenLastCalledWith([]);
    allSettled.mockRestore();
  });

  it('caches real decrypt/decompress output but revives fresh objects', async () => {
    const key = await importKey(new Uint8Array(32).fill(7));
    const serialized = await dehydrateStepReturnValue(
      { count: 0, text: 'compressible'.repeat(200) },
      'wrun_cache_test',
      key,
      [],
      globalThis,
      false,
      false,
      true
    );
    const preparer = vi.fn<ReplayPayloadPreparer>(prepareReplayPayload);
    const cache = new ReplayPayloadCache(key, preparer);

    const prepared = await cache.prepareEventPayload(
      'evnt_encrypted',
      'result',
      serialized
    );
    const samePrepared = await cache.prepareEventPayload(
      'evnt_encrypted',
      'result',
      serialized
    );
    const first = deserializePreparedReplayPayload(prepared) as {
      count: number;
    };
    first.count = 99;
    const second = deserializePreparedReplayPayload(samePrepared) as {
      count: number;
    };

    expect(preparer).toHaveBeenCalledOnce();
    expect(second).not.toBe(first);
    expect(second.count).toBe(0);
  });

  it('rescans events inserted by an authoritative log replacement', async () => {
    const payloads = [0, 1, 2].map((value) => new Uint8Array([value]));
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(undefined, preparer);
    const run = makeRun(undefined);
    const [first, missing, second] = makeEvents(payloads);

    await cache.prewarm(run, [first, second]);
    expect(preparer).toHaveBeenCalledTimes(2);

    await cache.prewarm(run, [first, missing, second]);
    expect(preparer).toHaveBeenCalledTimes(2);

    cache.resetScan();
    await cache.prewarm(run, [first, missing, second]);
    expect(preparer).toHaveBeenCalledTimes(3);
    expect(preparer).toHaveBeenLastCalledWith(payloads[1], undefined);
  });

  it('bypasses legacy values and ignores missing event data during prewarm', async () => {
    const legacy = [0, { value: 1 }];
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(undefined, preparer);

    await cache.prepareEventPayload('evnt_legacy', 'result', legacy);
    await cache.prepareEventPayload('evnt_legacy', 'result', legacy);
    expect(preparer).toHaveBeenCalledTimes(2);

    const events = makeEvents([legacy, legacy, legacy]);
    events[2] = { ...events[2], eventData: undefined } as unknown as Event;
    await cache.prewarm(makeRun(legacy), events);
    expect(preparer).toHaveBeenCalledTimes(2);
  });

  it('memoizes primitive step results, including undefined', async () => {
    for (const value of [0, false, '', null, undefined]) {
      const cache = new ReplayPayloadCache(undefined);
      const hydrate = vi.fn().mockResolvedValue(value);

      expect(await cache.getStepResult('evnt_result', hydrate)).toBe(value);
      expect(await cache.getStepResult('evnt_result', hydrate)).toBe(value);
      expect(hydrate).toHaveBeenCalledOnce();
    }
  });

  it('rehydrates mutable step results', async () => {
    const cache = new ReplayPayloadCache(undefined);
    const hydrate = vi.fn().mockImplementation(async () => ({ count: 0 }));

    const first = await cache.getStepResult('evnt_result', hydrate);
    const second = await cache.getStepResult('evnt_result', hydrate);
    expect(hydrate).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
  });

  it('memoizes primitive step results without an arbitrary size cap', async () => {
    const cache = new ReplayPayloadCache(undefined);
    const oversized = 'x'.repeat(4097);
    const hydrate = vi.fn().mockResolvedValue(oversized);

    expect(await cache.getStepResult('evnt_result', hydrate)).toBe(oversized);
    expect(await cache.getStepResult('evnt_result', hydrate)).toBe(oversized);
    expect(hydrate).toHaveBeenCalledOnce();
  });

  it('does not memoize failed step hydration', async () => {
    const cache = new ReplayPayloadCache(undefined);
    const hydrate = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('ok');

    await expect(cache.getStepResult('evnt_result', hydrate)).rejects.toThrow(
      'boom'
    );
    await expect(cache.getStepResult('evnt_result', hydrate)).resolves.toBe(
      'ok'
    );
    expect(hydrate).toHaveBeenCalledTimes(2);
  });

  it("never serves one step's payload to another step's event at the same id", async () => {
    // A run-ahead outcome is prepared at the id of the slot it predicts; when
    // it commits further up, that id belongs to another step's event.
    const predicted = new Uint8Array([1]);
    const committed = new Uint8Array([2]);
    const preparer = vi.fn<ReplayPayloadPreparer>((value) => ({ data: value }));
    const cache = new ReplayPayloadCache(undefined, preparer);
    const speculative = {
      ...makeEvents([predicted])[0],
      correlationId: 'step_ahead',
    } as Event;
    const real = {
      ...makeEvents([committed])[0],
      correlationId: 'step_below',
    } as Event;

    cache.prepareEvent(speculative);
    cache.prepareEvent(real);
    await expect(
      cache.prepareEventPayload(
        replayPayloadEventKey(real),
        'result',
        committed
      )
    ).resolves.toEqual({ data: committed });
    await expect(
      cache.prepareEventPayload(
        replayPayloadEventKey(speculative),
        'result',
        predicted
      )
    ).resolves.toEqual({ data: predicted });
  });

  it("never serves one step's memoized result to another step at the same id", async () => {
    const cache = new ReplayPayloadCache(undefined);
    const ahead = { eventId: 'evnt_result', correlationId: 'step_ahead' };
    const below = { eventId: 'evnt_result', correlationId: 'step_below' };

    await cache.getStepResult(
      replayPayloadEventKey(ahead),
      async () => 'ahead'
    );
    await expect(
      cache.getStepResult(replayPayloadEventKey(below), async () => 'below')
    ).resolves.toBe('below');
  });
});
