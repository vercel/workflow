import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { HookResumeConflictError } from '@workflow/errors';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// These integration tests exercise the built runtime, like the conformance suite.
import { resumeHook, setWorld } from '../../core/dist/runtime.js';
import { createWorld } from '../src/index.js';
import { TestPool } from './pool.js';

const RUN_KEY = new Uint8Array(32).fill(7);

// world-postgres checks a resume's digest against the bytes it stores, and
// the run's payloads are encrypted with a fresh nonce on every call, so two
// calls with one key never write the same bytes.
describe.skipIf(process.platform === 'win32')(
  'resumeHook({ idempotencyKey }) on world-postgres',
  () => {
    let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
    let pool: TestPool;
    let world: World;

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
      world = createWorld({ pool, applicationManagedShutdown: true });
    }, 120_000);

    afterAll(async () => {
      setWorld(undefined);
      await world?.close?.();
      await pool?.end();
      await container?.stop();
    });

    async function setup() {
      const token = `approval:${Math.random()}`;
      const created = await world.events.create(null, {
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
      await world.events.create(runId, {
        eventType: 'run_started',
        specVersion: SPEC_VERSION_CURRENT,
      } as never);
      await world.events.create(runId, {
        eventType: 'hook_created',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: `hook_${runId}`,
        eventData: { token },
      } as never);
      setWorld({
        ...world,
        queue: vi.fn(async () => ({ messageId: null })),
        getEncryptionKeyForRun: async () => RUN_KEY,
      } as unknown as World);
      const received = async () =>
        (await world.events.list({ runId } as never)).data.filter(
          (event) => event.eventType === 'hook_received'
        );
      return { token, received };
    }

    it('records one hook_received for repeated and concurrent calls', async () => {
      const { token, received } = await setup();

      await resumeHook(token, { approved: true }, { idempotencyKey: 'req-1' });
      const again = await resumeHook(
        token,
        { approved: true },
        { idempotencyKey: 'req-1' }
      );
      const concurrent = await Promise.all(
        [1, 2, 3].map(() =>
          resumeHook(token, { approved: true }, { idempotencyKey: 'req-2' })
        )
      );

      expect(again.deduplicated).toBe(true);
      expect(concurrent.filter((r) => r.deduplicated)).toHaveLength(2);
      expect(await received()).toHaveLength(2);
    });

    it('rejects the same key with a different payload', async () => {
      const { token, received } = await setup();

      await resumeHook(token, { approved: true }, { idempotencyKey: 'req-1' });
      const error = await resumeHook(
        token,
        { approved: false },
        { idempotencyKey: 'req-1' }
      ).catch((e: unknown) => e);

      expect(HookResumeConflictError.is(error)).toBe(true);
      expect(await received()).toHaveLength(1);
    });

    it('records two events for two calls without a key', async () => {
      const { token, received } = await setup();

      await resumeHook(token, { approved: true });
      await resumeHook(token, { approved: true });

      expect(await received()).toHaveLength(2);
    });
  }
);
