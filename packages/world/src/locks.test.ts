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
  lockStateEventData,
  MAX_LOCK_KEY_BYTES,
  MAX_LOCK_LEASE_MS,
  MAX_LOCK_WAITERS,
  MIN_LOCK_LEASE_MS,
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

  acquire(run: string, now: number, concurrency = 1, noWait?: boolean) {
    return this.apply(
      decideLockAcquire(
        this.state,
        {
          runId: run,
          correlationId: 'lock_1',
          concurrency,
          leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
          wake: { workflowName: `wf_${run}` },
          closed: this.closedOf(run),
          ...(noWait !== undefined && { noWait }),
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

describe('decideLockAcquire with noWait', () => {
  it('holds a free key at once, as a normal hold', () => {
    const key = new Key();
    expect(key.acquire('a', T0, 1, true).result).toEqual({
      status: 'held',
      fencingToken: 1,
      heldAtMs: T0,
      leaseExpiresAtMs: T0 + DEFAULT_LOCK_LEASE_MS,
    });
    expect(key.status('a')).toBe('held');
    // Released and handed on like any held slot.
    key.acquire('b', T0);
    expect(key.release('a', T0 + 1).result).toEqual({
      released: true,
      leaseExpired: false,
    });
    expect(key.handoffs).toEqual(['b']);
  });

  it('answers not_free on a held key, and adds nothing to the queue', () => {
    const key = new Key();
    key.acquire('a', T0);
    const before = structuredClone(key.state);
    const decision = key.acquire('b', T0, 1, true);
    expect(decision.result).toEqual({ status: 'not_free' });
    expect(decision.handoffs).toEqual([]);
    expect(decision.closed).toEqual([]);
    // No entry, no place in the queue, no token drawn.
    expect(key.state).toEqual(before);
    expect(key.status('b')).toBeUndefined();
  });

  it('answers not_free when a slot is free but another call is queued', () => {
    const key = new Key();
    key.acquire('a', T0, 1);
    key.acquire('b', T0, 1);
    expect(key.status('b')).toBe('queued');
    // Room for two by its own concurrency, but b is waiting: no passing.
    const decision = key.acquire('c', T0, 2, true);
    expect(decision.result).toEqual({ status: 'not_free' });
    expect(key.status('c')).toBeUndefined();
    expect(Object.keys(key.state.entries)).toHaveLength(2);
    // The same call without noWait queues behind b.
    expect(key.acquire('c', T0, 2).result.status).toBe('queued');
  });

  it('answers not_free on a full waitlist too, never waitlist_full', () => {
    const key = new Key();
    key.acquire('a', T0);
    key.acquire('b', T0);
    const decision = decideLockAcquire(
      key.state,
      {
        runId: 'c',
        correlationId: 'lock_1',
        concurrency: 1,
        leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
        wake: {},
        noWait: true,
      },
      T0,
      1
    );
    expect(decision.result).toEqual({ status: 'not_free' });
  });

  it('does its housekeeping first, so a lease that ran out frees the slot', () => {
    const key = new Key();
    key.acquire('a', T0);
    const later = T0 + DEFAULT_LOCK_LEASE_MS;
    expect(key.acquire('b', later, 1, true).result).toMatchObject({
      status: 'held',
      fencingToken: 2,
    });
    expect(key.closed.get(lockEntryId('a', 'lock_1'))?.reason).toBe('expired');
  });

  it('converges on its own entry when an admitted call asks again', () => {
    const key = new Key();
    key.acquire('a', T0, 1, true);
    expect(key.acquire('a', T0 + 1, 1, true).result).toMatchObject({
      status: 'held',
      fencingToken: 1,
    });
    expect(key.held()).toBe(1);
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
    expect(lockStateEventData(call, { status: 'not_free' })).toEqual({
      eventType: 'lock_failed',
      eventData: { ...call, reason: 'held' },
    });
  });
});
