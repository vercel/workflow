/**
 * `experimental_lock()` on the Postgres World: a `lock_created` asks the
 * key's lock for a slot under the key row's lock in the fenced write's
 * transaction and commits the decision in its place, a `lock_acquired` claims
 * a slot handed to a waiting call, a `lock_released` gives one back, and a
 * run's end reclaims its calls. Modelled on `rate-limits.test.ts`, plus
 * concurrent writers on one key.
 */

import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  EntityConflictError,
  LOCK_REFUSAL_CODES,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type AnyEventRequest,
  type Event,
  type EventResult,
  eventIdToSlot,
  type LockEntry,
  type LockKeyState,
  lockEntryId,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_RATE_LIMITS,
} from '@workflow/world';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createWorld } from '../src/index.js';
import { createEventsStorage } from '../src/storage.js';
import { TestPool } from './pool.js';

let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
// A fresh lock scope per test, so each one starts with idle keys.
let scope: string;
let storage: { events: ReturnType<typeof createEventsStorage> };

const skip = process.platform === 'win32';

beforeAll(async () => {
  if (skip) return;
  container = await new PostgreSqlContainer('postgres:15-alpine').start();
  const dbUrl = container.getConnectionUri();
  process.env.DATABASE_URL = dbUrl;
  process.env.WORKFLOW_POSTGRES_URL = dbUrl;
  execSync('pnpm db:push', {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: process.env,
  });
  pool = new TestPool({ connectionString: dbUrl, max: 16 });
}, 120_000);

afterAll(async () => {
  if (skip) return;
  await pool.end();
  await container.stop();
});

beforeEach(() => {
  if (skip) return;
  scope = `test_${ulid()}`;
  storage = {
    events: createEventsStorage(createClient(pool), {
      rateLimitScope: scope,
    }),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

const serialized = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)) as never;

async function createRun(specVersion: number = SPEC_VERSION_LOCKS) {
  const created = await storage.events.create('', {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_lock',
      workflowName: 'lockWorkflow',
      input: serialized([]),
    },
  } as AnyEventRequest);
  const runId = created.event?.runId as string;
  await inBand(runId, { eventType: 'run_started', specVersion });
  return runId;
}

/** An in-band write carrying the run's current fence count. */
async function inBand(runId: string, data: Record<string, unknown>) {
  const page = await storage.events.list({ runId });
  return storage.events.create(runId, data as AnyEventRequest, {
    inBand: true,
    expectedSeqInBand: page.snapshot?.seqInBand,
  });
}

let calls = 0;
const nextCorrelationId = () => `lock_${String(++calls).padStart(26, '0')}`;

function lockCreated(
  overrides: Record<string, unknown> = {},
  correlationId = nextCorrelationId()
) {
  return {
    eventType: 'lock_created',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId,
    eventData: {
      key: 'db',
      concurrency: 1,
      leaseTtlMs: 60 * 60_000,
      creatorMessageId: 'msg_1',
      ...overrides,
    },
  };
}

function lockAcquired(waiting: Event) {
  return {
    eventType: 'lock_acquired',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId: waiting.correlationId,
    eventData: { createdSlot: eventIdToSlot(waiting.eventId) },
  };
}

function lockReleased(correlationId: string, fencingToken: number) {
  return {
    eventType: 'lock_released',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId,
    eventData: { fencingToken },
  };
}

function committed(result: { event?: Event }): Event {
  if (!result.event) throw new Error('no event committed');
  return result.event;
}

function tokenOf(event: Event): number {
  if (event.eventType !== 'lock_acquired') {
    throw new Error(`not held: ${event.eventType}`);
  }
  return event.eventData.fencingToken as number;
}

async function keyState(key: string): Promise<LockKeyState> {
  const { rows } = await pool.query(
    'select state from workflow.workflow_lock_keys where scope = $1 and key = $2',
    [scope, key]
  );
  return rows[0]?.state;
}

