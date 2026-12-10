import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR, type World } from '@workflow/world';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { makeWorkerUtils } from 'graphile-worker';
import { ulid } from 'ulid';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
// These integration tests exercise the built runtime, like the conformance suite.
import { registerStepFunction } from '../../core/dist/private.js';
import {
  resumeHook,
  setWorld,
  workflowEntrypoint,
} from '../../core/dist/runtime.js';
import { dehydrateWorkflowArguments } from '../../core/dist/serialization.js';
import { createWorld } from '../src/index.js';
import { TestPool } from './pool.js';

async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeoutMs = 30_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for integration state');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const SPEC = SPEC_VERSION_SINGLE_ORCHESTRATOR;
const SEPPUKU = 'committing seppuku';

/**
 * A spec 9 run's delivery holds the run's lease while it waits on a hook. A
 * database outage while that delivery finishes must not leave a later hook
 * resume waiting for the stale-lock sweep (300 seconds by default) or Graphile
 * Worker's 4 hour lock reset.
 *
 * Triggers stand in for the outage: they refuse lease release, `failJob`,
 * `completeJob`, or `force_unlock_workers` a set number of times, then let
 * everything through, as a database that comes back does. Sequences count the
 * refusals, since `nextval` is not rolled back with the refused statement.
 */
