// The SDK suite's retention case requires a deployed blob store. Exercise
// the Local World's atomic purge separately, through the same Next server.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { getWorld, start } from '../../packages/core/dist/runtime.js';

const world = await getWorld();
try {
  const label = `purge-${randomBytes(2048).toString('base64')}`;
  const run = await start(
    { workflowId: 'workflow//./workflows/99_e2e//metadataFromHelperWorkflow' },
    [label],
    { experimental_retention: 0 }
  );
  const { runId } = run;
  await assert.rejects(run.returnValue, {
    name: 'RunExpiredError',
    runId,
    runStatus: 'completed',
  });
  const stored = await world.runs.get(runId, { resolveData: 'all' });
  assert.equal(stored.status, 'completed');
  assert.equal(stored.attributes.$retention, '0');
  assert.ok(stored.expiredAt <= new Date());
  assert.equal(stored.input, undefined);
  assert.equal(stored.output, undefined);
  const steps = await world.steps.list({ runId, resolveData: 'all' });
  assert.equal(steps.data.length, 1);
  const [step] = steps.data;
  assert.equal(step.status, 'completed');
  assert.equal(step.input, undefined);
  assert.equal(step.output, undefined);
  const events = await world.events.list({ runId, resolveData: 'all' });
  assert.ok(events.data.some((event) => event.eventType === 'step_completed'));
  for (const event of events.data)
    for (const field of ['input', 'result', 'output'])
      assert.equal(event.eventData?.[field], undefined);
  writeFileSync(
    process.argv[2],
    JSON.stringify({
      runId,
      outcome: stored.status,
      testName: 'Local World zero-retention purge',
      supplemental: true,
      expiredAt: stored.expiredAt,
    })
  );
} finally {
  await world.close();
}
