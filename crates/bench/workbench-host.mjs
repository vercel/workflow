// The real SDK entrypoint parses queue messages, selects the World and
// supplies the same generated bundle and registered bodies as the TS lane.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { wasmPool } from './bridge.mjs';
import { transfer } from './handles.mjs';
import { liveStats } from './live-stats.mjs';
import { currentDriver, simulatorHandler } from './live-workflow.mjs';
import { profileDriver, profileTransfer } from './delivery-profile.mjs';

const { compileBundle } = await import('./production.mjs');
const { stripInlineSourceMap } = await import(
  '../../packages/core/dist/source-map.js'
);
const { parseWorkflowName } = await import(
  '../../packages/utils/dist/parse-name.js'
);
const { spec9Orchestrator } = await import(
  '../../packages/core/dist/runtime/spec9/delivery.js'
);

export function binding(name, path) {
  if (name === 'rust-wasm')
    return wasmPool(new WebAssembly.Module(readFileSync(path)));
  assert.equal(name, 'rust-native');
  const { Session } = createRequire(import.meta.url)(path);
  return () => new Session();
}

export function createHost(
  name,
  create = binding(name, process.env.WORKFLOW_CORE_BINARY),
  guestBinding
) {
  const evidence = process.env.WORKFLOW_CORE_EVIDENCE;
  const profiling = evidence && process.env.WORKFLOW_CORE_PROFILE === '1';
  if (profiling) profileTransfer(transfer, currentDriver);
  const programs = new WeakMap();
  function programFor(script, guest, code, workflowName) {
    let pair = programs.get(script);
    if (!pair) {
      pair = {};
      programs.set(script, pair);
    }
    if (guest === 'quickjs') {
      pair.quickjs ??= {
        ...compileBundle(undefined, 'quickjs', { hostCodec: true }),
        quickScript: {
          source: stripInlineSourceMap(code),
          filename:
            parseWorkflowName(workflowName)?.moduleSpecifier || workflowName,
        },
      };
      return pair.quickjs;
    }
    pair.node ??= compileBundle(script, 'node', { hostCodec: true });
    return pair.node;
  }
  const driver = { create, programFor, workbench: true, batchCreations: true };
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
      if (process.env.WORKFLOW_SPEC_VERSION)
        assert.equal(runSpecVersion, Number(process.env.WORKFLOW_SPEC_VERSION));
      assert.equal(world.specVersion, runSpecVersion);
      const { runId } = message;
      const run =
        message.runInput ??
        delivery.prefetchedRun ??
        (await world.runs.get(runId, { resolveData: 'none' }));
      const guest = run.executionContext?.workflowVm;
      assert.ok(
        guest === 'node' || guest === 'quickjs',
        'expected a stamped VM'
      );
      const stats = liveStats();
      const external = guestBinding?.matches(run.workflowName)
        ? guestBinding
        : undefined;
      const execute = simulatorHandler(spec9Orchestrator.runDelivery, {
        ...(profiling ? profileDriver(driver, stats) : driver),
        guest,
        external,
        code: workflowCode,
        stats,
      });
      const cpu = profiling && process.cpuUsage();
      const thread = profiling && process.threadCpuUsage?.();
      const result = await execute(delivery);
      if (cpu) {
        const { user, system } = process.cpuUsage(cpu);
        stats.profile.processCpuMs = (user + system) / 1000;
        if (thread) {
          const { user, system } = process.threadCpuUsage(thread);
          stats.profile.threadCpuMs = (user + system) / 1000;
        }
      }
      if (evidence) {
        // The test runner compares these decision counts with the run IDs
        // it started. An SDK-only completion or warm-up cannot satisfy it.
        const row = JSON.stringify({
          name,
          runId,
          workflowName: run.workflowName,
          runSpecVersion,
          guest: external?.name ?? guest,
          stats,
        });
        if (evidence === 'stdout') console.log(`workflow-rust-e2e ${row}`);
        else appendFileSync(evidence, `${row}\n`);
      }
      return result;
    },
  };
}
