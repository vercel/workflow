import { randomBytes } from 'node:crypto';
import {
  type CreateEventParams,
  type CreateEventRequest,
  type Event,
  FIRST_EVENT_SLOT,
  IN_BAND_SEQ_AT_RUN_CREATION,
  slotToEventId,
  type World,
} from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { deriveRunKeyPair } from '../sealed-box.js';
import {
  decrypt,
  deriveRunPayloadKeys,
  encrypt,
  sealTo,
} from '../serialization/encryption.js';
import { encodeWithFormatPrefix } from '../serialization/format.js';
import { SerializationFormat } from '../serialization/types.js';
import {
  planRunUpgradeSeed,
  REPLAY_IDENTITY_CONTEXT_KEY,
  readReplayIdentity,
  replaySeed,
  scopeQueueKeyToRun,
  toSeedRequest,
  writeRunUpgradeSeed,
} from './run-upgrade.js';

const RUN = 'wrun_01JZ0000000000000000000000';
const OLD = 'wrun_01JY0000000000000000000000';

let slot = 0;
function ev(
  eventType: string,
  correlationId?: string,
  eventData?: Record<string, unknown>,
  extra?: Partial<Event>
): Event {
  slot += 1;
  return {
    runId: RUN,
    eventId: slotToEventId(slot),
    eventType,
    createdAt: new Date(1_000 * slot),
    ...(correlationId ? { correlationId } : {}),
    ...(eventData ? { eventData } : {}),
    ...extra,
  } as unknown as Event;
}

const types = (events: Event[]) =>
  events.map(
    (e) => `${e.eventType}${e.correlationId ? `:${e.correlationId}` : ''}`
  );

describe('planRunUpgradeSeed', () => {
  it('copies finished steps, every wait, hook and attribute event, and drops unfinished steps and lifecycle events', () => {
    slot = 0;
    const events = [
      ev('run_created'),
      ev('run_started'),
      ev('step_started', 'step_a', { stepName: 'a', input: new Uint8Array() }),
      ev('step_completed', 'step_a', { result: new Uint8Array() }),
      ev('hook_created', 'hook_h', { token: 't' }),
      ev('hook_received', 'hook_h', { payload: new Uint8Array() }),
      ev('attr_set', undefined, { changes: [], writer: { type: 'workflow' } }),
      ev('step_started', 'step_b', { stepName: 'b', input: new Uint8Array() }),
      ev('step_retrying', 'step_b', { error: new Uint8Array() }),
      ev('wait_created', 'wait_w', { resumeAt: new Date(0) }),
      ev('step_created', 'step_c', { stepName: 'c', input: new Uint8Array() }),
      ev('step_started', 'step_c', { attempt: 1 }),
      ev('step_failed', 'step_c', { error: new Uint8Array() }),
      ev('noop'),
      ev('hook_conflict', 'hook_x', { token: 'x' }),
      ev('run_cancelled'),
    ];
    const plan = planRunUpgradeSeed(OLD, events);
    expect(types(plan.events)).toEqual([
      'step_started:step_a',
      'step_completed:step_a',
      'hook_created:hook_h',
      'hook_received:hook_h',
      'attr_set',
      'wait_created:wait_w',
      'step_created:step_c',
      'step_started:step_c',
      'step_failed:step_c',
    ]);
    expect(plan.droppedStepIds).toEqual(['step_b']);
  });

  it('writes events in the order the workflow consumed them, not slot order', () => {
    slot = 0;
    const events = [
      ev('run_created'),
      ev('run_started'),
      ev('step_started', 'step_a', { stepName: 'a', input: new Uint8Array() }),
      // Slot 4 landed while the run-ahead write at slot 5 was in flight; the
      // workflow consumed slot 5 first (its mark is 3).
      ev('hook_received', 'hook_h', { payload: new Uint8Array() }),
      ev(
        'step_completed',
        'step_a',
        { result: new Uint8Array() },
        {
          consumedThrough: 3,
        }
      ),
    ];
    expect(types(planRunUpgradeSeed(OLD, events).events)).toEqual([
      'step_started:step_a',
      'step_completed:step_a',
      'hook_received:hook_h',
    ]);
  });

  it.each([
    ['rate limit events', [ev('rate_created', 'rate_r', {})], /rateLimit/],
    [
      'a hook another run took over',
      [
        ev('hook_disposed', 'hook_h', {
          forceClaimedBy: { runId: RUN, hookId: 'hook_z' },
        }),
      ],
      /took over/,
    ],
    [
      'an open hook that keeps its token past the run',
      [
        ev('hook_created', 'hook_h', {
          token: 't',
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        }),
      ],
      /minRetention/,
    ],
  ])('refuses a history with %s', (_, events, message) => {
    expect(() => planRunUpgradeSeed(OLD, events as Event[])).toThrow(message);
  });

  it('accepts a retained hook that was disposed or whose retention ended', () => {
    slot = 0;
    expect(() =>
      planRunUpgradeSeed(OLD, [
        ev('hook_created', 'hook_a', {
          token: 'a',
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        }),
        ev('hook_disposed', 'hook_a'),
        ev('hook_created', 'hook_b', {
          token: 'b',
          tokenRetentionUntil: new Date(Date.now() - 1),
        }),
      ])
    ).not.toThrow();
  });
});