describe.skipIf(process.platform === 'win32')(
  'run lease release during a database outage (real database, Graphile and runtime)',
  () => {
    let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
    let pool: TestPool;
    let world: World & { start(): Promise<void> };
    let server: Server;
    let stderr: string[] = [];
    const oldPort = process.env.PORT;
    const oldBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;

    const code = `
const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
const afterResume = useStep('outageAfterResume');
async function resumed(token) {
  const hook = createHook({ token });
  const value = await hook;
  return await afterResume(value);
}
globalThis.__private_workflows = new Map([['resumed', resumed]]);
`;

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:15-alpine').start();
      pool = new TestPool({
        connectionString: container.getConnectionUri(),
        max: 20,
      });
      await migrate(drizzle(pool), {
        migrationsFolder: fileURLToPath(
          new URL('../src/drizzle/migrations', import.meta.url)
        ),
        migrationsTable: 'workflow_migrations',
        migrationsSchema: 'workflow_drizzle',
      });
      const utils = await makeWorkerUtils({ pgPool: pool });
      await utils.migrate();
      await utils.release();

      // Short, so the delivery stops lingering and releases its lease well
      // before the hook is resumed.
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '200');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '200');
      const handler = workflowEntrypoint(code);
      server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        try {
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (value !== undefined)
              headers.set(key, Array.isArray(value) ? value.join(',') : value);
          }
          const response = await handler(
            new Request(`http://localhost${req.url}`, {
              method: 'POST',
              headers,
              body: Buffer.concat(chunks),
            })
          );
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          res.writeHead(500);
          res.end(String(error));
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No test server address');
      process.env.PORT = String(address.port);
      process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${address.port}`;
      // Graphile Worker reports a lost worker only through its logger.
      const write = process.stderr.write.bind(process.stderr);
      vi.spyOn(process.stderr, 'write').mockImplementation(((
        chunk: string | Uint8Array,
        ...rest: unknown[]
      ) => {
        stderr.push(String(chunk));
        return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write);
      world = createWorld({
        pool,
        queueConcurrency: 6,
        pollInterval: 50,
        applicationManagedShutdown: true,
      });
      setWorld(world);
      await world.start();
      registerStepFunction('outageAfterResume', async (value: string) => value);
    }, 120_000);

    afterEach(async () => {
      await pool.query(`
        DROP TRIGGER IF EXISTS refuse_lease_release ON workflow.workflow_run_delivery_leases;
        DROP TRIGGER IF EXISTS refuse_fail_job ON graphile_worker._private_jobs;
        DROP TRIGGER IF EXISTS refuse_complete_job ON graphile_worker._private_jobs;
        DROP TRIGGER IF EXISTS refuse_unlock_job ON graphile_worker._private_jobs;
        DROP FUNCTION IF EXISTS refuse_lease_release();
        DROP FUNCTION IF EXISTS refuse_fail_job();
        DROP FUNCTION IF EXISTS refuse_complete_job();
        DROP FUNCTION IF EXISTS refuse_unlock_job();
        DROP SEQUENCE IF EXISTS lease_release_refusals;
        DROP SEQUENCE IF EXISTS fail_job_refusals;
        DROP SEQUENCE IF EXISTS complete_job_refusals;
        DROP SEQUENCE IF EXISTS unlock_job_refusals;
      `);
      stderr = [];
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await world?.close?.();
      if (server) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      setWorld(undefined);
      await pool?.end();
      await container?.stop();
      if (oldPort === undefined) delete process.env.PORT;
      else process.env.PORT = oldPort;
      if (oldBaseUrl === undefined) delete process.env.WORKFLOW_LOCAL_BASE_URL;
      else process.env.WORKFLOW_LOCAL_BASE_URL = oldBaseUrl;
    });

    async function refuseRelease(sqlstate: string, times: number) {
      await pool.query(`
        CREATE SEQUENCE lease_release_refusals;
        CREATE FUNCTION refuse_lease_release() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('lease_release_refusals') <= ${times} THEN
            RAISE EXCEPTION 'lease release refused' USING ERRCODE = '${sqlstate}';
          END IF;
          RETURN OLD;
        END $$;
        CREATE TRIGGER refuse_lease_release
          BEFORE DELETE ON workflow.workflow_run_delivery_leases
          FOR EACH ROW EXECUTE FUNCTION refuse_lease_release();
      `);
    }

    async function refuseFailJob(sqlstate: string, times: number) {
      await pool.query(`
        CREATE SEQUENCE fail_job_refusals;
        -- failJob is the only update that sets last_error.
        CREATE FUNCTION refuse_fail_job() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.last_error IS DISTINCT FROM OLD.last_error
            AND nextval('fail_job_refusals') <= ${times} THEN
            RAISE EXCEPTION 'failJob refused' USING ERRCODE = '${sqlstate}';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER refuse_fail_job
          BEFORE UPDATE ON graphile_worker._private_jobs
          FOR EACH ROW EXECUTE FUNCTION refuse_fail_job();
      `);
    }

    async function refuseUnlockJob(sqlstate: string, times: number) {
      await pool.query(`
        CREATE SEQUENCE unlock_job_refusals;
        -- force_unlock_workers clears locked_by without changing last_error.
        CREATE FUNCTION refuse_unlock_job() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.locked_by IS NOT NULL AND NEW.locked_by IS NULL
            AND NEW.last_error IS NOT DISTINCT FROM OLD.last_error
            AND nextval('unlock_job_refusals') <= ${times} THEN
            RAISE EXCEPTION 'force_unlock_workers refused' USING ERRCODE = '${sqlstate}';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER refuse_unlock_job
          BEFORE UPDATE ON graphile_worker._private_jobs
          FOR EACH ROW EXECUTE FUNCTION refuse_unlock_job();
      `);
    }

    async function refuseCompleteJob(sqlstate: string, times: number) {
      await pool.query(`
        CREATE SEQUENCE complete_job_refusals;
        CREATE FUNCTION refuse_complete_job() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('complete_job_refusals') <= ${times} THEN
            RAISE EXCEPTION 'completeJob refused' USING ERRCODE = '${sqlstate}';
          END IF;
          RETURN OLD;
        END $$;
        CREATE TRIGGER refuse_complete_job
          BEFORE DELETE ON graphile_worker._private_jobs
          FOR EACH ROW EXECUTE FUNCTION refuse_complete_job();
      `);
    }

    async function refusals(sequence: string): Promise<number> {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${sequence}`
      );
      return Number(rows[0]?.n ?? 0);
    }

    async function startRunWaitingOnHook() {
      const runId = `wrun_${ulid()}`;
      const token = `outage-${ulid()}`;
      await world.events.create(runId, {
        eventType: 'run_created',
        specVersion: SPEC,
        eventData: {
          deploymentId: 'postgres',
          workflowName: 'resumed',
          input: await dehydrateWorkflowArguments([token], runId, undefined),
          executionContext: { workflowCoreVersion: '5.0.0' },
        },
      });
      await world.queue('__wkf_workflow_resumed', {
        runId,
        runSpecVersion: SPEC,
      });
      await until(
        async () => (await world.events.list({ runId })).data,
        (events) => events.some((event) => event.eventType === 'hook_created')
      );
      return { runId, token };
    }

    const leaseHeld = async (runId: string) =>
      (
        await pool.query(
          'SELECT 1 FROM workflow.workflow_run_delivery_leases WHERE run_id = $1',
          [runId]
        )
      ).rowCount === 1;

    const lockedJobs = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            'SELECT count(*) AS n FROM graphile_worker._private_jobs WHERE locked_by IS NOT NULL'
          )
        ).rows[0]?.n ?? 0
      );

    // Well below the 300 second stale window that recovered the run before.
    const RESUMED_WITHIN_MS = 15_000;

    it('retries a lease release refused by a server that is going away, including with a parked wake', async () => {
      // Refuse 5 times (~3s of backoff) so the hook resume arrives while the
      // release is retrying and parks its wake on the lease row, exercising
      // the transactional releaseSql + add_job path.
      await refuseRelease('57P01', 5);
      await refuseFailJob('57P01', 1);
      const { runId, token } = await startRunWaitingOnHook();
      await until(
        () => refusals('lease_release_refusals'),
        (count) => count >= 1
      );

      await resumeHook(token, 'payload');

      const run = await until(
        () => world.runs.get(runId),
        (current) =>
          current.status === 'completed' || current.status === 'failed',
        RESUMED_WITHIN_MS
      );
      expect(run.status).toBe('completed');
      expect(await refusals('lease_release_refusals')).toBeGreaterThanOrEqual(
        5
      );
      // The completed delivery did not fail its job.
      expect(await refusals('fail_job_refusals')).toBe(0);
      expect(stderr.some((line) => line.includes(SEPPUKU))).toBe(false);
    }, 60_000);

    it('unlocks and redelivers the job of a worker lost on failJob, retrying the unlock through connection loss', async () => {
      // Release fails with a non-connection error (P0001) so release is not
      // retried, and Graphile Worker's failJob hits 57P01 (connection loss it
      // does not retry), so the worker commits seppuku with the lease held.
      // force_unlock_workers also hits 57P01 twice before succeeding.
      await refuseRelease('P0001', 1);
      await refuseFailJob('57P01', 1);
      await refuseUnlockJob('57P01', 2);
      const { runId, token } = await startRunWaitingOnHook();
      await until(
        async () => stderr.some((line) => line.includes(SEPPUKU)),
        Boolean
      );

      await resumeHook(token, 'payload');

      const run = await until(
        () => world.runs.get(runId),
        (current) =>
          current.status === 'completed' || current.status === 'failed',
        RESUMED_WITHIN_MS
      );
      expect(run.status).toBe('completed');
      expect(await refusals('unlock_job_refusals')).toBeGreaterThanOrEqual(2);
      await until(
        () => leaseHeld(runId),
        (held) => !held,
        5_000
      );
    }, 60_000);

    it('retries an acknowledgement refused by a lost connection instead of leaving the job locked', async () => {
      // The delivery acknowledges its own job, fenced on its lock, before
      // Graphile Worker's completeJob, which then has no row to delete. The
      // refused delete is the delivery's acknowledgement: it is retried, so
      // the job is neither left locked (Graphile Worker giving up the worker)
      // nor failed and redelivered.
      await refuseCompleteJob('57P01', 1);
      await refuseFailJob('57P01', 1);
      const { runId, token } = await startRunWaitingOnHook();
      await until(
        () => refusals('complete_job_refusals'),
        (count) => count >= 1
      );
      await until(
        () => lockedJobs(),
        (count) => count === 0,
        RESUMED_WITHIN_MS
      );

      await resumeHook(token, 'payload');

      const run = await until(
        () => world.runs.get(runId),
        (current) =>
          current.status === 'completed' || current.status === 'failed',
        RESUMED_WITHIN_MS
      );
      expect(run.status).toBe('completed');
      expect(await refusals('fail_job_refusals')).toBe(0);
      expect(stderr.some((line) => line.includes(SEPPUKU))).toBe(false);
    }, 60_000);
  }
);
