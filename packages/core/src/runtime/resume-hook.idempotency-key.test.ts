/**
 * `resumeHook(token, payload, { idempotencyKey })` against world-local's real
 * storage, with the run's payloads encrypted: AES-GCM draws a fresh nonce per
 * call, so two calls with the same payload never produce the same bytes.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HookResumeConflictError,
  WorkflowRuntimeError,
} from '@workflow/errors';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { createWorld as createLocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importKey } from '../encryption.js';
import { hydrateStepArguments } from '../serialization.js';
import { KEYED_RESUME_TAG_HEX_LENGTH, resumeHook } from './resume-hook.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const RUN_KEY = new Uint8Array(32).fill(7);
const TOKEN = 'approval:1';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-hook-key-'));
});

afterEach(async () => {
  setWorld(undefined);
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

/** world-local with a run waiting on a hook, and a run key for `encr`. */
async function setup(
  options: {
    capabilities?: World['capabilities'];
    runKey?: Uint8Array | undefined;
  } = {}
) {
  const local = createLocalWorld({ dataDir: dir });
  const created = await local.events.create(null, {
    eventType: 'run_created',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'approve',
      input: new Uint8Array(),
      executionContext: { workflowCoreVersion: '5.0.0' },
    },
  } as never);
  const runId = created.run!.runId;
  await local.events.create(runId, {
    eventType: 'run_started',
    specVersion: SPEC_VERSION_CURRENT,
  } as never);
  await local.events.create(runId, {
    eventType: 'hook_created',
    specVersion: SPEC_VERSION_CURRENT,
    correlationId: 'hook_1',
    eventData: { token: TOKEN },
  } as never);

  const queue = vi.fn(async () => ({ messageId: null }));
  const create = vi.fn(local.events.create.bind(local.events));
  const runKey = 'runKey' in options ? options.runKey : RUN_KEY;
  const world = {
    ...local,
    queue,
    events: { ...local.events, create },
    capabilities: options.capabilities ?? local.capabilities,
    getEncryptionKeyForRun: async () => runKey,
  } as unknown as World;
  setWorld(world);

  const received = async () =>
    (
      await local.events.list({ runId, resolveData: 'all' } as never)
    ).data.filter((event) => event.eventType === 'hook_received');
  return { local, runId, queue, create, received };
}

