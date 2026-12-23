import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockClose,
  decideLockRelease,
  emptyLockKeyState,
  LOCK_GRANT_GRACE_MS,
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  LOCK_RETRY_SLACK_MS,
  type LockClosedCall,
  type LockDecision,
  type LockKeyState,
  lockEntryId,
  lockGraceRanOut,
  lockQueueRank,
  lockStateEventData,
  MAX_LOCK_KEY_BYTES,
  MAX_LOCK_LEASE_MS,
  MAX_LOCK_PRIORITY,
  MAX_LOCK_WAITERS,
  MIN_LOCK_LEASE_MS,
  MIN_LOCK_PRIORITY,
  RESERVED_LOCK_KEY_PREFIX,
  validateLockCall,
} from './locks.js';
import { RESERVED_RATE_LIMIT_KEY_PREFIX } from './rate-limits.js';

const T0 = 1_900_000_000_000;

/**
 * One key, driven call by call, as a World would: the key's state, and each
 * call's closed result kept beside it (per run), passed back on its writes.
 */
class Key {
  state: LockKeyState = emptyLockKeyState();
  handoffs: string[] = [];
  readonly closed = new Map<string, LockClosedCall>();

  private apply<R>(d: LockDecision<R>): LockDecision<R> {
    this.state = d.state;
    this.handoffs.push(...d.handoffs.map((h) => h.runId));
    for (const c of d.closed) {
      this.closed.set(lockEntryId(c.runId, c.correlationId), c);
    }
    return d;
  }

  private closedOf(run: string) {
    return this.closed.get(lockEntryId(run, 'lock_1'));
  }

  acquire(run: string, now: number, concurrency = 1, priority?: number) {
    return this.apply(
      decideLockAcquire(
        this.state,
        {
          runId: run,
          correlationId: 'lock_1',
          concurrency,
          leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
          ...(priority !== undefined && { priority }),
          wake: { workflowName: `wf_${run}` },
          closed: this.closedOf(run),
        },
        now
      )
    );
  }

  release(run: string, now: number, token = this.token(run)) {
    return this.apply(
      decideLockRelease(
        this.state,
        { runId: run, correlationId: 'lock_1', closed: this.closedOf(run) },
        token,
        now
      )
    );
  }

  close(run: string, now: number) {
    return this.apply(
      decideLockClose(
        this.state,
        { runId: run, correlationId: 'lock_1', closed: this.closedOf(run) },
        'reclaimed',
        now
      )
    );
  }

  status(run: string) {
    return (
      this.state.entries[lockEntryId(run, 'lock_1')]?.status ??
      (this.closedOf(run) ? 'closed' : undefined)
    );
  }

  token(run: string) {
    return (
      this.state.entries[lockEntryId(run, 'lock_1')]?.fencingToken ??
      this.closedOf(run)?.fencingToken ??
      -1
    );
  }

  held() {
    return Object.values(this.state.entries).filter(
      (e) => e.status === 'held' || e.status === 'granted'
    ).length;
  }
}

