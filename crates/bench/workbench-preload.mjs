// A Next dev server forks workers. Install only a lazy binding in each
// process; no SDK imports, compilation or database access at preload time.
import assert from 'node:assert/strict';

const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
assert.ok(
  name === 'rust-wasm' || name === 'rust-native',
  'expected a Rust core'
);
assert.equal(process.env.WORKFLOW_TARGET_WORLD, 'local');
assert.equal(process.env.WORKFLOW_VM, 'node');
assert.ok(['9', '10', '11'].includes(process.env.WORKFLOW_SPEC_VERSION));

let host;
Object.defineProperty(
  globalThis,
  Symbol.for('@workflow/core//experimentalCore/v1'),
  {
    value: {
      name,
      load() {
        host ??= import('./workbench-host.mjs').then(({ createHost }) =>
          createHost(name)
        );
        return host;
      },
    },
  }
);
