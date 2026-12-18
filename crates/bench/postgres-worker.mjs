// The shipping SDK as producer, hook sender and independent consumer.
// Only the fixture bootstrap runs migrations. No Rust JS binding is loaded.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getRun,
  resumeHook,
  setWorld,
  start,
} from '../../packages/core/dist/runtime.js';
import { createWorld } from '../../packages/world-postgres/dist/index.js';
import { migrateDatabase } from '../../packages/world-postgres/dist/migrate-database.js';
import { withBundle } from './scenario-book.mjs';

const [mode, directory] = process.argv.slice(2);
const connectionString = process.env.WORKFLOW_TEST_POSTGRES_URL;
assert.ok(
  connectionString &&
    directory &&
    ['start', 'resume', 'park', 'cancel', 'finish'].includes(mode)
);
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
process.env.WORKFLOW_TARGET_WORLD = '@workflow/world-postgres';
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS = '0';
const encrypted = process.argv.includes('--encrypted');
const manifest = join(directory, 'queue.json');
if (mode === 'start') {
  mkdirSync(directory);
  await migrateDatabase(connectionString);
  writeFileSync(
    manifest,
    JSON.stringify({
      jobPrefix: `native_${randomUUID()}_`,
      deploymentId: 'worker-v1',
    })
  );
}
const ids = JSON.parse(readFileSync(manifest, 'utf8'));
const ready = createServer((socket) => socket.end());
await new Promise((resolve) => ready.listen(0, '127.0.0.1', resolve));
process.env.PORT = String(ready.address().port);
process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${process.env.PORT}`;
const world = createWorld({
  connectionString,
  jobPrefix: ids.jobPrefix,
  deploymentId: ids.deploymentId,
  skipWorkers: !['park', 'finish'].includes(mode),
  queueConcurrency: 2,
  pollInterval: 50,
  ...(encrypted && {
    getEncryptionKeyForRun: async (id) =>
      createHash('sha256').update(`fixture:${id}`).digest(),
  }),
});
setWorld(world);
const timeout = setTimeout(() => {
  throw Error('Postgres worker timed out');
}, 60_000);

async function park(POST, workflowId) {
  const delivered = Promise.withResolvers();
  world.registerHandler('__wkf_workflow_', async (req) => {
    const response = await POST(req);
    delivered.resolve(response.status);
    return response;
  });
  const run = await start({ workflowId }, [1, true]);
  assert.equal(await delivered.promise, 200);
  assert.equal(await run.status, 'running');
  ids.tsTimer = run.runId;
  writeFileSync(manifest, JSON.stringify(ids));
}

function verifyTimer(events) {
  assert.deepEqual(
    events.map((e) => e.eventType),
    [
      'run_created',
      'run_started',
      'step_started',
      'step_completed',
      'wait_created',
      'wait_completed',
      'step_started',
      'step_completed',
      'run_completed',
    ]
  );
  const [, , , , created, completed] = events;
  assert.equal(created.correlationId, completed.correlationId);
  const due = created.eventData.resumeAt.getTime();
  assert.equal(completed.eventData.resumeAt.getTime(), due);
  assert.ok(completed.createdAt.getTime() >= due);
}

try {
  if (mode === 'cancel') {
    await world.start();
    await getRun(ids.longTimer).cancel();
  } else if (mode === 'resume') {
    await world.start();
    await resumeHook(`approval:${ids.jobPrefix}`, { approved: true });
    const events = (
      await world.events.list({ runId: ids.hook, resolveData: 'all' })
    ).data;
    const payload = events.find((e) => e.eventType === 'hook_received')
      .eventData.payload;
    assert.equal(
      Buffer.from(payload).toString('ascii', 0, 4),
      encrypted ? 'encp' : 'devl'
    );
  } else {
    await withBundle(
      new URL('./end-to-end-workflows.ts', import.meta.url),
      async ({ workflowIds, flowBundlePath }) => {
        if (mode === 'start') {
          await world.start();
          const run = await start({ workflowId: workflowIds.sequence }, [
            3,
            false,
          ]);
          assert.equal(await run.status, 'pending');
          ids.fromTs = run.runId;
          writeFileSync(manifest, JSON.stringify(ids));
          return;
        }
        const { POST } = await import(pathToFileURL(flowBundlePath).href);
        if (mode === 'park') return park(POST, workflowIds.sequence);
        const deliveries = new Set();
        world.registerHandler('__wkf_workflow_', (request) => {
          deliveries.add(request.headers.get('x-vqs-message-id'));
          return POST(request);
        });
        // Start Graphile without boot-time scanning of unfinished runs.
        await world.queue(`__wkf_workflow_${workflowIds.sequence}`, {
          runId: ids.fromTs,
          runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
        });
        for (const [name, expected] of Object.entries({
          fromTs: 30,
          fromPython: 3,
          yielded: 12,
          hook: true,
          crash: 10,
          stolen: 10,
          tsTimer: 11,
          pythonTimer: 11,
        })) {
          const run = getRun(ids[name]);
          assert.deepEqual(await run.returnValue, expected, name);
          const events = (
            await world.events.list({
              runId: ids[name],
              resolveData: 'all',
              pagination: { sortOrder: 'asc' },
            })
          ).data;
          assert.deepEqual(
            events.slice(0, 2).map((e) => e.eventType),
            ['run_created', 'run_started']
          );
          assert.equal(events.at(-1).eventType, 'run_completed');
          assert.equal(
            events[0].eventData.executionContext.workflowVm,
            process.env.WORKFLOW_VM
          );
          assert.equal(
            events[0].specVersion,
            Number(process.env.WORKFLOW_SPEC_VERSION)
          );
          if (name === 'tsTimer' || name === 'pythonTimer') {
            verifyTimer(events);
            continue;
          }
          assert.equal(
            events.filter((e) => e.eventType === 'step_completed').length,
            name === 'hook' ? 0 : ['crash', 'stolen'].includes(name) ? 1 : 3
          );
        }
        assert.ok(
          deliveries.has(ids.pythonTimerMessage),
          'missing Rust timer delivery'
        );
      }
    );
  }
} finally {
  clearTimeout(timeout);
  await world.close();
  ready.close();
}