describe('validateLockCall', () => {
  it('accepts the bounds and refuses past them', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    expect(() => validateLockCall(ok)).not.toThrow();
    // The longest lease is 1 day.
    expect(MAX_LOCK_LEASE_MS).toBe(24 * 60 * 60_000);
    expect(() =>
      validateLockCall({ ...ok, leaseTtlMs: MAX_LOCK_LEASE_MS })
    ).not.toThrow();
    for (const bad of [
      { ...ok, key: '' },
      { ...ok, key: 'k'.repeat(MAX_LOCK_KEY_BYTES + 1) },
      { ...ok, concurrency: 0 },
      { ...ok, concurrency: -1 },
      { ...ok, concurrency: 1.5 },
      { ...ok, concurrency: Number.NaN },
      { ...ok, concurrency: Number.POSITIVE_INFINITY },
      { ...ok, concurrency: Number.MAX_SAFE_INTEGER + 1 },
      { ...ok, leaseTtlMs: MIN_LOCK_LEASE_MS - 1 },
      { ...ok, leaseTtlMs: MAX_LOCK_LEASE_MS + 1 },
    ]) {
      expect(() => validateLockCall(bad)).toThrow(RangeError);
    }
  });

  it('shows a refused number, and only the type of anything else', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    const refused = (call: object) => {
      try {
        validateLockCall(call as never);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('not refused');
    };
    expect(refused({ ...ok, concurrency: 0 })).toMatch(/got 0$/);
    expect(refused({ ...ok, concurrency: 1.5 })).toMatch(/got 1\.5$/);
    expect(refused({ ...ok, concurrency: Number.NaN })).toMatch(/got NaN$/);
    expect(refused({ ...ok, concurrency: 'sk_secret' })).toMatch(
      /got a string$/
    );
    expect(refused({ ...ok, concurrency: null })).toMatch(/got null$/);
    expect(refused({ ...ok, concurrency: undefined })).toMatch(
      /got undefined$/
    );
    expect(refused({ ...ok, leaseTtlMs: 1 })).toMatch(/got 1 ms$/);
    expect(refused({ ...ok, leaseTtlMs: { s: 'sk_secret' } })).toMatch(
      /got an object$/
    );
    expect(refused({ ...ok, leaseTtlMs: false })).toMatch(/got a boolean$/);
  });

  it('refuses a key that is not well-formed UTF-16', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    // What `slice()` through an emoji leaves: as UTF-8 each would be U+FFFD,
    // so two such keys would be one.
    for (const key of ['x\ud800y', 'x\udc00y', '\ud83d', 'a😀'.slice(0, 2)]) {
      expect(() => validateLockCall({ ...ok, key })).toThrow(
        'lock key must be well-formed UTF-16 (it contains a lone surrogate)'
      );
    }
    for (const key of ['😀', 'a😀b', 'é', '\ud83d\ude00']) {
      expect(() => validateLockCall({ ...ok, key })).not.toThrow();
    }
  });

  it('refuses a key in the reserved $ namespace unless the call opts in', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    // The same namespace as rate limit keys.
    expect(RESERVED_LOCK_KEY_PREFIX).toBe(RESERVED_RATE_LIMIT_KEY_PREFIX);
    for (const allowReservedKey of [undefined, false]) {
      expect(() =>
        validateLockCall({ ...ok, key: '$sdk.internal', allowReservedKey })
      ).toThrow(
        new RangeError(
          'lock key "$sdk.internal" starts with the reserved prefix "$": that namespace is reserved for Workflow SDK libraries. Set { allowReservedKey: true } only if your caller is one.'
        )
      );
    }
    expect(() =>
      validateLockCall({ ...ok, key: '$sdk.internal', allowReservedKey: true })
    ).not.toThrow();
    // Only a leading `$` is reserved.
    for (const key of ['a$b', 'k$', 'k']) {
      expect(() => validateLockCall({ ...ok, key })).not.toThrow();
    }
    // A long key is cut in the message.
    expect(() =>
      validateLockCall({ ...ok, key: `$${'x'.repeat(200)}` })
    ).toThrow(`lock key "$${'x'.repeat(63)}" starts with`);
  });

  it('accepts a priority from -600 to 600 seconds, and refuses anything else', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    expect(MIN_LOCK_PRIORITY).toBe(-600);
    expect(MAX_LOCK_PRIORITY).toBe(600);
    for (const priority of [undefined, -600, -1, 0, 1, 600]) {
      expect(() => validateLockCall({ ...ok, priority })).not.toThrow();
    }
    for (const priority of [
      -601,
      601,
      1.5,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '10',
      null,
      true,
      {},
    ]) {
      expect(() => validateLockCall({ ...ok, priority })).toThrow(RangeError);
    }
    expect(() => validateLockCall({ ...ok, priority: 601 })).toThrow(
      'lock priority must be a whole number of seconds from -600 to 600, got 601'
    );
    // Only the type of a value that is not a number is shown.
    expect(() => validateLockCall({ ...ok, priority: 'secret' })).toThrow(
      'lock priority must be a whole number of seconds from -600 to 600, got a string'
    );
  });

  it('sets no upper bound on concurrency: the World decides', () => {
    const ok = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    for (const concurrency of [
      256,
      257,
      1_024,
      1_025,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(() => validateLockCall({ ...ok, concurrency })).not.toThrow();
    }
  });
});

