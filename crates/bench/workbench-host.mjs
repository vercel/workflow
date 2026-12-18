// The real SDK entrypoint parses queue messages, selects the World and
// supplies the same generated bundle and registered bodies as the TS lane.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { wasmPool } from './bridge.mjs';
import { liveStats, simulatorHandler } from './live-host.mjs';

const { compileBundle } = await import('./production.mjs');
const { spec9Orchestrator } = await import(
  '../../packages/core/dist/runtime/spec9/delivery.js'
);

function binding(name, path) {
  if (name === 'rust-wasm')
    return wasmPool(new WebAssembly.Module(readFileSync(path)));
  assert.equal(name, 'rust-native');
  const { Session } = createRequire(import.meta.url)(path);
  return () => new Session();
}

export function createHost(name) {
  const create = binding(name, process.env.WORKFLOW_CORE_BINARY);
  const evidence = process.env.WORKFLOW_CORE_EVIDENCE;
  const programs = new WeakMap();
  function programFor(script) {
    let program = programs.get(script);
    if (!program) {
      program = compileBundle(script, 'node', { hostCodec: true });
      programs.set(script, program);
    }
    return program;
  }
  const driver = { create, programFor, guest: 'node', localWorld: true };
  return {
    ...spec9Orchestrator,
    writeMaxDeliveriesFailure(...args) {
      return simulatorHandler(
        () => spec9Orchestrator.writeMaxDeliveriesFailure(...args),
        { ...driver, stats: liveStats() }
      )();
    },
    async runDelivery(delivery) {
      const { message, world, workflowCode, runSpecVersion } = delivery;
      assert.equal(runSpecVersion, Number(process.env.WORKFLOW_SPEC_VERSION));
      assert.equal(world.specVersion, runSpecVersion);
      const { runId } = message;
      const run =
        message.runInput ??
        delivery.prefetchedRun ??
        (await world.runs.get(runId, { resolveData: 'none' }));
      assert.equal(
        run.executionContext?.workflowVm,
        'node',
        'expected a Node run'
      );
      const stats = liveStats();
      const execute = simulatorHandler(spec9Orchestrator.runDelivery, {
        ...driver,
        code: workflowCode,
        stats,
      });
      const result = await execute(delivery);
      if (evidence) {
        // The test runner compares these decision counts with the run IDs
        // it started. An SDK-only completion or warm-up cannot satisfy it.
        appendFileSync(
          evidence,
          `${JSON.stringify({ name, runId, runSpecVersion, stats })}\n`
        );
      }
      return result;
    },
  };
}
