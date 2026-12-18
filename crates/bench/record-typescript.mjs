// Produce real, unmodified Local World histories for a separate Python
// process. No Rust handler, import hooks or history projection on this side.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resumeHook,
  setWorld,
  start,
} from '../../packages/core/dist/runtime.js';
import { createWorld } from '../../packages/world-local/dist/index.js';
import { withBundle } from './scenario-book.mjs';

assert.ok(process.argv[2], 'supply an unused Local World directory');
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
setTimeout(() => {
  throw Error('TypeScript history recording exceeded 60s');
}, 60_000).unref();
const dataDir = resolve(process.argv[2]);
mkdirSync(dataDir);
process.env.WORKFLOW_TARGET_WORLD = 'local';
process.env.WORKFLOW_LOCAL_DATA_DIR = dataDir;
process.env.WORKFLOW_VM ??= 'node';
process.env.WORKFLOW_MAX_INLINE_STEPS = '2';
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS = '0';
process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES = '0';
process.env.PORT ??= '3000';

await withBundle(
  new URL('./end-to-end-workflows.ts', import.meta.url),
  async ({ workflowIds, flowBundlePath }) => {
    const world = createWorld({ dataDir, recoverActiveRuns: false });
    // A public test vector, used only in the isolated encrypted fixture.
    if (process.argv.includes('--encrypted'))
      world.getEncryptionKeyForRun = async () =>
        Uint8Array.from({ length: 32 }, (_, i) => i);
    setWorld(world);
    const ids = {};
    try {
      const { POST } = await import(pathToFileURL(flowBundlePath).href);
      const registered = new Map();
      for (const token of ['approval:doc', 'approval:cancel'])
        registered.set(token, Promise.withResolvers());
      const create = world.events.create.bind(world.events);
      world.events.create = async (id, event, ...options) => {
        const result = await create(id, event, ...options);
        if (event.eventType === 'hook_created')
          registered.get(event.eventData.token)?.resolve();
        return result;
      };
      world.registerHandler('__wkf_workflow_', POST);
      await world.start();
      async function run(name, args, expected) {
        const handle = await start({ workflowId: workflowIds[name] }, args);
        ids[name] = handle.runId;
        if (name === 'approvalWorkflow') {
          await registered.get('approval:doc').promise;
          await resumeHook('approval:doc', { approved: true, reviewer: 'ada' });
        }
        const output = await handle.returnValue;
        assert.deepEqual(output, expected);
        console.log(name, handle.runId);
      }
      await run('approvalWorkflow', ['doc'], {
        status: 'settled:reserved:doc',
        reviewer: 'ada',
      });
      await run('oneStepWorkflow', [], null);
      await run('parallel', [5], 15);
      await run('sequence', [3, true], 4);
      const bytes = new Uint8Array(8192).fill(42);
      await run('binary', [bytes], bytes);
      await run('retryingWorkflow', ['invoice'], 'invoice:ok-on-attempt-3');
      const cancelled = await start(
        { workflowId: workflowIds.blockedOnHookWorkflow },
        ['cancel']
      );
      await registered.get('approval:cancel').promise;
      await cancelled.cancel();
      assert.equal(await cancelled.status, 'cancelled');
      ids.blockedOnHookWorkflow = cancelled.runId;
      console.log('blockedOnHookWorkflow', cancelled.runId);
      writeFileSync(join(dataDir, 'runs.json'), JSON.stringify(ids, null, 2));
    } finally {
      await world.close();
    }
  }
);
