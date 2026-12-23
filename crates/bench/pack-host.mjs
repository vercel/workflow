// Assemble the experiment from the same SDK build as the workbench.
// The resulting directory is movable and needs only the Node runtime.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildAddon, buildWasm } from './bridge.mjs';
import { quickAsset } from './guest-assets.mjs';
import { adapters } from './host-modules.mjs';

const core = fileURLToPath(new URL('../../packages/core/', import.meta.url));
const require = createRequire(join(core, 'package.json'));
const { build } = require('esbuild');

export async function packHost(directory, { native = false } = {}) {
  const binary = native
    ? buildAddon(false, false, true, true)
    : buildWasm({ simulator: true });
  const linked = new Set();
  const result = await build({
    entryPoints: [
      fileURLToPath(new URL('./packaged-host.mjs', import.meta.url)),
    ],
    outfile: join(directory, 'host.mjs'),
    bundle: true,
    // Keep function names and expressions intact: the guest bootstrap
    // embeds the source of selected functions in a separate realm.
    minifyWhitespace: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    define: {
      'import.meta.workflowCore': JSON.stringify(
        native ? 'rust-native' : 'rust-wasm'
      ),
    },
    metafile: true,
    write: false,
    banner: {
      js: `import {createRequire as requireFromHost} from 'node:module';
const require = requireFromHost(import.meta.url);`,
    },
    plugins: [
      {
        name: 'workflow-rust',
        setup(builder) {
          builder.onResolve({ filter: /^\./ }, ({ importer, path }) => {
            const key = `${pathToFileURL(importer).href}#${path}`;
            const adapter = adapters.get(key);
            if (!adapter) return;
            linked.add(key);
            return { path: fileURLToPath(adapter) };
          });
          // The invoking SDK already initialized the World and passed it
          // into runDelivery. Resolve side reads through that very same
          // singleton; never package a second set of World factories.
          builder.onLoad(
            { filter: /\/packages\/core\/dist\/runtime\/world\.js$/ },
            () => ({
              resolveDir: core,
              contents: `export { getWorldLazy as getWorld } from './dist/runtime/get-world-lazy.js';`,
            })
          );
          builder.onLoad({ filter: /\/guest-sources\.mjs$/ }, () => ({
            resolveDir: core,
            contents: `
            export {monotonicFactory} from 'ulid';
            export {default as seedrandom} from 'seedrandom';
            export {statePatchHelpers} from './dist/state.js';
            export {createAbortSignalConstructor,createAbortSignalStatics,createWorkflowAbortSignalClass} from './dist/workflow/abort-controller.js';
            export {getStepFunctionReducer,getStepFunctionReviver} from './dist/serialization/reducers/step-function-vm.js';
          `,
          }));
          builder.onLoad({ filter: /\/guest-assets\.mjs$/ }, () => ({
            resolveDir: core,
            contents: `
            import {readFileSync} from 'node:fs';
            export {QuickJS} from 'quickjs-wasi';
            export function quickAsset(name) { return readFileSync(new URL(name+'.bin',import.meta.url)); }
            export function readGuestCodec() { throw Error('Expected the host codec'); }
          `,
          }));
        },
      },
    ],
  });
  assert.deepEqual(
    [...linked].sort(),
    [...adapters.keys()].sort(),
    'missing Rust host imports'
  );
  // ws probes both optional native accelerators inside try/catch. It
  // ships working JS paths for both; all required imports must be bundled.
  const [output] = Object.values(result.metafile.outputs);
  for (const path of Object.keys(output.inputs)) {
    assert.ok(
      !/packages\/world-(local|vercel)\/dist\/index\.js$/.test(path),
      `duplicate World in host: ${path}`
    );
  }
  for (const { path } of output.imports) {
    assert.ok(
      isBuiltin(path) || ['bufferutil', 'utf-8-validate'].includes(path),
      `unbundled ${path}`
    );
  }
  mkdirSync(directory, { recursive: true });
  // Source-upload previews honour the repository's *.wasm ignore rule.
  copyFileSync(
    binary,
    join(directory, native ? 'workflow.node' : 'workflow.wasm.bin')
  );
  for (const name of ['quickjs.wasm', 'headers.so', 'url.so', 'encoding.so'])
    writeFileSync(join(directory, `${name}.bin`), quickAsset(name));
  writeFileSync(join(directory, 'host.mjs'), result.outputFiles[0].contents);
  if (native) await checkEventBinding(directory);
}

// A closed delivery must reject locally, with a structured World error
// that survives the worker boundary. No credentials or server required.
async function checkEventBinding(directory) {
  const { VercelEvents } = require(resolve(directory, 'workflow.node'));
  const runId = 'wrun_test';
  const events = new VercelEvents(
    'prj_test',
    'preview',
    'dpl_test',
    'test-token',
    undefined,
    runId
  );
  await events.close();
  await assert.rejects(events.open(), /event channel closed/);
  const request = JSON.stringify({
    eventType: 'run_started',
    specVersion: 11,
    occurredAt: 1,
    inBand: true,
    maxSlot: 1,
    expectedSeqInBand: 1,
    workflowName: 'test',
    deploymentId: 'dpl_test',
  });
  await assert.rejects(events.lifecycle(runId, request, Buffer.alloc(0)), {
    name: 'VercelWriteError',
    code: 'outcome-unknown',
    operation: 'run_started',
    runId,
  });
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  assert.ok(process.argv[2], 'expected destination directory');
  await packHost(resolve(process.argv[2]), {
    native: process.argv.includes('--native'),
  });
}