describe('decideLockAcquire', () => {
  it('holds at once while there is room, then queues in order', () => {
    const key = new Key();
    expect(key.acquire('a', T0, 2).result).toMatchObject({
      status: 'held',
      fencingToken: 1,
      leaseExpiresAtMs: T0 + DEFAULT_LOCK_LEASE_MS,
    });
    expect(key.acquire('b', T0, 2).result).toMatchObject({ status: 'held' });
    expect(key.acquire('c', T0, 2).result).toMatchObject({
      status: 'queued',
      retryAtMs: T0 + LOCK_NEAR_HEAD_BACKSTOP_MS,
    });
    expect(key.acquire('d', T0, 2).result.status).toBe('queued');
    expect(key.held()).toBe(2);
  });

  it('hands a released slot to the head, which claims it with that token', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0);
    key.acquire('c', T0);
    const released = key.release('a', T0 + 1);
    expect(released.result).toEqual({ released: true, leaseExpired: false });
    expect(released.handoffs).toEqual([
      {
        runId: 'b',
        correlationId: 'lock_1',
        fencingToken: 2,
        workflowName: 'wf_b',
      },
    ]);
    const claimed = key.acquire('b', T0 + 2);
    expect(claimed.result).toMatchObject({ status: 'held', fencingToken: 2 });
    // Claiming its own grant hands nothing to anyone.
    expect(claimed.handoffs).toEqual([]);
    expect(key.status('c')).toBe('queued');
  });

  it('converges on its own entry when asked again, taking no second slot', () => {
    const key = new Key();
    const first = key.acquire('a', T0, 2).result;
    const again = key.acquire('a', T0 + 1, 2).result;
    expect(again).toEqual(first);
    expect(key.held()).toBe(1);
  });

  it('admits each call against its own limit, FIFO', () => {
    const key = new Key();
    key.acquire('a', T0, 2);
    // A call that asks for 1 cannot go while one slot is used.
    expect(key.acquire('b', T0, 1).result.status).toBe('queued');
    // And nobody behind it is served first.
    expect(key.acquire('c', T0, 2).result.status).toBe('queued');
    key.release('a', T0 + 1);
    // b first; c, asking for 2, then fits beside it.
    expect(key.status('b')).toBe('granted');
    expect(key.status('c')).toBe('granted');
    expect(key.state.entries[lockEntryId('b', 'lock_1')]!.fencingToken).toBe(2);
    expect(key.state.entries[lockEntryId('c', 'lock_1')]!.fencingToken).toBe(3);
  });

  it('never answers held on its own expired lease', () => {
    const key = new Key();
    key.acquire('a', T0);
    expect(key.acquire('a', T0 + DEFAULT_LOCK_LEASE_MS).result).toEqual({
      status: 'closed',
      reason: 'expired',
    });
  });

  it(`refuses a new call with waitlist_full once ${MAX_LOCK_WAITERS} calls wait`, () => {
    const key = new Key();
    key.acquire('holder', T0);
    // The waitlist filled to its cap, written straight into the state.
    for (let i = 0; i < MAX_LOCK_WAITERS; i++) {
      const runId = `w${i}`;
      key.state.entries[lockEntryId(runId, 'lock_1')] = {
        runId,
        correlationId: 'lock_1',
        status: 'queued',
        concurrency: 1,
        leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
        wake: {},
        seq: ++key.state.lastSeq,
      };
    }
    const refused = key.acquire('late', T0 + 1);
    expect(refused.result).toEqual({ status: 'waitlist_full' });
    expect(refused.state.entries[lockEntryId('late', 'lock_1')]).toBe(
      undefined
    );
  });

  it('takes a smaller waitlist cap when one is given', () => {
    const key = new Key();
    key.acquire('holder', T0);
    key.acquire('w0', T0);
    key.acquire('w1', T0);
    const ask = (runId: string, maxWaiters?: number) =>
      decideLockAcquire(
        key.state,
        {
          runId,
          correlationId: 'lock_1',
          concurrency: 1,
          leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
          wake: {},
        },
        T0 + 1,
        maxWaiters
      ).result;
    expect(ask('late', 2)).toEqual({ status: 'waitlist_full' });
    expect(ask('late', 3).status).toBe('queued');
    expect(ask('late').status).toBe('queued');
  });

  it('frees an expired lease for the next write', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0);
    key.acquire('c', T0 + DEFAULT_LOCK_LEASE_MS);
    expect(key.status('a')).toBe('closed');
    expect(key.status('b')).toBe('granted');
    expect(key.release('a', T0 + DEFAULT_LOCK_LEASE_MS + 1).result).toEqual({
      released: false,
      leaseExpired: true,
    });
  });
});