describe('toSeedRequest', () => {
  it("strips the old run's message ids and latency telemetry", async () => {
    slot = 0;
    const request = await toSeedRequest(
      ev('step_completed', 'step_a', {
        stepName: 'a',
        result: new Uint8Array([1]),
        ttfs: 5,
        stso: 1,
        optimizations: ['turbo'],
      }),
      undefined,
      undefined
    );
    expect(request).toMatchObject({
      eventType: 'step_completed',
      correlationId: 'step_a',
      eventData: { stepName: 'a', result: new Uint8Array([1]) },
    });
    expect(Object.keys(request.eventData ?? {})).toEqual([
      'stepName',
      'result',
    ]);

    const wait = await toSeedRequest(
      ev('wait_created', 'wait_w', {
        resumeAt: new Date(5),
        creatorMessageId: 'msg_old',
      }),
      undefined,
      undefined
    );
    expect(wait.eventData).toEqual({ resumeAt: new Date(5) });
  });

  it("re-encrypts the old run's payloads, sealed ones included, for the new run", async () => {
    const oldKeys = await deriveRunPayloadKeys(randomBytes(32));
    const newMaterial = randomBytes(32);
    const newKeys = await deriveRunPayloadKeys(newMaterial);
    const plaintext = encodeWithFormatPrefix(
      SerializationFormat.DEVALUE_V1,
      new TextEncoder().encode('"hello"')
    );
    const ownPayload = (await encrypt(plaintext, oldKeys)) as Uint8Array;
    const sealedToOld = (await encrypt(
      plaintext,
      sealTo(oldKeys.keyPair.publicKey)
    )) as Uint8Array;

    for (const targetKey of [
      newKeys,
      // A cross-deployment start only holds the new run's public key.
      sealTo((await deriveRunKeyPair(newMaterial)).publicKey),
    ]) {
      const request = await toSeedRequest(
        ev('hook_received', 'hook_h', { payload: sealedToOld }),
        oldKeys,
        targetKey
      );
      const payload = (request.eventData as { payload: Uint8Array }).payload;
      expect(await decrypt(payload, newKeys)).toEqual(plaintext);
      await expect(decrypt(payload, oldKeys)).rejects.toThrow();

      const step = await toSeedRequest(
        ev('step_completed', 'step_a', { result: ownPayload }),
        oldKeys,
        targetKey
      );
      expect(
        await decrypt(
          (step.eventData as { result: Uint8Array }).result,
          newKeys
        )
      ).toEqual(plaintext);
    }

    // Plaintext is copied as it is.
    const plain = await toSeedRequest(
      ev('step_completed', 'step_a', { result: plaintext }),
      oldKeys,
      newKeys
    );
    expect((plain.eventData as { result: Uint8Array }).result).toBe(plaintext);
  });
});

describe('replay identity', () => {
  const upgraded = {
    runId: RUN,
    deploymentId: 'dpl_new',
    executionContext: {
      [REPLAY_IDENTITY_CONTEXT_KEY]: { runId: OLD, deploymentId: 'dpl_old' },
    },
  };

  it("seeds an upgraded run from its predecessor's identity, and any other run from its own", () => {
    expect(readReplayIdentity(upgraded)).toEqual({
      runId: OLD,
      deploymentId: 'dpl_old',
    });
    expect(readReplayIdentity({ runId: RUN, deploymentId: 'dpl_new' })).toEqual(
      { runId: RUN, deploymentId: 'dpl_new' }
    );
    // A malformed marker replays the run as itself.
    expect(
      readReplayIdentity({
        runId: RUN,
        deploymentId: 'dpl_new',
        executionContext: {
          [REPLAY_IDENTITY_CONTEXT_KEY]: { runId: 'nope', deploymentId: 'x' },
        },
      })
    ).toEqual({ runId: RUN, deploymentId: 'dpl_new' });
    expect(replaySeed(readReplayIdentity(upgraded), 'wf')).toBe(
      `${OLD}:wf:dpl_old`
    );
  });

  it('scopes queue keys to an upgraded run only', () => {
    expect(scopeQueueKeyToRun(upgraded, 'wait:x')).toBe(`${RUN}:wait:x`);
    expect(
      scopeQueueKeyToRun({ runId: RUN, executionContext: {} }, 'wait:x')
    ).toBe('wait:x');
    expect(scopeQueueKeyToRun(undefined, 'wait:x')).toBe('wait:x');
  });
});

describe('writeRunUpgradeSeed', () => {
  it('writes in-band behind the fence, with the slot snapshot each write needs', async () => {
    // A fresh run's log holds only `run_created`, at the first slot.
    let lastSlot = FIRST_EVENT_SLOT;
    const calls: { request: CreateEventRequest; params?: CreateEventParams }[] =
      [];
    const world = {
      events: {
        create: async (
          _runId: string,
          request: CreateEventRequest,
          params?: CreateEventParams
        ) => {
          calls.push({ request, params });
          lastSlot += 1;
          return {
            allocated: 1,
            event: {
              runId: RUN,
              eventId: slotToEventId(lastSlot),
              eventType: request.eventType,
              createdAt: new Date(),
            } as Event,
          };
        },
      },
    } as unknown as World;
    const occurredAt = new Date(5_000);
    const seed = [
      { eventType: 'wait_created', correlationId: 'wait_1' },
      { eventType: 'wait_completed', correlationId: 'wait_1' },
    ].map((request) => ({
      request: request as CreateEventRequest,
      occurredAt,
    }));

    await writeRunUpgradeSeed(world, RUN, seed);

    expect(calls.map((c) => c.request.eventType)).toEqual([
      'run_started',
      'wait_created',
      'wait_completed',
    ]);
    calls.forEach(({ params }, i) => {
      expect(params?.inBand).toBe(true);
      expect(params?.expectedSeqInBand).toBe(IN_BAND_SEQ_AT_RUN_CREATION + i);
      // Every write had seen every slot before its own.
      expect(params?.eventCount).toBe(FIRST_EVENT_SLOT + i);
    });
    expect(calls[0]?.params?.occurredAt).toBeUndefined();
    expect(calls[1]?.params?.occurredAt).toBe(occurredAt);
  });
});
