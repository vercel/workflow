import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decodeLockTickRef,
  isLockTickId,
  LOCK_TICK_GRID_MS,
  LOCK_TICK_REARM_MARGIN_MS,
  lockTickGridTime,
  lockTickMessageKeys,
  lockTickRearmAt,
} from './lock-ticks.js';
import {
  getLockTickQueueName,
  isLockTickPayload,
  isLockTickQueueName,
  isSingleOrchestratorMessage,
  LOCK_TICK_QUEUE_ID,
  LockTickPayloadSchema,
  orchestratorRunIdOf,
  parseQueueName,
  QueuePayloadSchema,
  ValidQueueName,
  WorkflowInvokePayloadSchema,
} from './queue.js';

const T = 1_900_000_000_000; // a grid point

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('lock tick grid', () => {
  it('rounds up to the 5 s grid', () => {
    expect(LOCK_TICK_GRID_MS).toBe(5_000);
    expect(lockTickGridTime(T)).toBe(T);
    expect(lockTickGridTime(T + 1)).toBe(T + 5_000);
    expect(lockTickGridTime(T + 4_999)).toBe(T + 5_000);
    expect(lockTickGridTime(T - 1)).toBe(T);
  });

  it('re-arms at the World’s next time when it is ahead of the clock', () => {
    expect(lockTickRearmAt(T + 20_000, T)).toBe(T + 20_000);
    expect(lockTickRearmAt(T + 20_001, T)).toBe(T + 25_000);
  });

  it('re-arms past the clock, never at the running tick’s own point', () => {
    // Delivered a little before its own point T by this clock.
    expect(lockTickRearmAt(T, T - 5)).toBe(T + 5_000);
    // A re-run after the next tick was coalesced into the delivery: past it.
    expect(lockTickRearmAt(T + 5_000, T + 5_200)).toBe(T + 10_000);
    // Always at least the margin ahead.
    for (const now of [T, T + 1, T + 3_999, T + 4_000, T + 4_999]) {
      expect(lockTickRearmAt(0, now)).toBeGreaterThanOrEqual(
        now + LOCK_TICK_REARM_MARGIN_MS
      );
      expect(lockTickRearmAt(0, now) % LOCK_TICK_GRID_MS).toBe(0);
    }
  });
});

describe('lock tick refs', () => {
  it('accepts the safe id characters only', () => {
    expect(isLockTickId('lt:p_1-2:AB')).toBe(true);
    for (const bad of ['', 'a b', 'a/b', 'a.b', 'x'.repeat(257), 7, null]) {
      expect(isLockTickId(bad)).toBe(false);
    }
  });

  it('decodes a well-formed tick and drops anything else', () => {
    expect(decodeLockTickRef({ id: 'lt:1', at: T, extra: 1 })).toEqual({
      id: 'lt:1',
      at: T,
    });
    for (const bad of [
      undefined,
      null,
      'lt:1',
      { id: 'lt:1' },
      { at: T },
      { id: 'lt 1', at: T },
      { id: 'lt:1', at: '2026-01-01' },
      { id: 'lt:1', at: Number.NaN },
      { id: 'lt:1', at: -1 },
    ]) {
      expect(decodeLockTickRef(bad)).toBeUndefined();
    }
  });
});

describe('lock tick queue', () => {
  it('is one reserved queue inside the workflow topics, under the namespace', () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
    expect(LOCK_TICK_QUEUE_ID).toBe('$lock-ticks');
    expect(getLockTickQueueName()).toBe('__wkf_workflow_$lock-ticks');
    expect(getLockTickQueueName('custom')).toBe(
      '__custom_wkf_workflow_$lock-ticks'
    );
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'envns');
    expect(getLockTickQueueName()).toBe('__envns_wkf_workflow_$lock-ticks');
    // A valid workflow queue name, so `Queue.queue` takes it as it is.
    expect(ValidQueueName.safeParse(getLockTickQueueName()).success).toBe(true);
    expect(parseQueueName(getLockTickQueueName())).toEqual({
      prefix: '__envns_wkf_workflow_',
      id: '$lock-ticks',
    });
  });

  it('recognizes its own name only', () => {
    expect(isLockTickQueueName('__wkf_workflow_$lock-ticks')).toBe(true);
    expect(isLockTickQueueName('__ns_wkf_workflow_$lock-ticks')).toBe(true);
    for (const other of [
      '__wkf_workflow_lock-ticks',
      '__wkf_workflow_-lock-ticks',
      '__wkf_workflow_$lock-ticks2',
      '__wkf_workflow_workflow//./src/a//b',
      '__wkf_lock_ticks',
    ]) {
      expect(isLockTickQueueName(other)).toBe(false);
    }
  });

  it('parses a tick message, and nothing else, as a tick', () => {
    const tick = { __lockTick: true, id: 'lt:1', deploymentId: 'dpl_1' };
    expect(QueuePayloadSchema.parse(tick)).toEqual(tick);
    expect(isLockTickPayload(tick)).toBe(true);
    expect(
      LockTickPayloadSchema.safeParse({ ...tick, id: 'a b' }).success
    ).toBe(false);
    // It is never read as a run's message, nor a run's message as it.
    expect(WorkflowInvokePayloadSchema.safeParse(tick).success).toBe(false);
    expect(orchestratorRunIdOf(tick)).toBeUndefined();
    expect(isSingleOrchestratorMessage(tick)).toBe(false);
    expect(isLockTickPayload({ runId: 'wrun_1' })).toBe(false);
  });

  it('keys a tick by its id and grid point', () => {
    expect(lockTickMessageKeys('lt:1', T)).toEqual({
      idempotencyKey: `lock-tick:lt:1:${T}`,
      concurrencyKey: 'lock-tick:lt:1',
    });
  });
});
