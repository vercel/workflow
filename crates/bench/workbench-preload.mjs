// A Next dev server forks workers. Install only a lazy binding in each
// process; no SDK imports, compilation or database access at preload time.
import assert from 'node:assert/strict';

const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
assert.ok(
  name === 'rust-wasm' || name === 'rust-native',
  'expected a Rust core'
);
assert.ok(
  ['local', '@workflow/world-postgres'].includes(
    process.env.WORKFLOW_TARGET_WORLD
  )
);
assert.ok(['node', 'quickjs'].includes(process.env.WORKFLOW_VM));
assert.ok(
  [undefined, '9', '10', '11'].includes(process.env.WORKFLOW_SPEC_VERSION)
);

let host;
Object.defineProperty(
  globalThis,
  Symbol.for('@workflow/core//experimentalCore/v1'),
  {
    value: {
      name,
      load() {
        host ??= import('./live-host.mjs')
          .then(() => import('./workbench-host.mjs'))
          .then(({ createHost }) => createHost(name));
        return host;
      },
    },
  }
);
