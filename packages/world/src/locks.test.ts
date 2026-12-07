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
  MAX_LOCK_CONCURRENCY,
  MAX_LOCK_KEY_BYTES,
  MAX_LOCK_LEASE_MS,
  MIN_LOCK_LEASE_MS,
  validateLockCall,
} from './locks.js';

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

  acquire(run: string, now: number, concurrency = 1) {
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
    expect(() =>
      validateLockCall({ ...ok, leaseTtlMs: MAX_LOCK_LEASE_MS })
    ).not.toThrow();
    expect(MAX_LOCK_CONCURRENCY).toBe(1_024);
    expect(() =>
      validateLockCall({ ...ok, concurrency: MAX_LOCK_CONCURRENCY })
    ).not.toThrow();
    for (const bad of [
      { ...ok, key: '' },
      { ...ok, key: 'k'.repeat(MAX_LOCK_KEY_BYTES + 1) },
      { ...ok, concurrency: 0 },
      { ...ok, concurrency: 1.5 },
      { ...ok, concurrency: MAX_LOCK_CONCURRENCY + 1 },
      { ...ok, leaseTtlMs: MIN_LOCK_LEASE_MS - 1 },
      { ...ok, leaseTtlMs: MAX_LOCK_LEASE_MS + 1 },
    ]) {
      expect(() => validateLockCall(bad)).toThrow(RangeError);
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

  it('are moved out of a key state that still holds them', () => {
    const legacy: LockKeyState = {
      lastToken: 1,
      lastSeq: 0,
      entries: {
        [lockEntryId('old', 'lock_1')]: {
          runId: 'old',
          correlationId: 'lock_1',
          status: 'closed',
          concurrency: 1,
          leaseTtlMs: MIN_LOCK_LEASE_MS,
          wake: {},
          fencingToken: 1,
          closedReason: 'released',
          closedAtMs: T0,
        },
      },
    };
    const d = decideLockAcquire(
      legacy,
      {
        runId: 'new',
        correlationId: 'lock_1',
        concurrency: 1,
        leaseTtlMs: MIN_LOCK_LEASE_MS,
        wake: {},
      },
      T0 + 1
    );
    expect(Object.keys(d.state.entries)).toEqual([
      lockEntryId('new', 'lock_1'),
    ]);
    expect(d.closed).toEqual([
      {
        runId: 'old',
        correlationId: 'lock_1',
        reason: 'released',
        fencingToken: 1,
        closedAtMs: T0,
      },
    ]);
    expect(d.result).toMatchObject({ status: 'held', fencingToken: 2 });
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
      { eventType: 'lock_failed', eventData: { reason: 'waitlist-full' } }
    );
  });
});
