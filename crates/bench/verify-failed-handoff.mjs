import assert from 'node:assert/strict';
import { importKey } from '../../packages/core/dist/encryption.js';
import { hydrateStepError } from '../../packages/core/dist/serialization.js';
import {
  FatalError,
  WorkflowRunFailedError,
} from '../../packages/errors/dist/index.js';

export async function verifyFailedHandoff(world, run, key) {
  function check(error) {
    assert.ok(FatalError.is(error));
    assert.equal(error.message, 'cannot settle');
    assert.equal(error.cause.name, 'ValueError');
    assert.equal(error.cause.message, 'invalid reservation');
  }
  await assert.rejects(run.returnValue, (error) => {
    assert.ok(WorkflowRunFailedError.is(error));
    assert.equal(error.errorCode, 'USER_ERROR');
    check(error.cause);
    return true;
  });
  const runId = run.runId;
  const steps = (await world.steps.list({ runId, resolveData: 'all' })).data;
  const step = steps.find((s) => s.stepName.endsWith('//settleOrder'));
  assert.equal(step.status, 'failed');
  assert.equal(step.attempt, 1);
  check(
    await hydrateStepError(step.error, runId, key && (await importKey(key)))
  );
  assert.equal((await world.hooks.list({ runId })).data.length, 0);
}