describe('resumeHook({ idempotencyKey })', () => {
  it('records one hook_received for two calls with the same key and payload', async () => {
    const { received } = await setup();

    const first = await resumeHook(
      TOKEN,
      { approved: true },
      {
        idempotencyKey: 'req-1',
      }
    );
    const second = await resumeHook(
      TOKEN,
      { approved: true },
      {
        idempotencyKey: 'req-1',
      }
    );

    expect(await received()).toHaveLength(1);
    expect(first.deduplicated).toBeUndefined();
    expect(second.deduplicated).toBe(true);
    expect(second.runId).toBe(first.runId);
  });

  it('records one hook_received for concurrent calls with the same key', async () => {
    const { received } = await setup();

    const results = await Promise.all(
      [1, 2, 3].map(() =>
        resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-1' })
      )
    );

    expect(await received()).toHaveLength(1);
    expect(results.filter((r) => r.deduplicated)).toHaveLength(2);
  });

  it('rejects the same key with a different payload', async () => {
    const { received } = await setup();

    await resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-1' });
    const error = await resumeHook(
      TOKEN,
      { approved: false },
      { idempotencyKey: 'req-1' }
    ).catch((e: unknown) => e);

    expect(HookResumeConflictError.is(error)).toBe(true);
    expect(error).toMatchObject({ token: TOKEN, idempotencyKey: 'req-1' });
    expect(await received()).toHaveLength(1);
  });

  it('keeps separate keys as separate resumes', async () => {
    const { received } = await setup();

    await resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-1' });
    await resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-2' });

    expect(await received()).toHaveLength(2);
  });

  it('scopes a key to one hook of the run', async () => {
    const { local, runId, received } = await setup();
    await local.events.create(runId, {
      eventType: 'hook_created',
      specVersion: SPEC_VERSION_CURRENT,
      correlationId: 'hook_2',
      eventData: { token: 'approval:2' },
    } as never);

    await resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-1' });
    const other = await resumeHook(
      'approval:2',
      { approved: true },
      { idempotencyKey: 'req-1' }
    );

    expect(other.deduplicated).toBeUndefined();
    expect(await received()).toHaveLength(2);
  });

  it('does not store a bare hash of the payload in the resumeId', async () => {
    const { received } = await setup();

    await resumeHook(TOKEN, { approved: true }, { idempotencyKey: 'req-1' });

    const { serialize } = await import('../serialization/step.js');
    const plain = (await serialize({ approved: true }, undefined, {
      global: globalThis,
    })) as Uint8Array;
    const bare = Buffer.from(
      await crypto.subtle.digest('SHA-256', plain)
    ).toString('hex');
    const [event] = await received();
    const tag = `[0-9a-f]{${KEYED_RESUME_TAG_HEX_LENGTH}}`;
    expect(event?.resumeId).toMatch(new RegExp(`^rk_${tag}_${tag}$`));
    expect(event?.resumeId).not.toContain(
      bare.slice(0, KEYED_RESUME_TAG_HEX_LENGTH)
    );
    // The world-vercel backend refuses a resumeId over 64 bytes.
    expect(event?.resumeId?.length).toBeLessThanOrEqual(64);
  });

  it('records two events for two calls without a key, as before', async () => {
    const { received, create } = await setup();

    await resumeHook(TOKEN, { approved: true });
    await resumeHook(TOKEN, { approved: true });

    const events = await received();
    expect(events).toHaveLength(2);
    expect(events[0]!.resumeId).not.toBe(events[1]!.resumeId);
    // The same payload, stored as different bytes: the run's payloads are
    // encrypted, so stored bytes cannot tell a repeat from a new payload.
    const bytes = events.map((event) =>
      Buffer.from(
        (event.eventData as { payload: Uint8Array }).payload
      ).toString('hex')
    );
    expect(bytes[0]).not.toBe(bytes[1]);
    // No key, no extra read: the only writes are the two resumes.
    expect(
      create.mock.calls.filter(([, data]) => data.eventType === 'hook_received')
    ).toHaveLength(2);
  });

  it('throws before writing when the World cannot deduplicate', async () => {
    const { received, create, queue } = await setup({ capabilities: {} });

    const error = await resumeHook(
      TOKEN,
      { approved: true },
      { idempotencyKey: 'req-1' }
    ).catch((e: unknown) => e);

    expect(WorkflowRuntimeError.is(error)).toBe(true);
    expect((error as Error).message).toMatch(/idempotencyKey/);
    expect(
      create.mock.calls.filter(([, data]) => data.eventType === 'hook_received')
    ).toHaveLength(0);
    expect(queue).not.toHaveBeenCalled();
    expect(await received()).toHaveLength(0);
  });

  it('rejects an empty key', async () => {
    await setup();
    await expect(
      resumeHook(TOKEN, { approved: true }, { idempotencyKey: '' })
    ).rejects.toThrow(/idempotencyKey/);
  });

  it('refuses a key with a payload it cannot compare, before writing', async () => {
    const { received } = await setup();

    await expect(
      resumeHook(
        TOKEN,
        { body: new ReadableStream() },
        {
          idempotencyKey: 'req-1',
        }
      )
    ).rejects.toThrow(/idempotencyKey/);
    expect(await received()).toHaveLength(0);
  });

  it('still accepts an encryption key as the third positional argument', async () => {
    const { runId, received } = await setup({ runKey: undefined });
    const key = await importKey(RUN_KEY);

    await resumeHook(TOKEN, { approved: true }, key);

    const [event] = await received();
    const payload = (event!.eventData as { payload: unknown }).payload;
    expect(await hydrateStepArguments(payload as never, runId, key)).toEqual({
      approved: true,
    });
  });

  it('accepts the encryption key in the options object', async () => {
    const { runId, received } = await setup({ runKey: undefined });
    const key = await importKey(RUN_KEY);

    await resumeHook(
      TOKEN,
      { approved: true },
      {
        encryptionKey: key,
        idempotencyKey: 'req-1',
      }
    );
    await resumeHook(
      TOKEN,
      { approved: true },
      {
        encryptionKey: key,
        idempotencyKey: 'req-1',
      }
    );

    const events = await received();
    expect(events).toHaveLength(1);
    const payload = (events[0]!.eventData as { payload: unknown }).payload;
    expect(await hydrateStepArguments(payload as never, runId, key)).toEqual({
      approved: true,
    });
  });
});