describe('priority', () => {
  /** The runs granted by the writes since `from`, in order. */
  const grantedSince = (key: Key, from: number) => key.handoffs.slice(from);

  it('serves a higher priority first, and stores it only when it is not 0', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0 + 1_000);
    key.acquire('c', T0 + 2_000, 1, 0);
    key.acquire('d', T0 + 3_000, 1, 60);
    expect(key.state.entries[lockEntryId('c', 'lock_1')]).not.toHaveProperty(
      'priority'
    );
    expect(key.state.entries[lockEntryId('d', 'lock_1')]).toMatchObject({
      priority: 60,
      queuedAtMs: T0 + 3_000,
    });
    const from = key.handoffs.length;
    key.release('a', T0 + 4_000);
    expect(grantedSince(key, from)).toEqual(['d']);
    key.acquire('d', T0 + 4_001);
    key.release('d', T0 + 4_002);
    key.acquire('b', T0 + 4_003);
    key.release('b', T0 + 4_004);
    expect(grantedSince(key, from)).toEqual(['d', 'b', 'c']);
  });

  it('keeps equal priorities first come, first served', () => {
    const key = new Key();
    key.acquire('a', T0);
    for (const [i, run] of ['b', 'c', 'd'].entries()) {
      key.acquire(run, T0 + (i + 1) * 1_000, 1, 30);
    }
    const from = key.handoffs.length;
    key.release('a', T0 + 10_000);
    for (const [i, run] of ['b', 'c'].entries()) {
      key.acquire(run, T0 + 10_001 + i * 2);
      key.release(run, T0 + 10_002 + i * 2);
    }
    expect(grantedSince(key, from)).toEqual(['b', 'c', 'd']);
  });

  it('passes a call only within the priority difference (aging)', () => {
    const served = (waited: number) => {
      const key = new Key();
      key.acquire('a', T0);
      key.acquire('old', T0);
      key.acquire('new', T0 + waited * 1_000, 1, 300);
      const from = key.handoffs.length;
      key.release('a', T0 + waited * 1_000 + 1);
      return grantedSince(key, from)[0];
    };
    // A head start of 300 s does not pass a call that has waited 301 s.
    expect(served(301)).toBe('old');
    // Nor one that has waited exactly 300 s: equal ranks go by arrival.
    expect(served(300)).toBe('old');
    // It does pass one that has waited 299 s.
    expect(served(299)).toBe('new');
  });

  it('only queues a negative priority further back, never delaying an idle start', () => {
    const idle = new Key();
    expect(idle.acquire('low', T0, 1, -600).result).toMatchObject({
      status: 'held',
      fencingToken: 1,
    });
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('low', T0, 1, -60);
    key.acquire('later', T0 + 59_000);
    const from = key.handoffs.length;
    key.release('a', T0 + 59_001);
    expect(grantedSince(key, from)).toEqual(['later']);
  });

  it('admits a free slot with nobody waiting whatever the priority, and never preempts', () => {
    const key = new Key();
    key.acquire('a', T0, 2);
    // Room, nobody waiting: held at once, priority or not.
    expect(key.acquire('b', T0, 2, -600).result.status).toBe('held');
    // Full: the highest priority waits; no held slot is taken back.
    expect(key.acquire('c', T0, 2, 600).result.status).toBe('queued');
    expect(key.status('a')).toBe('held');
    expect(key.status('b')).toBe('held');
  });

  it('gives a high-priority arrival onto a long queue its near-head retry time', () => {
    const key = new Key();
    key.acquire('a', T0);
    for (let i = 0; i < 10; i++) key.acquire(`w${i}`, T0 + i);
    expect(key.acquire('vip', T0 + 100, 1, 600).result).toEqual({
      status: 'queued',
      retryAtMs: T0 + 100 + LOCK_NEAR_HEAD_BACKSTOP_MS,
    });
  });

  it('sends a grant back at now − priority, keeping its priority', () => {
    const sendBack = (priority: number) => {
      const key = new Key();
      key.acquire('a', T0);
      key.acquire('slow', T0, 1, priority);
      key.release('a', T0 + 1);
      expect(key.status('slow')).toBe('granted');
      key.acquire('next', T0 + 2);
      const due = T0 + LOCK_NEAR_HEAD_BACKSTOP_MS + LOCK_RETRY_SLACK_MS;
      key.acquire('next', due);
      return { key, due };
    };
    // 120 s ahead: rejoining at due − 120 s still ranks it before next, which
    // joined at T0 + 2, so it is granted again, with a new token.
    {
      const { key, due } = sendBack(120);
      const slow = key.state.entries[lockEntryId('slow', 'lock_1')]!;
      expect(slow).toMatchObject({
        status: 'granted',
        priority: 120,
        fencingToken: 3,
      });
      expect(key.status('next')).toBe('queued');
      expect(due - 120_000).toBeLessThan(T0 + 2);
    }
    // 30 s ahead: rejoining at due − 30 s ranks it behind next, which holds.
    {
      const { key, due } = sendBack(30);
      const slow = key.state.entries[lockEntryId('slow', 'lock_1')]!;
      expect(slow).toMatchObject({
        status: 'queued',
        priority: 30,
        queuedAtMs: due,
      });
      expect(lockQueueRank(slow)).toBe(due - 30_000);
      expect(key.status('next')).toBe('held');
    }
  });

  it('keeps the order of a stored queue from before priorities', () => {
    // Entries queued before priorities: a seq, no queuedAtMs, no priority.
    const legacy = (run: string, seq: number) => ({
      runId: run,
      correlationId: 'lock_1',
      status: 'queued' as const,
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      wake: {},
      seq,
    });
    const key = new Key();
    key.acquire('a', T0);
    key.state = {
      ...key.state,
      lastSeq: 3,
      entries: {
        ...key.state.entries,
        [lockEntryId('y', 'lock_1')]: legacy('y', 3),
        [lockEntryId('x', 'lock_1')]: legacy('x', 2),
      },
    };
    // A new call ranks behind them, whatever its priority: they joined first.
    key.acquire('vip', T0 + 1, 1, 600);
    key.acquire('plain', T0 + 2);
    expect(key.state.lastSeq).toBe(5);
    const from = key.handoffs.length;
    let now = T0 + 3;
    key.release('a', now);
    for (const run of ['x', 'y', 'vip']) {
      key.acquire(run, ++now);
      key.release(run, ++now);
    }
    expect(grantedSince(key, from)).toEqual(['x', 'y', 'vip', 'plain']);
  });

  it('keeps equal priorities in arrival order when the clock steps back', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('first', T0 + 10_000, 1, 30);
    // A write on a clock 5 s behind.
    key.acquire('second', T0 + 5_000, 1, 30);
    expect(key.state.entries[lockEntryId('second', 'lock_1')]!.queuedAtMs).toBe(
      T0 + 10_000
    );
    const from = key.handoffs.length;
    key.release('a', T0 + 10_001);
    expect(grantedSince(key, from)).toEqual(['first']);
  });

  it('keeps the priority an open call was created with', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0, 1, 60);
    key.acquire('b', T0 + 1, 1, -60);
    expect(key.state.entries[lockEntryId('b', 'lock_1')]!.priority).toBe(60);
  });
});

