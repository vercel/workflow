/**
 * The `experimental_lock()` lease rule on the Postgres World, driven by the
 * built runtime, Graphile and the World's own lock store: the rule is the
 * SDK's, so it behaves as on the append-only test World and the Local World
 * (core's `lock-lease.runtime.test.ts` and `lock-lease-world-local.test.ts`).
 * A step that runs past the lease finishes; the next step throws
 * `LockLostError` and writes nothing; a release after that reports the lease
 * ran out; a retry that would start after the lease passed fails with
 * `LockLostError` without running.
 *
 * The clock jumps past the lease inside a step body (the fake clock keeps
 * advancing in real time otherwise), as for a step that ran longer than the
 * lease; the retry case waits past it on that clock. The World decides leases on the runtime's clock, and an in-band
 * write's time is the one its orchestrator chose.
 */
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { type Event, SPEC_VERSION_LOCKS, type World } from '@workflow/world';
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
import { setWorld, workflowEntrypoint } from '../../core/dist/runtime.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../core/dist/serialization.js';
import { createWorld } from '../src/index.js';
import { TestPool } from './pool.js';

async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeoutMs = 60_000
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (performance.now() > deadline)
      throw new Error('Timed out waiting for integration state');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const LEASE_MS = 60_000;
const ran = new Map<string, number>();
const count = (name: string) => ran.set(name, (ran.get(name) ?? 0) + 1);

const code = `
const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
const passLease = useStep("pgl_pass_lease");
const work = useStep("pgl_work");
const flaky = useStep("pgl_flaky");
async function leased(key, mode) {
  const slot = await lock(key, { lease: "1m" });
  const caught = {};
  if (mode === "retry") {
    try {
      await flaky();
    } catch (error) {
      caught.retry = error.name + ":" + error.fencingToken;
    }
  } else {
    await passLease();
    try {
      await work("under-lock");
    } catch (error) {
      caught.step = error.name + ":" + error.fencingToken;
    }
    try {
      await sleep("1s");
    } catch (error) {
      caught.sleep = error.name;
    }
  }
  const released = await slot.release();
  const reconciled = await work("reconcile");
  return { caught, released, reconciled, token: slot.fencingToken };
}
globalThis.__private_workflows = new Map([['leased', leased]]);
`;

describe.skipIf(process.platform === 'win32')(
  'the lock lease rule on the Postgres World (real database, Graphile and runtime)',
  () => {
    let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
    let pool: TestPool;
    let world: World & { start(): Promise<void> };
    let server: Server;
    const oldPort = process.env.PORT;
    const oldBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;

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
      world = createWorld({
        pool,
        queueConcurrency: 4,
        pollInterval: 50,
        applicationManagedShutdown: true,
      });
      setWorld(world);
      await world.start();
      registerStepFunction('pgl_pass_lease', async () => {
        count('pgl_pass_lease');
        vi.setSystemTime(Date.now() + LEASE_MS + 30_000);
        return 'passed';
      });
      registerStepFunction('pgl_work', async (label: string) => {
        count(`pgl_work:${label}`);
        return `worked ${label}`;
      });
      // Its first attempt runs past the lease, then fails: a jump of the
      // clock would also push the retry's Graphile job, which the World
      // schedules on the runtime's clock, past the test's time. It waits on
      // the clock the World and the retry decision read (the fake one): a
      // busy machine's event loop makes that clock fall behind real time, so
      // a fixed real-time wait could end before the lease passed on it.
      registerStepFunction('pgl_flaky', async () => {
        count('pgl_flaky');
        if (ran.get('pgl_flaky') === 1) {
          const pastLease = Date.now() + LEASE_MS + 2_000;
          while (Date.now() < pastLease) {
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          throw new Error('flaky');
        }
        return 'flaky done';
      });
      // The clock runs on in real time, and jumps only inside the steps.
      vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    }, 120_000);

    afterAll(async () => {
      vi.useRealTimers();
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

    // Back to the real time after a test that jumped the clock: Graphile
    // schedules the World's jobs on the runtime's clock.
    afterEach(() => {
      vi.setSystemTime(vi.getRealSystemTime());
    });

    async function run(mode: 'step' | 'retry') {
      const runId = `wrun_${ulid()}`;
      await world.events.create(runId, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_LOCKS,
        eventData: {
          deploymentId: 'postgres',
          workflowName: 'leased',
          input: await dehydrateWorkflowArguments(
            [`lease:${mode}:${runId}`, mode],
            runId,
            undefined
          ),
          executionContext: { workflowCoreVersion: '5.0.0' },
        },
      });
      await world.queue('__wkf_workflow_leased', {
        runId,
        runSpecVersion: SPEC_VERSION_LOCKS,
      });
      const finished = await until(
        () => world.runs.get(runId),
        (current) =>
          current.status === 'completed' || current.status === 'failed',
        120_000
      );
      expect(finished.status).toBe('completed');
      const events = (
        await world.events.list({
          runId,
          pagination: { sortOrder: 'asc', limit: 1000 },
        })
      ).data as Event[];
      const completed = events.find(
        (event) => event.eventType === 'run_completed'
      ) as Event & { eventData: { output: Uint8Array } };
      const result = (await hydrateWorkflowReturnValue(
        completed.eventData.output,
        runId,
        undefined
      )) as {
        caught: Record<string, string>;
        released: unknown;
        reconciled: string;
        token: number;
      };
      return { events, result };
    }

    it('lets the running step finish and throws on the next step and a sleep', async () => {
      const { events, result } = await run('step');
      expect(result).toEqual({
        caught: {
          step: `LockLostError:${result.token}`,
          sleep: 'LockLostError',
        },
        released: { released: false, leaseExpired: true },
        reconciled: 'worked reconcile',
        token: result.token,
      });
      expect(ran.get('pgl_work:under-lock')).toBeUndefined();
      expect(events.filter((e) => e.eventType === 'wait_created')).toHaveLength(
        0
      );
    }, 90_000);

    it('fails a retry that would start after the lease passed, without running it', async () => {
      const { events, result } = await run('retry');
      expect(result.caught).toEqual({
        retry: `LockLostError:${result.token}`,
      });
      expect(result.released).toEqual({ released: false, leaseExpired: true });
      expect(ran.get('pgl_flaky')).toBe(1);
      expect(
        events.filter((e) => e.eventType === 'step_retrying')
      ).toHaveLength(1);
    }, 180_000);
  }
);
