import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  ABORT_HOOK_TOKEN_PREFIX,
  HOOK_RESUME_IN_BAND_ONLY_CODE,
  IN_BAND_ONLY_ABORT_ID_PREFIX,
} from '../abort-tokens.js';
import type {
  AnyEventRequest,
  CreateEventParams,
  EventResult,
} from '../events.js';
import type { Storage, WorldCapabilities } from '../interfaces.js';
import { eventIdToSlot } from '../slot-identity.js';
import {
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
} from '../spec-version.js';

/**
 * Conformance for the in-band writer fence a World that creates spec 9 runs
 * implements (see `Storage['events']` and `CreateEventParams.inBand`).
 *
 * What every such World must agree on, whatever it stores the count in:
 *
 * - It declares `capabilities.inBandFence`, without which the runtime refuses
 *   it.
 * - `list` returns `snapshot: { seq, seqInBand }`, and a new run holds one
 *   in-band position (`run_created`'s), which `atRunCreation` names.
 * - An in-band write at the current count is accepted and advances it by one.
 * - A stale in-band write is refused with `InBandSupersededError` (412,
 *   `in-band-superseded`) and allocates nothing: the log and the counts are
 *   unchanged, and the next accepted write takes the very next slot.
 * - Out-of-band writes move `seq` and never `seqInBand`.
 * - Of several concurrent in-band writers holding the same count, exactly one
 *   wins.
 * - An in-band write with no expected count is refused with a 400.
 * - The single-orchestrator step bookkeeping (`inline`, `creatorMessageId`,
 *   `stepName`, `attempt`) survives the round trip, including the
 *   `creatorMessageId` of an inline step's `step_retrying`.
 * - An in-band write is stored with the `occurredAt` it was sent with as its
 *   `createdAt`.
 * - An out-of-band `wait_completed` is refused with a 409
 *   (`wait-completion-in-band-only`) and allocates nothing: only the
 *   orchestrator completes a spec 9 run's waits.
 * - An out-of-band `hook_received` for the hook of an in-band-only
 *   `AbortController` (token `abrt_inband_{ulid}`) is refused with a 409
 *   (`hook-resume-in-band-only`) and allocates nothing: only the orchestrator
 *   resumes it on a spec 9 run. Other hooks, and the same hook on an earlier
 *   run, still take one.
 *
 * Import it from a World's own test file (by relative path, like the other
 * test-support modules) and call it at module level.
 *
 * The rules come from "The in-band fence" and "Implementing spec 9 in a World"
 * in `packages/core/src/runtime/spec9/README.md`.
 */
export interface InBandFenceConformanceOptions {
  /** Describe-block name, usually the World's name. */
  name: string;
  /** The events storage under test. Called once per test. */
  events: () => Storage['events'];
  /** The capabilities the World under test declares (`World.capabilities`). */
  capabilities: () => WorldCapabilities | undefined;
  /** A run id for `run_created`, or `null` when the World mints it. */
  newRunId: () => string | null;
  /** In-band positions a new run holds (the World's documented initial count). */
  atRunCreation: number;
  /**
   * A second events storage over the same backing data as the one passed in
   * (for example a second instance on the same data directory or database),
   * to check that the fence is shared between instances. Omit when the World
   * cannot have two instances over one store.
   */
  secondEvents?: (first: Storage['events']) => Storage['events'];
  /** How many concurrent writers to race. Defaults to 8. */
  concurrentWriters?: number;
}

const SPEC = SPEC_VERSION_SINGLE_ORCHESTRATOR;

/**
 * `@workflow/world` cannot depend on `@workflow/errors`, so errors are
 * recognized the way their own `is()` guards do it: by name.
 */
function errorNamed(value: unknown, name: string): boolean {
  return value instanceof Error && value.name === name;
}

const isSuperseded = (value: unknown) =>
  errorNamed(value, 'InBandSupersededError');

/** `create` without its overloads, so a test can pass any request. */
type CreateAny = (
  runId: string | null,
  data: AnyEventRequest,
  params?: CreateEventParams
) => Promise<EventResult>;

