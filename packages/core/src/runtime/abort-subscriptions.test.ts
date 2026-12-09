import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HookNotFoundError, WorkflowWorldError } from '@workflow/errors';
import { type Event, SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import { frameAbortStreamPayload } from '../serialization/abort-stream.js';
import { deriveRunPayloadKeys } from '../serialization/encryption.js';
import { dehydrateStepArguments } from '../serialization.js';
import { getAbortStreamIdFromToken } from '../util.js';
import { AbortPublicationReplay } from './abort-publication-replay.js';
import { childAbortToken } from './abort-subscription-token.js';
import {
  publishAbortToSubscribers,
  registerAbortSubscription,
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

it('catches up after the publisher finds an empty registry', async () => {
  const getInfo = world.streams.getInfo.bind(world.streams);
  const late = vi.fn();
  vi.spyOn(world.streams, 'getInfo').mockImplementation(async (runId, name) => {
    const info = await getInfo(runId, name);
    if (name === `${stream}_subscribers`)
      late(await registerAbortSubscription(world, source, token, 'late'));
    return info;
  });
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(late).toHaveBeenCalledWith({ aborted: true, reason: 'stop' });
  expect(resume).not.toHaveBeenCalled();
});

it('checkpoints full pages, retries a failed page and skips already finished children', async () => {
  const ids = Array.from({ length: 102 }, (_, i) => `child-${i}`);
  await world.streams.writeMulti?.(source, `${stream}_subscribers`, ids);
  const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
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
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({
      workflowRunId: source,
      subscribers: 2,
      resumed: 1,
      retrying: 1,
      retryingChildren: [{ childRunId: ids[101], error: 'queue unavailable' }],
    })
  );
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
});

it('finishes fanout across pages when individual children cannot accept the wake', async () => {
  const ids = Array.from({ length: 102 }, (_, i) => `child-${i}`);
  await world.streams.writeMulti?.(source, `${stream}_subscribers`, ids);
  const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
  const deploymentGone = new Error('deployment is gone');
  world.isDeploymentUnavailableError = (error) => error === deploymentGone;
  resume.mockImplementation(async (_world, childToken) => {
    if (childToken === childAbortToken(ids[0], token)) throw deploymentGone;
    if (childToken === childAbortToken(ids[1], token))
      throw new WorkflowWorldError('invalid child payload', { status: 422 });
    if (childToken === childAbortToken(ids[2], token))
      throw new WorkflowWorldError('invalid argument', {
        code: 'INVALID_ARGUMENT',
      });
    return {} as Awaited<ReturnType<typeof resumeHookOnWorld>>;
  });

  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume).toHaveBeenCalledTimes(102);
  expect(resume).toHaveBeenCalledWith(world, childAbortToken(ids[101], token), {
    aborted: true,
    reason: 'stop',
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({
      workflowRunId: source,
      subscribers: 100,
      resumed: 97,
      rejected: 3,
      retrying: 0,
      rejectedChildren: expect.arrayContaining([
        { childRunId: ids[0], error: deploymentGone.message },
        { childRunId: ids[1], error: 'invalid child payload' },
        { childRunId: ids[2], error: 'invalid argument' },
      ]),
    })
  );
  expect((await world.streams.getInfo(source, stream)).done).toBe(true);
  resume.mockClear();
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect(resume).not.toHaveBeenCalled();
});

it.each([
  401, 403, 409, 429, 503,
])('keeps the abort pending when a child wake returns %i', async (status) => {
  await registerAbortSubscription(world, source, token, 'child');
  vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
  const failure = new WorkflowWorldError('child wake failed', { status });
  resume.mockRejectedValueOnce(failure);
  await expect(
    publishAbortToSubscribers(world, source, token, packet, undefined)
  ).rejects.toMatchObject({ cause: failure });
  expect((await world.streams.getInfo(source, stream)).done).toBe(false);
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  expect((await world.streams.getInfo(source, stream)).done).toBe(true);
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
  await new AbortPublicationReplay(vi.fn(), SPEC_VERSION_CURRENT).checkBatch(
    world,
    source,
    events,
    undefined
  );
  expect(read.mock.calls.filter(([, name]) => name === stream)).toHaveLength(1);
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    world,
    childAbortToken('child', token),
    { aborted: true, reason: 'stop' }
  );
});

