// Load before the unbundled SDK delivery module. Only selected spec 9
// imports see these adapters, including in the opt-in workbench host.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

process.env.WORKFLOW_VM ??= 'node';
// The simulator intentionally records Node-stamped histories. Workbench
// deliveries select the actual guest from each run, even for a QuickJS lane.
if (!globalThis[Symbol.for('@workflow/core//experimentalCore/v1')]) {
  assert.equal(
    process.env.WORKFLOW_VM,
    'node',
    'live simulation requires the Node delivery host'
  );
}
const delivery = new URL(
  '../../packages/core/dist/runtime/spec9/delivery.js',
  import.meta.url
).href;
const stepHandler = new URL('./step-handler.js', delivery).href;
const adapters = new Map();
function replace(parent, source, adapter) {
  adapters.set(`${parent}#${source}`, new URL(adapter, import.meta.url).href);
}
replace(delivery, '../../workflow.js', './live-workflow.mjs');
replace(delivery, '../vm-mode.js', './live-vm.mjs');
replace(delivery, './in-band-writer.js', './live-writer.mjs');
replace(delivery, './step-wait-creation.js', './live-creation.mjs');
replace(
  new URL('./step-executor.js', delivery).href,
  '../../serialization.js',
  './live-serialization.mjs'
);
for (const source of [
  '../out-of-band-observation.js',
  './run-ahead.js',
  './speculative-placement.js',
]) {
  replace(delivery, source, './live-ahead.mjs');
}
for (const file of [
  'log-state',
  'step-message',
  'creator-rules',
  'wait-timer',
  'step-retention',
]) {
  replace(delivery, `./${file}.js`, './live-dispatch.mjs');
}
for (const file of ['step-delivery', 'step-retention']) {
  replace(stepHandler, `./${file}.js`, './live-dispatch.mjs');
}
const linked = new Set();
const hook = registerHooks({
  resolve(specifier, context, next) {
    const key = `${context.parentURL}#${specifier}`;
    if (adapters.has(key)) {
      linked.add(key);
      return { url: adapters.get(key), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
try {
  await import('../../packages/core/dist/runtime.js');
  await import(delivery);
} finally {
  hook.deregister();
}
assert.equal(linked.size, adapters.size, 'missing simulator binding');

export const { simulatorHandler } = await import('./live-workflow.mjs');

export function liveStats() {
  return {
    starts: 0,
    resumes: 0,
    restarts: 0,
    suspensions: 0,
    completions: 0,
    workflowErrors: 0,
    userFailures: 0,
    registrationFailures: 0,
    resourceRefusals: 0,
    stateRecoveries: 0,
    writePlans: 0,
    superseded: 0,
    redeliveries: 0,
    resends: 0,
    creations: 0,
    boundaries: 0,
    placements: 0,
    displacements: 0,
    repairs: 0,
    rebases: 0,
    timerMessages: 0,
    stepMessages: 0,
    stepDecisions: 0,
  };
}
