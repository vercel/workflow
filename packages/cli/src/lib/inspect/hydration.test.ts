import { importKey } from '@workflow/core/encryption';
import { dehydrateStepError } from '@workflow/core/serialization';
import {
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitError,
  LockWaitlistFullError,
  RateLimitMaxWaitError,
} from '@workflow/errors';
import { describe, expect, it } from 'vitest';
import { hydrateResourceIO, isEncryptedRef } from './hydration.js';

describe('hydrateResourceIO', () => {
  it('displays and decrypts encrypted event errors', async () => {
    const rawKey = new Uint8Array(32).fill(7);
    const error = new Error('step failed');
    const encryptedError = await dehydrateStepError(
      error,
      'run_1',
      await importKey(rawKey),
      [],
      globalThis,
      true
    );
    const event = {
      runId: 'run_1',
      eventId: 'event_1',
      eventType: 'step_failed',
      eventData: { error: encryptedError },
    };

    const encrypted = await hydrateResourceIO(event);
    expect(isEncryptedRef(encrypted.eventData.error)).toBe(true);

    const decrypted = await hydrateResourceIO(event, async () => rawKey);
    expect(decrypted.eventData.error).toBeInstanceOf(Error);
    expect(decrypted.eventData.error).toHaveProperty('message', error.message);
  });
});

describe('hydrateResourceIO: lock and rate limit errors', () => {
  it.each([
    new LockWaitlistFullError('k'),
    new LockLostError('k', 3, new Date('2026-01-01T00:00:00.000Z')),
    new LockConcurrencyTooHighError('k', 5, 4),
    new LockFailedError('k', 'reclaimed'),
    new LockWaitError('k'),
    new RateLimitMaxWaitError('k'),
  ])('keeps name and message of $name in --json output', async (error) => {
    const event = {
      runId: 'run_1',
      eventId: 'event_1',
      eventType: 'step_failed',
      eventData: {
        error: await dehydrateStepError(error, 'run_1', undefined, []),
      },
    };
    const hydrated = await hydrateResourceIO(event);
    const json = JSON.parse(JSON.stringify(hydrated.eventData.error));
    expect(json).toMatchObject({
      name: error.name,
      message: error.message,
      key: 'k',
    });
  });
});