it('looks up only the owning hook for a late child of an unaborted, completed parent', async () => {
  await world.events.create(source, {
    eventType: 'hook_created',
    correlationId: 'hook_source',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: { token, isSystem: true },
  });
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
  const history = vi.spyOn(world.events, 'list');
  const hook = vi.spyOn(world.events, 'listByCorrelationId');
  expect(
    await registerAbortSubscription(world, source, token, 'late', 'hook_source')
  ).toBeNull();
  expect(history).not.toHaveBeenCalled();
  expect(hook).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      runId: source,
      correlationId: 'hook_source',
      resolveData: 'none',
    })
  );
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
  await new AbortPublicationReplay(vi.fn(), SPEC_VERSION_CURRENT).checkBatch(
    world,
    source,
    [receipt, receipt],
    undefined
  );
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

it.each([
  'hook_source',
  undefined,
])('reads the committed receipt behind an abandoned position (source hook id: %s)', async (sourceHookId) => {
  await commitSourceReceipt();
  const history = vi.spyOn(world.events, 'list');
  const hook = vi.spyOn(world.events, 'listByCorrelationId');
  vi.spyOn(world.streams, 'write').mockRejectedValueOnce(
    new Error('registry sealed')
  );
  expect(
    await registerAbortSubscription(world, source, token, 'late', sourceHookId)
  ).toEqual({ aborted: true, reason: 'stop' });
  expect(history).toHaveBeenCalledTimes(sourceHookId ? 0 : 1);
  expect(hook).toHaveBeenCalledTimes(sourceHookId ? 1 : 0);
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

it('seals a registry before checking for children beyond its open prefix', async () => {
  await registerAbortSubscription(world, source, token, 'parked-behind-gap');
  const getInfo = world.streams.getInfo.bind(world.streams);
  vi.spyOn(world.streams, 'getInfo').mockImplementation(async (id, name) => {
    const info = await getInfo(id, name);
    return name === `${stream}_subscribers` && !info.done
      ? { tailIndex: -1, done: false }
      : info;
  });
  await publishAbortToSubscribers(
    world,
    source,
    token,
    packet,
    undefined,
    true
  );
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    world,
    childAbortToken('parked-behind-gap', token),
    { aborted: true, reason: 'stop' }
  );
});

it('settles a legacy completed publication once and skips its streams on the next cold replay', async () => {
  const receipt = await commitSourceReceipt();
  await publishAbortToSubscribers(world, source, token, packet, undefined);
  const read = vi.spyOn(world.streams, 'getChunks');
  const create = vi.fn((event: Parameters<World['events']['create']>[1]) =>
    world.events.create(source, event)
  );
  const replay = new AbortPublicationReplay(create, SPEC_VERSION_CURRENT);
  await replay.checkBatch(world, source, [receipt], undefined);
  expect(read).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledExactlyOnceWith({
    eventType: 'hook_disposed',
    correlationId: receipt.correlationId,
    eventData: { token },
    specVersion: SPEC_VERSION_CURRENT,
  });

  const { data: history } = await world.events.list({ runId: source });
  read.mockClear();
  create.mockClear();
  await new AbortPublicationReplay(create, SPEC_VERSION_CURRENT).checkBatch(
    world,
    source,
    history,
    undefined
  );
  expect(read).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it('leaves a receipt recoverable after failure and marks only a successful fanout', async () => {
  const receipt = await commitSourceReceipt();
  await registerAbortSubscription(world, source, token, 'child');
  const create = vi.fn();
  const replay = new AbortPublicationReplay(create, SPEC_VERSION_CURRENT);
  resume.mockRejectedValueOnce(new Error('queue interrupted'));
  await expect(
    replay.checkLog(world, source, [receipt], undefined)
  ).rejects.toMatchObject({
    name: 'AbortPublicationError',
  });
  expect(create).not.toHaveBeenCalled();
  await replay.checkLog(world, source, [receipt], undefined);
  expect(resume).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledExactlyOnceWith({
    eventType: 'hook_disposed',
    correlationId: receipt.correlationId,
    specVersion: SPEC_VERSION_CURRENT,
    eventData: { token },
  });
});
