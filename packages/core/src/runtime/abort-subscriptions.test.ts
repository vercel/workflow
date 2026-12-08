import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HookNotFoundError } from '@workflow/errors';
import { type Event, SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { frameAbortStreamPayload } from '../serialization/abort-stream.js';
import { deriveRunPayloadKeys } from '../serialization/encryption.js';
import { dehydrateStepArguments } from '../serialization.js';
import { getAbortStreamIdFromToken } from '../util.js';
import { childAbortToken } from './abort-subscription-token.js';
import {
  publishAbortToSubscribers,
  registerAbortSubscription,
  replayAbortPublications,
} from './abort-subscriptions.js';
import { resumeHookOnWorld } from './resume-hook.js';

vi.mock('./resume-hook.js', () => ({ resumeHookOnWorld: vi.fn() }));

const token = 'abrt_source';
const stream = getAbortStreamIdFromToken(token);
const resume = vi.mocked(resumeHookOnWorld);
let dir: string;
let world: World;
let source: string;
let packet: Uint8Array;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wf-abort-subscription-'));
  world = createWorld({ dataDir: dir });
  const { run } = await world.events.create(null, {
    eventType: 'run_created',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: {
      deploymentId: 'dpl_origin',
      workflowName: 'parent',
      input: new Uint8Array(),
    },
  });
  if (!run) throw new Error('expected a created source run');
  source = run.runId;
  packet = (await dehydrateStepArguments(
    { aborted: true, reason: 'stop' },
    source,
    undefined
  )) as Uint8Array;
  resume.mockReset();
});

afterEach(async () => {
  await world.close?.();
  vi.restoreAllMocks();
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

it('wakes registered children and catches up a late child with the source deployment key', async () => {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const key = await deriveRunPayloadKeys(rawKey);
  const getKey = vi.fn(async () => rawKey);
  world.getEncryptionKeyForRun = getKey;
  const notice = {
    aborted: true,
    reason: new TypeError('broadcast cancelled'),
  };
  const encrypted = (await dehydrateStepArguments(
    notice,
    source,
    key
  )) as Uint8Array;

  expect(
    await registerAbortSubscription(world, source, token, 'early')
  ).toBeNull();
  expect(getKey).not.toHaveBeenCalled();
  await publishAbortToSubscribers(world, source, token, encrypted, key);
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    world,
    childAbortToken('early', token),
    notice
  );
  expect(await registerAbortSubscription(world, source, token, 'late')).toEqual(
    notice
  );
  expect(getKey).toHaveBeenCalledExactlyOnceWith(source, {
    deploymentId: 'dpl_origin',
  });
});

it('requires either an accepted registration or a published abort', async () => {
  const failed = new Error('cannot append');
  const write = vi.spyOn(world.streams, 'write');
  write.mockRejectedValueOnce(failed);
  await expect(
    registerAbortSubscription(world, source, token, 'child')
  ).rejects.toBe(failed);
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  write.mockRejectedValueOnce(new Error('registry sealed'));
  expect(await registerAbortSubscription(world, source, token, 'late')).toEqual(
    {
      aborted: true,
      reason: 'stop',
    }
  );
});

it('catches up after the publisher has scanned subscribers and before it can close the stream', async () => {
  const close = world.streams.close.bind(world.streams);
  const late = vi.fn();
  vi.spyOn(world.streams, 'close').mockImplementation(async (runId, name) => {
    if (name === stream)
      late(await registerAbortSubscription(world, source, token, 'late'));
    await close(runId, name);
  });
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(late).toHaveBeenCalledWith({ aborted: true, reason: 'stop' });
  expect(resume).not.toHaveBeenCalled();
});

it('checkpoints full pages, retries a failed page and skips already finished children', async () => {
  const ids = Array.from({ length: 102 }, (_, i) => `child-${i}`);
  await world.streams.writeMulti?.(source, `${stream}_subscribers`, ids);
  let fail = true;
  resume.mockImplementation(async (_world, childToken) => {
    if (childToken === childAbortToken(ids[0], token)) {
      throw new HookNotFoundError(childToken);
    }
    if (fail && childToken === childAbortToken(ids[101], token)) {
      throw new Error('queue unavailable');
    }
    return {} as Awaited<ReturnType<typeof resumeHookOnWorld>>;
  });
  await expect(
    publishAbortToSubscribers(world, source, token, packet, undefined)
  ).rejects.toMatchObject({
    name: 'AbortPublicationError',
    cause: new Error('queue unavailable'),
  });
  expect(await world.streams.getInfo(source, stream)).toEqual({
    done: false,
    tailIndex: 0,
  });
  resume.mockClear();
  fail = false;
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume.mock.calls.map(([, token]) => token).sort()).toEqual(
    ids.slice(100).map((id) => childAbortToken(id, token))
  );
  expect(await world.streams.getInfo(source, stream)).toEqual({
    done: true,
    tailIndex: 0,
  });
  resume.mockClear();
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume).not.toHaveBeenCalled();
});