async function setKeyState(key: string, state: LockKeyState): Promise<void> {
  await pool.query(
    'update workflow.workflow_lock_keys set state = $3 where scope = $1 and key = $2',
    [scope, key, JSON.stringify(state)]
  );
}

async function eventCount(runId: string): Promise<number> {
  return (await storage.events.list({ runId })).data.length;
}

describe.skipIf(skip)('locks on the Postgres World', () => {
  it('commits lock_acquired in place of a call that holds a slot at once', async () => {
    const runId = await createRun();
    const result = await inBand(runId, lockCreated());
    const event = committed(result);
    expect(event.eventType).toBe('lock_acquired');
    if (event.eventType !== 'lock_acquired') return;
    expect(event.eventData).toMatchObject({
      key: 'db',
      concurrency: 1,
      leaseTtlMs: 60 * 60_000,
      fencingToken: 1,
    });
    expect(
      event.eventData.leaseExpiresAt!.getTime() -
        event.eventData.heldAt!.getTime()
    ).toBe(60 * 60_000);
    expect(result.lockHandoffs).toBeUndefined();
    // Two slots: a second call holds one too.
    const other = committed(
      await inBand(runId, lockCreated({ key: 'pair', concurrency: 2 }))
    );
    const pair = committed(
      await inBand(runId, lockCreated({ key: 'pair', concurrency: 2 }))
    );
    expect([other.eventType, pair.eventType]).toEqual([
      'lock_acquired',
      'lock_acquired',
    ]);
  });

  it('sets no maximum concurrency of its own, past a 32-bit integer', async () => {
    const runId = await createRun();
    for (const concurrency of [257, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const key = `big:${concurrency}`;
      const correlationId = nextCorrelationId();
      const held = committed(
        await inBand(runId, lockCreated({ key, concurrency }, correlationId))
      );
      expect(held.eventType).toBe('lock_acquired');
      expect(held.eventData).toMatchObject({ key, concurrency });
      // Recorded with the call as asked, past a 32-bit integer.
      const { rows } = await pool.query(
        'select concurrency from workflow.workflow_lock_calls where run_id = $1 and correlation_id = $2',
        [runId, correlationId]
      );
      expect(Number(rows[0]?.concurrency)).toBe(concurrency);
      const released = committed(
        await inBand(runId, lockReleased(correlationId, tokenOf(held)))
      );
      expect(released.eventData).toMatchObject({ released: true });
    }
  });

  it('commits lock_created with retryAt for a call that has to wait', async () => {
    const a = await createRun();
    const b = await createRun();
    committed(await inBand(a, lockCreated()));
    const before = Date.now();
    const waiting = committed(await inBand(b, lockCreated()));
    expect(waiting.eventType).toBe('lock_created');
    if (waiting.eventType !== 'lock_created') return;
    expect(waiting.eventData.retryAt!.getTime()).toBeGreaterThan(before);
    // Kept, so the creating message arms the call's backstop.
    expect(waiting.eventData.creatorMessageId).toBe('msg_1');
    // Another key is not affected.
    expect(
      committed(await inBand(b, lockCreated({ key: 'other' }))).eventType
    ).toBe('lock_acquired');
  });

  it('hands a released slot to the waiters in order, and the waiter claims it with lock_acquired', async () => {
    const a = await createRun();
    const b = await createRun();
    const c = await createRun();
    const held = committed(await inBand(a, lockCreated()));
    const second = committed(await inBand(b, lockCreated()));
    const third = committed(await inBand(c, lockCreated()));
    expect([second.eventType, third.eventType]).toEqual([
      'lock_created',
      'lock_created',
    ]);

    const release = await inBand(
      a,
      lockReleased(held.correlationId, tokenOf(held))
    );
    expect(committed(release).eventData).toMatchObject({
      fencingToken: tokenOf(held),
      released: true,
      leaseExpired: false,
    });
    // The first waiter, and only it, gets the slot.
    expect(release.lockHandoffs).toEqual([
      {
        runId: b,
        correlationId: second.correlationId,
        fencingToken: tokenOf(held) + 1,
        deploymentId: 'dpl_lock',
        workflowName: 'lockWorkflow',
      },
    ]);

    // The second waiter is still queued.
    await expect(inBand(c, lockAcquired(third))).rejects.toThrow(TooEarlyError);

    const claimed = committed(await inBand(b, lockAcquired(second)));
    expect(claimed.eventType).toBe('lock_acquired');
    expect(claimed.eventData).toMatchObject({
      createdSlot: eventIdToSlot(second.eventId),
      key: 'db',
      concurrency: 1,
      fencingToken: release.lockHandoffs![0]!.fencingToken,
    });
    // Once only.
    const again = inBand(b, lockAcquired(second));
    await expect(again).rejects.toThrow(EntityConflictError);
    await expect(again).rejects.toMatchObject({
      code: 'lock-already-acquired',
    });

    const next = await inBand(
      b,
      lockReleased(claimed.correlationId, tokenOf(claimed))
    );
    expect(next.lockHandoffs?.map((h) => h.correlationId)).toEqual([
      third.correlationId,
    ]);
    expect(tokenOf(committed(await inBand(c, lockAcquired(third))))).toBe(
      next.lockHandoffs![0]!.fencingToken
    );
  });

  it('refuses a lock_acquired still queued with a 425, committing nothing', async () => {
    const a = await createRun();
    const b = await createRun();
    committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    const count = await eventCount(b);
    const error = await inBand(b, lockAcquired(waiting)).catch((e) => e);
    expect(TooEarlyError.is(error)).toBe(true);
    expect(error.retryAfter).toBeGreaterThanOrEqual(1);
    expect(error.retryAt).toBeInstanceOf(Date);
    expect(error.retryAt.getTime()).toBeGreaterThan(Date.now());
    expect(await eventCount(b)).toBe(count);
    // The call keeps its place: still queued, once.
    const state = await keyState('db');
    expect(state.entries[lockEntryId(b, waiting.correlationId)]?.status).toBe(
      'queued'
    );
  });

  it('releases a call another write closed while the release waited for the key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = await createRun();
    const held = committed(
      await inBand(a, lockCreated({ leaseTtlMs: 60_000 }))
    );
    const token = tokenOf(held);
    vi.setSystemTime(Date.now() + 61_000);
    // Another write holds the key's row, and in its housekeeping closes A's
    // call, whose lease ran out: gone from the key's state, closed on its row.
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query(
        'select state from workflow.workflow_lock_keys where scope = $1 and key = $2 for update',
        [scope, 'db']
      );
      // A's release reads its call's row, then waits for the key's.
      const release = inBand(a, lockReleased(held.correlationId, token));
      const outcome = release.then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      const deadline = performance.now() + 10_000;
      for (;;) {
        const { rows } = await pool.query(
          `select count(*)::int as n from pg_stat_activity
           where wait_event_type = 'Lock' and query ilike '%workflow_lock_keys%'`
        );
        if (rows[0].n > 0) break;
        if (performance.now() > deadline)
          throw new Error('the release never waited');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const state = await keyState('db');
      delete state.entries[lockEntryId(a, held.correlationId)];
      await other.query(
        'update workflow.workflow_lock_keys set state = $3 where scope = $1 and key = $2',
        [scope, 'db', JSON.stringify(state)]
      );
      await other.query(
        `update workflow.workflow_lock_calls
         set closed_reason = 'expired', fencing_token = $3, closed_at_ms = $4
         where run_id = $1 and correlation_id = $2`,
        [a, held.correlationId, token, Date.now()]
      );
      await other.query('commit');
      const settled = await outcome;
      expect('error' in settled ? settled.error : undefined).toBeUndefined();
      expect(
        committed((settled as { result: EventResult }).result).eventData
      ).toMatchObject({
        fencingToken: token,
        released: false,
        leaseExpired: true,
      });
    } finally {
      other.release();
    }
  });

  it('keeps what a 425 decided: a lease run out hands its slot on, returned on the error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = await createRun();
    const b = await createRun();
    const c = await createRun();
    committed(await inBand(a, lockCreated({ leaseTtlMs: 60_000 })));
    const second = committed(await inBand(b, lockCreated()));
    const third = committed(await inBand(c, lockCreated()));
    // A's lease runs out unreleased; C asks first, and still waits.
    vi.setSystemTime(Date.now() + 61_000);
    const error = await inBand(c, lockAcquired(third)).catch((e) => e);
    expect(TooEarlyError.is(error)).toBe(true);
    expect(error.lockHandoffs).toEqual([
      expect.objectContaining({
        runId: b,
        correlationId: second.correlationId,
      }),
    ]);
    // Committed, though the write was refused: B's grant stands.
    const state = await keyState('db');
    expect(state.entries[lockEntryId(b, second.correlationId)]?.status).toBe(
      'granted'
    );
    expect(committed(await inBand(b, lockAcquired(second))).eventType).toBe(
      'lock_acquired'
    );
  });

  it('commits lock_failed in place of a lock_acquired whose call ended, and refuses one from a client', async () => {
    const a = await createRun();
    const b = await createRun();
    committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    // The call ends before it is claimed: its entry leaves the key's state
    // and its row keeps how it ended.
    const state = await keyState('db');
    delete state.entries[lockEntryId(b, waiting.correlationId)];
    await setKeyState('db', state);
    await pool.query(
      `update workflow.workflow_lock_calls
         set closed_reason = 'withdrawn', closed_at_ms = $3
       where run_id = $1 and correlation_id = $2`,
      [b, waiting.correlationId, Date.now()]
    );

    const failed = committed(await inBand(b, lockAcquired(waiting)));
    expect(failed.eventType).toBe('lock_failed');
    expect(failed.eventData).toMatchObject({
      createdSlot: eventIdToSlot(waiting.eventId),
      key: 'db',
      reason: 'withdrawn',
    });

    await expect(
      inBand(b, {
        eventType: 'lock_failed',
        specVersion: SPEC_VERSION_LOCKS,
        correlationId: nextCorrelationId(),
        eventData: { reason: 'waitlist_full' },
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('releases by fencing token, answers a retried release the same, and refuses a wrong token', async () => {
    const runId = await createRun();
    const held = committed(await inBand(runId, lockCreated()));
    const token = tokenOf(held);

    const wrong = inBand(runId, lockReleased(held.correlationId, token + 7));
    await expect(wrong).rejects.toThrow(WorkflowWorldError);
    await expect(wrong).rejects.toMatchObject({
      status: 422,
      code: LOCK_REFUSAL_CODES.NOT_HELD,
    });

    const released = committed(
      await inBand(runId, lockReleased(held.correlationId, token))
    );
    expect(released.eventType).toBe('lock_released');
    expect(released.eventData).toMatchObject({
      fencingToken: token,
      released: true,
      leaseExpired: false,
    });
    // A retry of the same release says the same.
    const retried = committed(
      await inBand(runId, lockReleased(held.correlationId, token))
    );
    expect(retried.eventData).toMatchObject({
      released: true,
      leaseExpired: false,
    });

    // A call the run never made.
    await expect(
      inBand(runId, lockReleased(nextCorrelationId(), 1))
    ).rejects.toMatchObject({
      status: 422,
      code: LOCK_REFUSAL_CODES.CALL_UNKNOWN,
    });
  });

  it('releases nothing for a lease that ran out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const runId = await createRun();
    const held = committed(
      await inBand(runId, lockCreated({ leaseTtlMs: 60_000 }))
    );
    vi.setSystemTime(Date.now() + 61_000);
    const released = committed(
      await inBand(runId, lockReleased(held.correlationId, tokenOf(held)))
    );
    expect(released.eventData).toMatchObject({
      released: false,
      leaseExpired: true,
    });
  });

  it('refuses a lock_acquired whose createdSlot is not its own lock_created', async () => {
    const a = await createRun();
    const b = await createRun();
    committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    const other = committed(await inBand(b, lockCreated()));
    for (const createdSlot of [1, eventIdToSlot(other.eventId), undefined]) {
      const refused = inBand(b, {
        ...lockAcquired(waiting),
        eventData: { createdSlot },
      });
      await expect(refused).rejects.toMatchObject({
        status: 422,
        code: LOCK_REFUSAL_CODES.ACQUIRED_WITHOUT_CREATED,
      });
    }
    // A call the run never made.
    await expect(
      inBand(b, { ...lockAcquired(waiting), correlationId: 'lock_unknown' })
    ).rejects.toMatchObject({
      status: 422,
      code: LOCK_REFUSAL_CODES.CALL_UNKNOWN,
    });
  });

  it('answers a release long after another write expired the lease', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = await createRun();
    const b = await createRun();
    const held = committed(
      await inBand(a, lockCreated({ leaseTtlMs: 60_000 }))
    );
    // Another run's write, past the lease, closes it and takes the slot.
    vi.setSystemTime(Date.now() + 60_000);
    expect(committed(await inBand(b, lockCreated())).eventType).toBe(
      'lock_acquired'
    );
    expect(
      (await keyState('db')).entries[lockEntryId(a, held.correlationId)]
    ).toBeUndefined();
    // Weeks later, the run releases: the result kept on its call answers.
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60_000);
    expect(
      committed(
        await inBand(a, lockReleased(held.correlationId, tokenOf(held)))
      ).eventData
    ).toEqual({ fencingToken: 1, released: false, leaseExpired: true });
    // And its retry, the same.
    expect(
      committed(
        await inBand(a, lockReleased(held.correlationId, tokenOf(held)))
      ).eventData
    ).toEqual({ fencingToken: 1, released: false, leaseExpired: true });
  });

  it('keeps a key row to its open calls, so a write costs the same however many calls came before', async () => {
    // The median of `cycles` acquire + release cycles on `key`, each of a
    // fresh run, so a run's own growing log does not weigh in.
    const cycle = async (key: string, cycles: number) => {
      const times: number[] = [];
      for (let i = 0; i < cycles; i++) {
        const runId = await createRun();
        const started = performance.now();
        const held = committed(await inBand(runId, lockCreated({ key })));
        await inBand(runId, lockReleased(held.correlationId, tokenOf(held)));
        times.push(performance.now() - started);
      }
      return times.sort((x, y) => x - y)[Math.floor(cycles / 2)]!;
    };
    // 10,000 calls of other runs on `busy`, all ended, as a busy week of
    // history leaves them, written straight to the tables for speed.
    await cycle('busy', 1);
    await pool.query(
      `insert into workflow.workflow_lock_calls
         (run_id, correlation_id, scope, key, concurrency, lease_ttl_ms, closed_reason, fencing_token, closed_at_ms)
       select 'wrun_past' || i, 'lock_1', $1, 'busy', 1, 3600000, 'released', i + 1, $2
       from generate_series(1, 10000) as i`,
      [scope, Date.now()]
    );
    await pool.query(
      `update workflow.workflow_lock_keys set state = jsonb_set(state, '{lastToken}', '10001')
       where scope = $1 and key = 'busy'`,
      [scope]
    );
    await cycle('empty', 3);
    await cycle('busy', 3);
    const empty = await cycle('empty', 15);
    const busy = await cycle('busy', 15);
    console.log(
      `lock cycle: empty key ${empty.toFixed(1)} ms, after 10,000 calls ${busy.toFixed(1)} ms`
    );
    // The same cost, within noise; it grew ~6x with this history before.
    expect(busy).toBeLessThan(empty * 2 + 10);
    const state = await keyState('busy');
    expect(state.entries).toEqual({});
    expect(state.lastToken).toBe(10_001 + 3 + 15);
  }, 120_000);

  it('refuses a repeated lock_created that asks for another call than it recorded', async () => {
    const runId = await createRun();
    const correlationId = nextCorrelationId();
    // Recorded, with no event of its own yet (as a client other than the
    // SDK could leave it).
    await pool.query(
      `insert into workflow.workflow_lock_calls
         (run_id, correlation_id, scope, key, concurrency, lease_ttl_ms)
       values ($1, $2, $3, 'db', 1, 3600000)`,
      [runId, correlationId, scope]
    );
    for (const overrides of [{ concurrency: 2 }, { leaseTtlMs: 120_000 }]) {
      await expect(
        inBand(runId, lockCreated(overrides, correlationId))
      ).rejects.toMatchObject({
        status: 422,
        code: LOCK_REFUSAL_CODES.REQUEST_MISMATCH,
      });
    }
    expect(
      committed(await inBand(runId, lockCreated({}, correlationId))).eventType
    ).toBe('lock_acquired');
  });

  it('refuses a second lock_created for a call, taking no second slot', async () => {
    const runId = await createRun();
    const correlationId = nextCorrelationId();
    committed(
      await inBand(runId, lockCreated({ concurrency: 2 }, correlationId))
    );
    await expect(
      inBand(runId, lockCreated({ concurrency: 2 }, correlationId))
    ).rejects.toThrow(EntityConflictError);
    const state = await keyState('db');
    expect(Object.keys(state.entries)).toEqual([
      lockEntryId(runId, correlationId),
    ]);
    // The second slot is still free.
    expect(
      committed(await inBand(runId, lockCreated({ concurrency: 2 }))).eventType
    ).toBe('lock_acquired');
  });

  it("reclaims a finished run's calls, handing its slot to another run's waiter, and tombstones a call with no entry", async () => {
    const a = await createRun();
    const b = await createRun();
    const held = committed(await inBand(a, lockCreated()));
    // A's own waiter on the key, which ends with it.
    committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    // A call of A's recorded on a key with no entry for it.
    const orphan = nextCorrelationId();
    await pool.query(
      `insert into workflow.workflow_lock_calls
         (run_id, correlation_id, scope, key, concurrency, lease_ttl_ms)
       values ($1, $2, $3, $4, 1, 3600000)`,
      [a, orphan, scope, 'orphaned']
    );

    const done = await inBand(a, {
      eventType: 'run_completed',
      specVersion: SPEC_VERSION_LOCKS,
      eventData: { output: serialized(null) },
    });
    expect(done.run?.status).toBe('completed');
    expect(done.lockHandoffs).toEqual([
      expect.objectContaining({
        runId: b,
        correlationId: waiting.correlationId,
        // The second grant: the first went to A's own waiter, which then
        // ended with A.
        fencingToken: tokenOf(held) + 2,
      }),
    ]);
    // A's calls left the key's state with its run.
    const state = await keyState('db');
    expect(state.entries[lockEntryId(a, held.correlationId)]).toBeUndefined();
    expect((await keyState('orphaned')).entries).toEqual({});
    const { rows } = await pool.query(
      'select 1 from workflow.workflow_lock_calls where run_id = $1',
      [a]
    );
    expect(rows).toHaveLength(0);

    expect(committed(await inBand(b, lockAcquired(waiting))).eventType).toBe(
      'lock_acquired'
    );
  });

  it('refuses lock events it may not decide', async () => {
    const old = await createRun(SPEC_VERSION_RATE_LIMITS);
    await expect(inBand(old, lockCreated())).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(`spec version ${SPEC_VERSION_LOCKS}`),
    });
    const runId = await createRun();
    // Out of band.
    await expect(
      storage.events.create(runId, lockCreated() as AnyEventRequest)
    ).rejects.toMatchObject({ status: 400 });
    // Out of bounds.
    await expect(
      inBand(runId, lockCreated({ concurrency: 0 }))
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      inBand(runId, lockCreated({ leaseTtlMs: 1_000 }))
    ).rejects.toMatchObject({ status: 400 });
    // None of it touched a key.
    expect(await keyState('db')).toBeUndefined();
  });

  it('refuses a reserved $ key unless the call opts in', async () => {
    const runId = await createRun();
    await expect(
      inBand(runId, lockCreated({ key: '$sdk.internal' }))
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('reserved prefix "$"'),
    });
    // The refused call touched no key.
    expect(await keyState('$sdk.internal')).toBeUndefined();
    const allowed = committed(
      await inBand(
        runId,
        lockCreated({ key: '$sdk.internal', allowReservedKey: true })
      )
    );
    expect(allowed.eventType).toBe('lock_acquired');
    // The opt-in is the request's, not part of the committed call.
    expect(allowed.eventData).not.toHaveProperty('allowReservedKey');
    // Only a leading `$` is reserved.
    expect(
      committed(await inBand(runId, lockCreated({ key: 'a$b' }))).eventType
    ).toBe('lock_acquired');
  });

  describe('priority', () => {
    it('accepts a priority from -600 to 600, and refuses anything else with a 400', async () => {
      const runId = await createRun();
      for (const priority of [-601, 601, 1.5, '5', null]) {
        await expect(
          inBand(runId, lockCreated({ key: 'p', priority }))
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringMatching(
            /lock priority must be a whole number of seconds from -600 to 600/
          ),
        });
      }
      for (const priority of [-600, 0, 600]) {
        const held = committed(
          await inBand(runId, lockCreated({ key: `p${priority}`, priority }))
        );
        expect(held.eventType).toBe('lock_acquired');
        if (priority === 0)
          expect(held.eventData).not.toHaveProperty('priority');
        else expect(held.eventData).toMatchObject({ priority });
      }
    });

    it('serves a higher priority first, echoing it, and records it on the call row', async () => {
      const a = await createRun();
      const b = await createRun();
      const c = await createRun();
      const held = committed(await inBand(a, lockCreated()));
      const plain = committed(await inBand(b, lockCreated()));
      const urgent = committed(await inBand(c, lockCreated({ priority: 60 })));
      expect(plain.eventData).not.toHaveProperty('priority');
      expect(urgent.eventData).toMatchObject({ priority: 60 });
      const { rows } = await pool.query(
        'select correlation_id, priority from workflow.workflow_lock_calls where run_id = any($1) order by correlation_id',
        [[b, c]]
      );
      expect(rows).toEqual([
        { correlation_id: plain.correlationId, priority: null },
        { correlation_id: urgent.correlationId, priority: 60 },
      ]);
      const released = await inBand(
        a,
        lockReleased(held.correlationId, tokenOf(held))
      );
      expect(released.lockHandoffs).toMatchObject([
        { runId: c, correlationId: urgent.correlationId },
      ]);
      const claimed = committed(await inBand(c, lockAcquired(urgent)));
      expect(claimed.eventType).toBe('lock_acquired');
      expect(claimed.eventData).toMatchObject({ priority: 60 });
    });

    it('holds a negative priority at once on an idle key', async () => {
      const runId = await createRun();
      const held = committed(
        await inBand(runId, lockCreated({ key: 'idle', priority: -600 }))
      );
      expect(held.eventType).toBe('lock_acquired');
    });

    it('refuses a repeat of a call with another priority', async () => {
      const runId = await createRun();
      for (const [recorded, asked] of [
        [60, 0],
        [60, 30],
        [null, 5],
      ] as const) {
        const correlationId = nextCorrelationId();
        await pool.query(
          `insert into workflow.workflow_lock_calls
             (run_id, correlation_id, scope, key, concurrency, lease_ttl_ms, priority)
           values ($1, $2, $3, 'db', 1, 3600000, $4)`,
          [runId, correlationId, scope, recorded]
        );
        await expect(
          inBand(runId, lockCreated({ priority: asked }, correlationId))
        ).rejects.toMatchObject({
          status: 422,
          code: LOCK_REFUSAL_CODES.REQUEST_MISMATCH,
        });
      }
      // A claim that names another priority than its lock_created's.
      committed(await inBand(runId, lockCreated({ key: 'claim' })));
      const waiting = committed(
        await inBand(runId, lockCreated({ key: 'claim', priority: 10 }))
      );
      await expect(
        inBand(runId, {
          ...lockAcquired(waiting),
          eventData: {
            createdSlot: eventIdToSlot(waiting.eventId),
            priority: 20,
          },
        })
      ).rejects.toMatchObject({
        status: 422,
        code: LOCK_REFUSAL_CODES.REQUEST_MISMATCH,
      });
    });

    it('keeps the order of a stored queue from before priorities', async () => {
      const a = await createRun();
      const held = committed(await inBand(a, lockCreated({ key: 'old' })));
      // A waiter as a write before priorities stored it: a seq, no
      // queuedAtMs, no priority.
      const state = await keyState('old');
      const legacy: LockEntry = {
        runId: 'wrun_legacy',
        correlationId: 'lock_legacy',
        status: 'queued',
        concurrency: 1,
        leaseTtlMs: 60 * 60_000,
        wake: {},
        seq: state.lastSeq + 1,
      };
      await setKeyState('old', {
        ...state,
        lastSeq: state.lastSeq + 1,
        entries: {
          ...state.entries,
          [lockEntryId(legacy.runId, legacy.correlationId)]: legacy,
        },
      });
      const b = await createRun();
      const urgent = committed(
        await inBand(b, lockCreated({ key: 'old', priority: 600 }))
      );
      expect(urgent.eventType).toBe('lock_created');
      const released = await inBand(
        a,
        lockReleased(held.correlationId, tokenOf(held))
      );
      expect(released.lockHandoffs).toMatchObject([
        { runId: 'wrun_legacy', correlationId: 'lock_legacy' },
      ]);
    });
  });

  it('never admits more calls on one key than its concurrency, however they race', async () => {
    const runs = await Promise.all(
      Array.from({ length: 12 }, () => createRun())
    );
    // Every write in flight at once, each on its own run (so its own
    // fence), all on one key with 3 slots.
    const results: EventResult[] = await Promise.all(
      runs.map((runId) =>
        inBand(runId, lockCreated({ key: 'raced', concurrency: 3 }))
      )
    );
    const types = results.map((result) => committed(result).eventType);
    expect(types.filter((t) => t === 'lock_acquired')).toHaveLength(3);
    expect(types.filter((t) => t === 'lock_created')).toHaveLength(9);
    const tokens = results
      .map((result) => committed(result))
      .filter((event) => event.eventType === 'lock_acquired')
      .map(tokenOf);
    expect(new Set(tokens).size).toBe(3);
    const state = await keyState('raced');
    const entries = Object.values(state.entries);
    expect(entries.filter((e) => e.status === 'held')).toHaveLength(3);
    expect(entries.filter((e) => e.status === 'queued')).toHaveLength(9);
    // Their places in the queue are distinct.
    expect(
      new Set(entries.filter((e) => e.status === 'queued').map((e) => e.seq))
        .size
    ).toBe(9);
  }, 60_000);

  it('declares locks but no lock ticks, and mints spec 11 by default', async () => {
    const previous = process.env.WORKFLOW_SPEC_VERSION;
    delete process.env.WORKFLOW_SPEC_VERSION;
    // Closed after: creating it opens the streamer's LISTEN connection,
    // which the container's stop in afterAll would otherwise terminate.
    const world = createWorld({ pool });
    try {
      expect(world.capabilities?.locks).toBe(true);
      expect(world.capabilities?.lockPriority).toBe(true);
      expect(world.capabilities?.rateEventsInBatch).toBeUndefined();
      expect(world.specVersion).toBe(SPEC_VERSION_LOCKS);
      // No lock ticks: the runtime marks no lock_created with `lockTicks`,
      // and every waiter keeps its own backstop timer.
      expect(world.capabilities?.lockTicks).toBeUndefined();
      expect(world.locks).toBeUndefined();
    } finally {
      await world.close?.();
      if (previous === undefined) delete process.env.WORKFLOW_SPEC_VERSION;
      else process.env.WORKFLOW_SPEC_VERSION = previous;
    }
  });
});