describe('the grace', () => {
  it("keeps a grant until its waiter's retry time, then sends it back", () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('slow', T0);
    key.acquire('next', T0);
    key.release('a', T0 + 1);
    expect(key.status('slow')).toBe('granted');
    // Past the grace, but not past slow's own retry time.
    key.acquire('next', T0 + 1 + LOCK_GRANT_GRACE_MS);
    expect(key.status('slow')).toBe('granted');
    const due = T0 + LOCK_NEAR_HEAD_BACKSTOP_MS + LOCK_RETRY_SLACK_MS;
    key.acquire('next', due);
    expect(key.status('slow')).toBe('queued');
    // The slot went to next, which was asking, and so holds it at once.
    expect(key.status('next')).toBe('held');
  });

  it('lets a waiter claim its own grant however late', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('slow', T0);
    key.release('a', T0 + 1);
    expect(key.acquire('slow', T0 + 10 * 60_000).result.status).toBe('held');
  });

  it('caps the wait for a retry time at a near-head backstop', () => {
    const at = (retryAtMs?: number) =>
      lockGraceRanOut(
        {
          runId: 'r',
          correlationId: 'c',
          status: 'granted',
          concurrency: 1,
          leaseTtlMs: MIN_LOCK_LEASE_MS,
          wake: {},
          grantedAtMs: T0,
          ...(retryAtMs !== undefined && { retryAtMs }),
        },
        T0 + LOCK_NEAR_HEAD_BACKSTOP_MS + LOCK_RETRY_SLACK_MS
      );
    expect(at(T0 + 60 * 60_000)).toBe(true);
    expect(at()).toBe(true);
  });
});

