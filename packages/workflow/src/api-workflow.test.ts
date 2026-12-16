import { expect, it } from 'vitest';
import {
  getCancellationJob,
  registerLifecycleHooks,
  startCancellationJob,
} from './api-workflow.js';

it('keeps cancellation job network operations out of the workflow sandbox', () => {
  expect(startCancellationJob).toThrow('runtime usage of startCancellationJob');
  expect(getCancellationJob).toThrow('runtime usage of getCancellationJob');
});

it('directs lifecycle registration to host startup rather than a step', () => {
  expect(registerLifecycleHooks).toThrow(
    'at host startup, not inside a workflow or step function'
  );
});
