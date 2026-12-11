import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { SPEC_VERSION_CURRENT } from '@workflow/world';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { resolveJobPrefix } from '../src/config.js';
import { createWorld } from '../src/index.js';
import { recoveryLockScope, withRecoveryLock } from '../src/recovery-lock.js';
import { TestPool } from './pool.js';

/**
 * Startup recovery is single-flight per job prefix and namespace: a process
 * starting while another recovers the same scope skips its own recovery.
 * See #3138.
 */
describe('startup recovery lock', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: TestPool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    pool = new TestPool({ connectionString: container.getConnectionUri() });
    await migrate(drizzle(pool), {
      migrationsFolder: fileURLToPath(
        new URL('../src/drizzle/migrations', import.meta.url)
      ),
      migrationsTable: 'workflow_migrations',
      migrationsSchema: 'workflow_drizzle',
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  test('lets one session recover a scope at a time, and other scopes alongside it', async () => {
    const holding = deferred();
    const entered = deferred();
    const held = withRecoveryLock(pool, 'scope-a', async () => {
      entered.resolve();
      await holding.promise;
    });
    await entered.promise;

    const sameScope = vi.fn(async () => {});
    expect(await withRecoveryLock(pool, 'scope-a', sameScope)).toBe(false);
    expect(sameScope).not.toHaveBeenCalled();

    const otherScope = vi.fn(async () => {});
    expect(await withRecoveryLock(pool, 'scope-b', otherScope)).toBe(true);
    expect(otherScope).toHaveBeenCalledTimes(1);

    holding.resolve();
    expect(await held).toBe(true);

    const afterRelease = vi.fn(async () => {});
    expect(await withRecoveryLock(pool, 'scope-a', afterRelease)).toBe(true);
    expect(afterRelease).toHaveBeenCalledTimes(1);
  });

  test('releases the lock when recovery throws', async () => {
    await expect(
      withRecoveryLock(pool, 'scope-throws', async () => {
        throw new Error('recovery failed');
      })
    ).rejects.toThrow('recovery failed');

    const next = vi.fn(async () => {});
    expect(await withRecoveryLock(pool, 'scope-throws', next)).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('recovers without the lock when its connection cannot be opened', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const unreachable = {
        options: { host: '127.0.0.1', port: 9, connectionTimeoutMillis: 500 },
      } as unknown as Pool;
      const recover = vi.fn(async () => {});
      expect(await withRecoveryLock(unreachable, 'scope-down', recover)).toBe(
        true
      );
      expect(recover).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Startup recovery lock unavailable')
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('a World started while another process recovers its scope enqueues nothing', async () => {
    const recoveryJobs = async (runId: string) => {
      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*) FROM graphile_worker._private_jobs WHERE key = $1',
        [`startup-recovery:${runId}`]
      );
      return Number(rows[0]?.count);
    };
    const runId = `wrun_${ulid()}`;
    const seeding = createWorld({ pool, skipWorkers: true });
    await seeding.events.create(runId, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId: 'postgres',
        workflowName: 'wfRecoveryLock',
        input: new Uint8Array([1]),
      },
    });
    await seeding.close();

    // Another process recovering this World's scope.
    const scope = recoveryLockScope(resolveJobPrefix({}), undefined);
    const holding = deferred();
    const entered = deferred();
    const held = withRecoveryLock(pool, scope, async () => {
      entered.resolve();
      await holding.promise;
    });
    await entered.promise;

    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const skipping = createWorld({ pool, queueConcurrency: 0 });
    try {
      await skipping.start();
      expect(await recoveryJobs(runId)).toBe(0);
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining('Startup recovery skipped')
      );
    } finally {
      info.mockRestore();
      await skipping.close();
    }

    holding.resolve();
    await held;

    const recovering = createWorld({ pool, queueConcurrency: 0 });
    try {
      await recovering.start();
      expect(await recoveryJobs(runId)).toBe(1);
    } finally {
      await recovering.close();
    }
  });
});
