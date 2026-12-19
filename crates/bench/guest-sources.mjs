// These functions are source for the VM. Load the built modules directly
// so a test runner cannot rewrite their symbol references into host imports.
import { createRequire } from 'node:module';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
export const { monotonicFactory } = require('ulid');
export const seedrandom = require('seedrandom');
export const { statePatchHelpers } = require('./dist/state.js');
export const {
  createAbortSignalConstructor,
  createAbortSignalStatics,
  createWorkflowAbortSignalClass,
} = require('./dist/workflow/abort-controller.js');
export const {
  getStepFunctionReducer,
  getStepFunctionReviver,
} = require('./dist/serialization/reducers/step-function-vm.js');