describe('decideLockRelease', () => {
  it('records a release already made under the token again', () => {
    const key = new Key();
    key.acquire('a', T0);
    const token = key.token('a');
    key.release('a', T0 + 1, token);
    expect(key.release('a', T0 + 2, token).result).toEqual({
      released: true,
      leaseExpired: false,
    });
  });

  it('refuses a token the call never held', () => {
    const key = new Key();
    key.acquire('a', T0);
    expect(key.release('a', T0 + 1, 99).result).toEqual({ notHeld: true });
    expect(key.release('nobody', T0 + 1, 1).result).toEqual({ notHeld: true });
    expect(key.held()).toBe(1);
  });
});

describe('closed calls', () => {
  it('leave the key state, which keeps only open calls and its counters', () => {
    const key = new Key();
    for (let i = 0; i < 50; i++) {
      key.acquire(`r${i}`, T0 + i);
      key.release(`r${i}`, T0 + i);
    }
    expect(key.state).toEqual({ lastToken: 50, lastSeq: 0, entries: {} });
    expect(key.closed.size).toBe(50);
    // Tokens still go up after every holder has left.
    expect(key.acquire('next', T0 + 100).result).toMatchObject({
      status: 'held',
      fencingToken: 51,
    });
  });

  it('answers a release long after another write expired the lease', () => {
    const key = new Key();
    key.acquire('a', T0);
    const token = key.token('a');
    key.acquire('b', T0);
    // b's write, past a's lease, closes a and hands b the slot.
    key.acquire('b', T0 + DEFAULT_LOCK_LEASE_MS);
    expect(key.state.entries[lockEntryId('a', 'lock_1')]).toBeUndefined();
    // Weeks later, a's run releases: its kept result answers.
    const late = T0 + DEFAULT_LOCK_LEASE_MS + 30 * 24 * 60 * 60_000;
    expect(key.release('a', late, token).result).toEqual({
      released: false,
      leaseExpired: true,
    });
    expect(key.release('a', late, token + 1).result).toEqual({
      notHeld: true,
    });
  });
});

describe('decideLockClose', () => {
  it('reclaims a held slot and hands it on', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0);
    expect(key.close('a', T0 + 1).handoffs.map((h) => h.runId)).toEqual(['b']);
    expect(key.status('a')).toBe('closed');
  });

  it('leaves a tombstone, so an acquire that lands later takes no slot', () => {
    const key = new Key();
    key.close('late', T0);
    expect(key.acquire('late', T0 + 1).result).toEqual({
      status: 'closed',
      reason: 'reclaimed',
    });
    expect(key.held()).toBe(0);
  });
});

describe('lockStateEventData', () => {
  it('maps each state to the event committed for it', () => {
    const call = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    expect(
      lockStateEventData(call, {
        status: 'held',
        fencingToken: 3,
        heldAtMs: T0,
        leaseExpiresAtMs: T0 + 60_000,
      }).eventType
    ).toBe('lock_acquired');
    expect(
      lockStateEventData(call, { status: 'queued', retryAtMs: T0 })
    ).toMatchObject({
      eventType: 'lock_created',
      eventData: { retryAt: new Date(T0) },
    });
    expect(lockStateEventData(call, { status: 'waitlist_full' })).toMatchObject(
      { eventType: 'lock_failed', eventData: { reason: 'waitlist_full' } }
    );
  });

  it('echoes the priority only when it is not 0', () => {
    const call = { key: 'k', concurrency: 1, leaseTtlMs: MIN_LOCK_LEASE_MS };
    const states = [
      {
        status: 'held',
        fencingToken: 3,
        heldAtMs: T0,
        leaseExpiresAtMs: T0 + 60_000,
      },
      { status: 'queued', retryAtMs: T0 },
      { status: 'waitlist_full' },
      { status: 'closed', reason: 'expired' },
    ] as const;
    for (const state of states) {
      expect(
        lockStateEventData({ ...call, priority: -30 }, state).eventData
      ).toMatchObject({ priority: -30 });
      expect(
        lockStateEventData({ ...call, priority: 0 }, state).eventData
      ).not.toHaveProperty('priority');
      expect(lockStateEventData(call, state).eventData).not.toHaveProperty(
        'priority'
      );
    }
  });
});