it('recovers only the first receipt for an SDK-created source', async () => {
  const created = (correlationId: string, token: string, isSystem: boolean) =>
    ({
      eventType: 'hook_created',
      correlationId,
      eventData: { token, isSystem },
    }) as Event;
  const received = (correlationId: string) =>
    ({
      eventType: 'hook_received',
      correlationId,
      eventData: { payload: packet },
    }) as Event;
  const read = vi.spyOn(world.streams, 'getChunks');
  await registerAbortSubscription(world, source, token, 'child');
  read.mockClear();
  const events = [
    created('user', 'abrt_user', false),
    created('child', childAbortToken('child', token), true),
    created('source', token, true),
    received('user'),
    received('child'),
    received('source'),
    received('source'),
  ];
  await replayAbortPublications(world, source, events, undefined);
  expect(read.mock.calls.filter(([, name]) => name === stream)).toHaveLength(1);
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    world,
    childAbortToken('child', token),
    { aborted: true, reason: 'stop' }
  );
});

it('lets a late child start when its unaborted parent completed before registry admission', async () => {
  await world.events.create(source, {
    eventType: 'run_started',
    specVersion: SPEC_VERSION_CURRENT,
  });
  await world.events.create(source, {
    eventType: 'run_completed',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: { output: new Uint8Array() },
  });
  vi.spyOn(world.streams, 'write').mockRejectedValueOnce(
    new Error('Run is already completed')
  );
  expect(
    await registerAbortSubscription(world, source, token, 'late')
  ).toBeNull();
});

it('keeps an unaborted input live when the source has already ended', async () => {
  await world.streams.close(source, stream);
  expect(
    await registerAbortSubscription(world, source, token, 'late')
  ).toBeNull();
});

async function commitSourceReceipt() {
  await world.events.create(source, {
    eventType: 'hook_created',
    correlationId: 'hook_source',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: { token, isSystem: true },
  });
  const receipt = (
    await world.events.create(source, {
      eventType: 'hook_received',
      correlationId: 'hook_source',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: { token, payload: packet },
    })
  ).event;
  if (!receipt) throw new Error('expected a committed source receipt');
  return receipt;
}

it('checks the source hook creation when recovering from a snapshot delta', async () => {
  const receipt = await commitSourceReceipt();
  await registerAbortSubscription(world, source, token, 'child');
  await replayAbortPublications(world, source, [receipt, receipt], undefined);
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    world,
    childAbortToken('child', token),
    { aborted: true, reason: 'stop' }
  );
});

it('delivers the sealed registry even if a failed append burned a position', async () => {
  await world.streams.writeMulti?.(source, `${stream}_subscribers`, [
    'first',
    'second',
    'third',
  ]);
  const read = world.streams.getChunks.bind(world.streams);
  vi.spyOn(world.streams, 'getChunks').mockImplementation(
    async (runId, name, options) => {
      const page = await read(runId, name, options);
      if (name === `${stream}_subscribers`) page.data.splice(1, 1);
      return page;
    }
  );
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume.mock.calls.map(([, token]) => token)).toEqual([
    childAbortToken('first', token),
    childAbortToken('third', token),
  ]);
  expect((await world.streams.getInfo(source, stream)).done).toBe(true);
});

it('reads the committed source receipt when its packet is hidden behind an abandoned position', async () => {
  await commitSourceReceipt();
  vi.spyOn(world.streams, 'write').mockRejectedValueOnce(
    new Error('registry sealed')
  );
  expect(await registerAbortSubscription(world, source, token, 'late')).toEqual(
    { aborted: true, reason: 'stop' }
  );
});

it('reads a stored source packet beyond an empty first page', async () => {
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  const read = world.streams.getChunks.bind(world.streams);
  vi.spyOn(world.streams, 'getChunks').mockImplementation(
    async (runId, name, options) => {
      if (name === stream && !options?.cursor)
        return { done: true, hasMore: true, cursor: 'past-hole', data: [] };
      return read(runId, name);
    }
  );
  expect(await registerAbortSubscription(world, source, token, 'late')).toEqual(
    { aborted: true, reason: 'stop' }
  );
});

it('does not re-publish a finished abort with multiple packets', async () => {
  await registerAbortSubscription(world, source, token, 'child');
  const chunk = frameAbortStreamPayload(packet);
  await world.streams.writeMulti?.(source, stream, [chunk, chunk]);
  await world.streams.close(source, stream);
  expect(
    await world.streams.getChunks(source, stream, { limit: 1 })
  ).toMatchObject({ hasMore: true, done: false });
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume).not.toHaveBeenCalled();
});