export function inBandFenceConformance(
  options: InBandFenceConformanceOptions
): void {
  const { atRunCreation } = options;

  async function createRun(events: Storage['events']) {
    const result = await (events.create as CreateAny)(
      options.newRunId() ?? '',
      {
        eventType: 'run_created',
        specVersion: SPEC,
        eventData: {
          deploymentId: 'dpl_fence_conformance',
          workflowName: 'fenceConformance',
          input: new Uint8Array([1]),
        },
      } as AnyEventRequest
    );
    const runId = result.event?.runId ?? result.run?.runId;
    expect(typeof runId).toBe('string');
    return runId as string;
  }

  async function load(events: Storage['events'], runId: string) {
    const page = await events.list({ runId });
    return {
      snapshot: page.snapshot,
      slots: page.data.map((event) => eventIdToSlot(event.eventId)),
    };
  }

  const waitCreated = (correlationId: string) =>
    ({
      eventType: 'wait_created',
      correlationId,
      specVersion: SPEC,
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    }) as AnyEventRequest;

  const attrSet = (value: string) =>
    ({
      eventType: 'attr_set',
      specVersion: SPEC,
      eventData: {
        changes: [{ key: 'k', value }],
        writer: { type: 'workflow' },
      },
    }) as AnyEventRequest;

  const runStarted = {
    eventType: 'run_started',
    specVersion: SPEC,
  } as AnyEventRequest;

  const uniqueId = (prefix: string) =>
    `${prefix}_${randomUUID().replaceAll('-', '')}`;

  /** 26 characters of the ULID alphabet, which hexadecimal digits belong to. */
  const ulidBody = () =>
    randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase();

  const hookCreated = (
    correlationId: string,
    token: string,
    specVersion = SPEC
  ) =>
    ({
      eventType: 'hook_created',
      correlationId,
      specVersion,
      eventData: { token, isSystem: token.startsWith(ABORT_HOOK_TOKEN_PREFIX) },
    }) as AnyEventRequest;

  const hookReceived = (
    correlationId: string,
    token: string,
    specVersion = SPEC
  ) =>
    ({
      eventType: 'hook_received',
      correlationId,
      specVersion,
      eventData: { token, payload: new Uint8Array([1]) },
    }) as AnyEventRequest;

  describe(`in-band fence conformance (${options.name})`, () => {
    test('declares the in-band fence capability', () => {
      expect(options.capabilities()?.inBandFence).toBe(true);
    });

    test('a new run holds run_created as its one in-band position', async () => {
      const events = options.events();
      const runId = await createRun(events);
      expect(await load(events, runId)).toEqual({
        snapshot: { seq: 1, seqInBand: atRunCreation },
        slots: [1],
      });
    });

    test('accepts an in-band write at the current count and advances it by one', async () => {
      const events = options.events();
      const runId = await createRun(events);
      await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      await (events.create as CreateAny)(runId, waitCreated(uniqueId('wait')), {
        inBand: true,
        expectedSeqInBand: atRunCreation + 1,
      });
      expect(await load(events, runId)).toEqual({
        snapshot: { seq: 3, seqInBand: atRunCreation + 2 },
        slots: [1, 2, 3],
      });
    });

    test('refuses a stale in-band write and allocates nothing', async () => {
      const events = options.events();
      const runId = await createRun(events);
      await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      const before = await load(events, runId);
      const waitId = uniqueId('wait');

      const error = await (events.create as CreateAny)(
        runId,
        waitCreated(waitId),
        {
          inBand: true,
          expectedSeqInBand: atRunCreation,
        }
      ).catch((err: unknown) => err);

      expect(isSuperseded(error)).toBe(true);
      expect(error).toMatchObject({ status: 412 });
      expect(await load(events, runId)).toEqual(before);
      // The current writer can still write the same entity, into the very
      // next slot: the refusal left neither a hole nor an entity behind.
      const next = await (events.create as CreateAny)(
        runId,
        waitCreated(waitId),
        {
          inBand: true,
          expectedSeqInBand: before.snapshot?.seqInBand,
        }
      );
      expect(eventIdToSlot(next.event?.eventId ?? '')).toBe(
        (before.snapshot?.seq ?? 0) + 1
      );
    });

    test('out-of-band writes move seq and leave seqInBand alone', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const before = await load(events, runId);
      await (events.create as CreateAny)(runId, attrSet('a'), {
        inBand: false,
      });
      await (events.create as CreateAny)(runId, attrSet('b'));
      const after = await load(events, runId);
      expect(after.snapshot).toEqual({
        seq: (before.snapshot?.seq ?? 0) + 2,
        seqInBand: before.snapshot?.seqInBand,
      });
      await expect(
        (events.create as CreateAny)(runId, runStarted, {
          inBand: true,
          expectedSeqInBand: before.snapshot?.seqInBand,
        })
      ).resolves.toBeDefined();
    });

    test('refuses an out-of-band wait_completed and allocates nothing', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const waitId = uniqueId('wait');
      await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      await (events.create as CreateAny)(runId, waitCreated(waitId), {
        inBand: true,
        expectedSeqInBand: atRunCreation + 1,
      });
      const before = await load(events, runId);
      const waitCompleted = {
        eventType: 'wait_completed',
        correlationId: waitId,
        specVersion: SPEC,
        eventData: { resumeAt: new Date() },
      } as AnyEventRequest;

      const error = await (events.create as CreateAny)(runId, waitCompleted, {
        inBand: false,
      }).catch((err: unknown) => err);

      expect(error).toMatchObject({
        status: 409,
        code: 'wait-completion-in-band-only',
      });
      expect(await load(events, runId)).toEqual(before);
      // The orchestrator still completes it, at the very next slot.
      const completed = await (events.create as CreateAny)(
        runId,
        waitCompleted,
        { inBand: true, expectedSeqInBand: before.snapshot?.seqInBand }
      );
      expect(eventIdToSlot(completed.event?.eventId ?? '')).toBe(
        (before.snapshot?.seq ?? 0) + 1
      );
    });

    test('refuses an out-of-band hook_received on an in-band-only abort hook and allocates nothing', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const hookId = uniqueId('hook');
      const token = `${ABORT_HOOK_TOKEN_PREFIX}${IN_BAND_ONLY_ABORT_ID_PREFIX}${ulidBody()}`;
      await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      await (events.create as CreateAny)(runId, hookCreated(hookId, token), {
        inBand: true,
        expectedSeqInBand: atRunCreation + 1,
      });
      const before = await load(events, runId);

      // Without `inBand`, as `resumeHook()` and any other writer send it.
      for (const params of [undefined, { inBand: false }]) {
        const error = await (events.create as CreateAny)(
          runId,
          hookReceived(hookId, token),
          params
        ).catch((err: unknown) => err);
        expect(error).toMatchObject({
          status: 409,
          code: HOOK_RESUME_IN_BAND_ONLY_CODE,
        });
      }
      // The token the request carries is not what decides it.
      const disguised = await (events.create as CreateAny)(
        runId,
        hookReceived(hookId, uniqueId('token'))
      ).catch((err: unknown) => err);
      expect(disguised).toBeInstanceOf(Error);
      expect(await load(events, runId)).toEqual(before);

      // The orchestrator still resumes it, at the very next slot.
      const resumed = await (events.create as CreateAny)(
        runId,
        hookReceived(hookId, token),
        { inBand: true, expectedSeqInBand: before.snapshot?.seqInBand }
      );
      expect(eventIdToSlot(resumed.event?.eventId ?? '')).toBe(
        (before.snapshot?.seq ?? 0) + 1
      );
    });

    test('accepts an out-of-band hook_received on hooks that are not in-band-only', async () => {
      const events = options.events();
      const runId = await createRun(events);
      await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      const tokens = [
        // A user hook.
        uniqueId('token'),
        // An `AbortController` that is not in-band-only.
        `${ABORT_HOOK_TOKEN_PREFIX}${ulidBody()}`,
        // A user hook whose token only starts like an in-band-only one.
        `${ABORT_HOOK_TOKEN_PREFIX}${IN_BAND_ONLY_ABORT_ID_PREFIX}${uniqueId('custom')}`,
      ];
      for (const [index, token] of tokens.entries()) {
        const hookId = uniqueId('hook');
        await (events.create as CreateAny)(runId, hookCreated(hookId, token), {
          inBand: true,
          expectedSeqInBand: atRunCreation + 1 + index,
        });
        const received = await (events.create as CreateAny)(
          runId,
          hookReceived(hookId, token)
        );
        expect(received.event?.eventType).toBe('hook_received');
      }
    });

    test('accepts an out-of-band hook_received on an in-band-only abort hook of a run below the single-orchestrator version', async () => {
      // Such a run has no orchestrator-only writes: its own `abort()` resumes
      // the hook without `inBand`.
      const events = options.events();
      const earlier = SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM;
      const created = await (events.create as CreateAny)(
        options.newRunId() ?? '',
        {
          eventType: 'run_created',
          specVersion: earlier,
          eventData: {
            deploymentId: 'dpl_fence_conformance',
            workflowName: 'fenceConformance',
            input: new Uint8Array([1]),
          },
        } as AnyEventRequest
      );
      const runId = (created.event?.runId ?? created.run?.runId) as string;
      await (events.create as CreateAny)(runId, {
        eventType: 'run_started',
        specVersion: earlier,
      } as AnyEventRequest);
      const hookId = uniqueId('hook');
      const token = `${ABORT_HOOK_TOKEN_PREFIX}${IN_BAND_ONLY_ABORT_ID_PREFIX}${ulidBody()}`;
      await (events.create as CreateAny)(
        runId,
        hookCreated(hookId, token, earlier)
      );
      const received = await (events.create as CreateAny)(
        runId,
        hookReceived(hookId, token, earlier)
      );
      expect(received.event?.eventType).toBe('hook_received');
    });

    test('of concurrent in-band writers holding the same count, exactly one wins', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const { snapshot } = await load(events, runId);
      const writers = options.concurrentWriters ?? 8;
      const outcomes = await Promise.allSettled(
        Array.from({ length: writers }, () =>
          (events.create as CreateAny)(runId, waitCreated(uniqueId('wait')), {
            inBand: true,
            expectedSeqInBand: snapshot?.seqInBand,
          })
        )
      );
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(
        outcomes.filter(
          (o) => o.status === 'rejected' && isSuperseded(o.reason)
        )
      ).toHaveLength(writers - 1);
      expect(await load(events, runId)).toEqual({
        snapshot: { seq: 2, seqInBand: (snapshot?.seqInBand ?? 0) + 1 },
        slots: [1, 2],
      });
    });

    test('an in-band create that appends nothing leaves the count alone', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const first = await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: atRunCreation,
      });
      if (first.allocated !== undefined) expect(first.allocated).toBe(1);
      const before = await load(events, runId);
      // `run_started` on a run that is already running converges on the
      // existing state and appends no event.
      const second = await (events.create as CreateAny)(runId, runStarted, {
        inBand: true,
        expectedSeqInBand: before.snapshot?.seqInBand,
      });
      if (second.allocated !== undefined) expect(second.allocated).toBe(0);
      expect(await load(events, runId)).toEqual(before);
      // The count did not move, so the same writer keeps writing at it.
      await expect(
        (events.create as CreateAny)(runId, waitCreated(uniqueId('wait')), {
          inBand: true,
          expectedSeqInBand: before.snapshot?.seqInBand,
        })
      ).resolves.toBeDefined();
    });

    if (options.secondEvents) {
      const secondEvents = options.secondEvents;
      test('two storage instances over the same data share one fence', async () => {
        const a = options.events();
        const runId = await createRun(a);
        const b = secondEvents(a);
        const { snapshot } = await load(a, runId);
        const outcomes = await Promise.allSettled(
          [a, b].map((events) =>
            (events.create as CreateAny)(runId, attrSet(uniqueId('v')), {
              inBand: true,
              expectedSeqInBand: snapshot?.seqInBand,
            })
          )
        );
        expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(
          1
        );
        expect(
          outcomes.filter(
            (o) => o.status === 'rejected' && isSuperseded(o.reason)
          )
        ).toHaveLength(1);
        expect((await load(b, runId)).snapshot).toEqual({
          seq: 2,
          seqInBand: (snapshot?.seqInBand ?? 0) + 1,
        });
      });
    }

    test('refuses an in-band write without an expected count', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const error = await (events.create as CreateAny)(
        runId,
        waitCreated(uniqueId('wait')),
        { inBand: true }
      ).catch((err: unknown) => err);
      expect(errorNamed(error, 'WorkflowWorldError')).toBe(true);
      expect((error as { status?: unknown }).status).toBe(400);
      expect((await load(events, runId)).slots).toEqual([1]);
    });

    test('stores an in-band write at the occurredAt it was sent with', async () => {
      const events = options.events();
      const runId = await createRun(events);
      // Well clear of the write's own time, so a World that stamps its own
      // clock cannot pass by accident.
      const occurredAt = new Date(Date.now() - 3_600_000);
      const written = await (events.create as CreateAny)(
        runId,
        waitCreated(uniqueId('wait')),
        { inBand: true, expectedSeqInBand: atRunCreation, occurredAt }
      );
      expect(+new Date(written.event?.createdAt ?? 0)).toBe(+occurredAt);
      const page = await events.list({ runId });
      const stored = page.data.find(
        (event) => event.eventId === written.event?.eventId
      );
      expect(+new Date(stored?.createdAt ?? 0)).toBe(+occurredAt);
    });

    test('keeps the step bookkeeping fields on the stored events', async () => {
      const events = options.events();
      const runId = await createRun(events);
      const stepId = uniqueId('step');
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_created',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: {
            stepName: 'add',
            input: new Uint8Array([1]),
            inline: false,
            creatorMessageId: 'msg_creator',
          },
        } as AnyEventRequest,
        { inBand: true, expectedSeqInBand: atRunCreation }
      );
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_started',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: { stepName: 'add', attempt: 1 },
        } as AnyEventRequest,
        { inBand: false }
      );
      const page = await events.list({ runId });
      const [created, started] = page.data.slice(1);
      expect(created?.eventData).toMatchObject({
        stepName: 'add',
        inline: false,
        creatorMessageId: 'msg_creator',
      });
      expect(started?.eventData).toMatchObject({
        stepName: 'add',
        attempt: 1,
      });
    });

    test("keeps the creator on an inline step's step_retrying", async () => {
      const events = options.events();
      const runId = await createRun(events);
      const stepId = uniqueId('step');
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_started',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: {
            stepName: 'add',
            workflowName: 'fenceConformance',
            input: new Uint8Array([1]),
            inline: true,
            attempt: 1,
          },
        } as AnyEventRequest,
        { inBand: true, expectedSeqInBand: atRunCreation }
      );
      // The orchestrator moves the failed attempt's retry to the background.
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_retrying',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: {
            stepName: 'add',
            attempt: 1,
            error: new Uint8Array([2]),
            creatorMessageId: 'msg_orchestrator',
          },
        } as AnyEventRequest,
        { inBand: true, expectedSeqInBand: atRunCreation + 1 }
      );
      const page = await events.list({ runId });
      const retrying = page.data.find(
        (event) => event.eventType === 'step_retrying'
      );
      expect(retrying?.eventData).toMatchObject({
        stepName: 'add',
        attempt: 1,
        creatorMessageId: 'msg_orchestrator',
      });
    });

    test("records an inline step created by its first step_started alone, keeping the start's input", async () => {
      const events = options.events();
      const runId = await createRun(events);
      const stepId = uniqueId('step');
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_started',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: {
            stepName: 'add',
            workflowName: 'fenceConformance',
            input: new Uint8Array([7, 8]),
            inline: true,
            attempt: 1,
          },
        } as AnyEventRequest,
        { inBand: true, expectedSeqInBand: atRunCreation }
      );
      // The step exists: its outcome is accepted.
      await (events.create as CreateAny)(
        runId,
        {
          eventType: 'step_completed',
          correlationId: stepId,
          specVersion: SPEC,
          eventData: { stepName: 'add', result: new Uint8Array([9]) },
        } as AnyEventRequest,
        { inBand: false }
      );
      const page = await events.list({ runId, resolveData: 'all' });
      expect(page.data.map((event) => event.eventType)).toEqual([
        'run_created',
        'step_started',
        'step_completed',
      ]);
      expect(page.snapshot?.seqInBand).toBe(atRunCreation + 1);
      const started = page.data[1];
      expect(started?.eventData).toMatchObject({
        stepName: 'add',
        inline: true,
        attempt: 1,
      });
      const input = (started?.eventData as { input?: unknown }).input;
      expect(input).toBeDefined();
      expect([...new Uint8Array(input as Uint8Array)]).toEqual([7, 8]);
    });
  });
}
